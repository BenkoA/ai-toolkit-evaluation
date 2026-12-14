// report.ts: multi-format evaluation suite reporting (JSON, JUnit XML, HTML dashboard, Markdown summary).
// Integrates stats.ts (wilson), compare.ts (releaseGate, triage, comparePaired), guardrails.ts (BudgetReport), and schemas.ts (Trace).

import {
  comparePaired,
  releaseGate,
  triage,
  type BootstrapOptions,
  type CI,
  type CompareOptions,
  type Comparison,
  type TaskRuns,
  type Triage,
} from './compare.js';
import type { BudgetReport, LimitName } from './guardrails.js';
import { summarizeTrace, type Priority, type Trace } from './schemas.js';
import { mean, wilson, type Interval } from './stats.js';

export type TriageLabel = 'consistent_pass' | 'flaky' | 'consistent_fail';

export interface TokenUsageSummary {
  input: number;
  output: number;
  total: number;
}

export interface LatencyStats {
  mean: number;
  p50: number;
  p95: number;
  total: number;
}

export interface EvalRunSample {
  passed: boolean;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  cacheSavedUsd?: number;
  steps?: number;
  error?: string;
  trace?: Trace;
  budgetReport?: BudgetReport;
}

export interface EvalCaseInput {
  id: string;
  title?: string;
  /** Defaults to "standard". Any failed run on a "blocker" case forces a BLOCK verdict. */
  priority?: Priority;
  category?: string;
  /** Rich per-run samples (preferred when traces, latency, or token metrics are available). */
  runs?: EvalRunSample[];
  /** Shorthand boolean run outcomes when rich per-run samples are omitted. */
  outcomes?: boolean[];
  /** Additional failure descriptions to attach to the case report. */
  failureReasons?: string[];
  /** True when `evaluateSequential` stopped after unanimous initial runs. */
  stoppedEarly?: boolean;
}

export interface EvalCaseReport {
  id: string;
  title: string;
  priority: Priority;
  category: string;
  outcomes: boolean[];
  passes: number;
  total: number;
  passRate: number;
  wilson: Interval;
  triage: Triage;
  triageLabel: TriageLabel;
  stoppedEarly: boolean;
  tokens: TokenUsageSummary;
  costUsd: number;
  costPerRunUsd: number;
  cacheSavedUsd: number;
  latencyMs: LatencyStats;
  budgetTrips: LimitName[];
  failureReasons: string[];
}

export interface ReleaseGateSummary {
  verdict: 'SHIP' | 'BLOCK';
  passed: boolean;
  target: number;
  /** Task-level mean pass rate across gated cases. */
  suiteRate: number;
  /** Two-level bootstrap CI bounded outward by pooled Wilson CI (`releaseGate`). */
  suiteCi: CI;
  /** Pooled binomial 95% Wilson CI across all runs (`wilson(totalPasses, totalRuns)`). */
  pooledWilson: Interval;
  blockerCases: number;
  blockerFailures: string[];
  reasons: string[];
}

export interface EvalSuiteReport {
  schemaVersion: 1;
  suiteName: string;
  mode: 'pr' | 'nightly' | 'custom';
  generatedAt: string;
  totals: {
    cases: number;
    runs: number;
    passes: number;
    failures: number;
    /** Mean of per-case pass rates (each task weighted equally). */
    overallPassRate: number;
    /** Raw pooled run pass rate (`passes / runs`). */
    rawRunPassRate: number;
    pooledWilson: Interval;
    triageCounts: {
      consistentPass: number;
      flaky: number;
      consistentFail: number;
    };
    tokens: TokenUsageSummary;
    costUsd: number;
    costPerRunUsd: number;
    cacheSavedUsd: number;
    budgetCapUsd?: number;
    budgetTrips: Array<{ caseId: string; limit: LimitName }>;
    latencyMs: LatencyStats;
  };
  gate: ReleaseGateSummary;
  cases: EvalCaseReport[];
  baselineComparison?: Comparison;
}

export interface BuildSuiteReportInput {
  suiteName?: string;
  mode?: 'pr' | 'nightly' | 'custom';
  generatedAt?: string;
  /** Minimum lower bound of the 95% suite confidence interval required to SHIP. Default 0.8. */
  target?: number;
  cases: EvalCaseInput[];
  /** Optional suite-wide USD budget ceiling; exceeding it forces a BLOCK verdict. */
  budgetCapUsd?: number;
  /** Include "exploratory" cases in the release gate calculation. Default false (unless all cases are exploratory). */
  includeExploratoryInGate?: boolean;
  /** Block release when any RunBudget trip occurred. Default true. */
  blockOnBudgetTrip?: boolean;
  /** Optional baseline TaskRuns for paired A/B regression comparison (`comparePaired`). */
  baseline?: TaskRuns;
  /** Options forwarded to `comparePaired` when `baseline` is supplied. */
  compareOptions?: CompareOptions;
  /** Block release when `baselineComparison.verdict === "regressed"`. Default true. */
  blockOnRegression?: boolean;
  /** Bootstrap options forwarded to `releaseGate`. */
  bootstrapOptions?: BootstrapOptions;
}

export interface ReportRenderOptions {
  /** Custom dashboard heading / HTML <title>. Defaults to `report.suiteName`. */
  title?: string;
  /** Relative or absolute URL to `tools/wilson-calculator.html`. Defaults to `"../tools/wilson-calculator.html"`. */
  calculatorUrl?: string;
}

function mapTriageLabel(group: Triage['group']): TriageLabel {
  switch (group) {
    case 'stable_pass':
      return 'consistent_pass';
    case 'stable_fail':
      return 'consistent_fail';
    default:
      return 'flaky';
  }
}

function computeLatencyStats(samplesMs: number[]): LatencyStats {
  const valid = samplesMs.filter((n) => Number.isFinite(n) && n >= 0);
  if (valid.length === 0) {
    return { mean: 0, p50: 0, p95: 0, total: 0 };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const pct = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[idx];
  };
  const total = sorted.reduce((acc, v) => acc + v, 0);
  return {
    mean: total / sorted.length,
    p50: pct(0.5),
    p95: pct(0.95),
    total,
  };
}

function extractTraceTokens(trace: Trace): TokenUsageSummary {
  let input = 0;
  let output = 0;
  for (const ev of trace.events) {
    if (ev.type === 'model_turn') {
      input += ev.usage.inputTokens;
      output += ev.usage.outputTokens;
    }
  }
  return { input, output, total: input + output };
}

function normalizeSamples(input: EvalCaseInput): EvalRunSample[] {
  if (input.runs && input.runs.length > 0) {
    return input.runs;
  }
  if (input.outcomes && input.outcomes.length > 0) {
    return input.outcomes.map((passed) => ({ passed }));
  }
  throw new Error(`EvalCaseInput '${input.id}' must provide at least one run in 'runs' or 'outcomes'.`);
}

/**
 * Builds an `EvalSuiteReport` combining per-case & pooled Wilson 95% confidence intervals,
 * `releaseGate` two-level bootstrap gating, 3+2 flaky triage, token/cost/latency rollups,
 * and optional paired baseline comparison.
 */
export function buildSuiteReport(input: BuildSuiteReportInput): EvalSuiteReport {
  if (input.cases.length === 0) {
    throw new Error('buildSuiteReport requires at least one case.');
  }

  const target = input.target ?? 0.8;
  if (!(target >= 0 && target <= 1)) {
    throw new RangeError(`target must be in [0, 1], got ${target}`);
  }

  const seenIds = new Set<string>();
  const allDurations: number[] = [];
  const suiteBudgetTrips: Array<{ caseId: string; limit: LimitName }> = [];

  const caseReports: EvalCaseReport[] = input.cases.map((c) => {
    if (seenIds.has(c.id)) {
      throw new Error(`Duplicate case id '${c.id}' in buildSuiteReport.`);
    }
    seenIds.add(c.id);

    const samples = normalizeSamples(c);
    const outcomes = samples.map((s) => s.passed);
    const passes = outcomes.filter(Boolean).length;
    const total = outcomes.length;

    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let cacheSavedUsd = 0;
    const caseDurations: number[] = [];
    const caseTrips: LimitName[] = [];
    const reasons = new Set<string>(c.failureReasons ?? []);

    for (const sample of samples) {
      const traceSummary = sample.trace ? summarizeTrace(sample.trace) : undefined;
      const traceTokens = sample.trace ? extractTraceTokens(sample.trace) : undefined;

      const inTok = sample.inputTokens ?? traceTokens?.input ?? 0;
      const outTok = sample.outputTokens ?? traceTokens?.output ?? 0;
      inputTokens += inTok;
      outputTokens += outTok;

      const runCost =
        sample.costUsd ??
        sample.budgetReport?.usage.costUsd ??
        traceSummary?.totalCostUsd ??
        0;
      costUsd += runCost;
      cacheSavedUsd += sample.cacheSavedUsd ?? 0;

      const runDuration =
        sample.durationMs ??
        sample.budgetReport?.usage.elapsedMs ??
        traceSummary?.durationMs;
      if (runDuration !== undefined && Number.isFinite(runDuration) && runDuration >= 0) {
        caseDurations.push(runDuration);
        allDurations.push(runDuration);
      }

      if (sample.budgetReport?.status === 'stopped' && sample.budgetReport.stoppedBy) {
        caseTrips.push(sample.budgetReport.stoppedBy);
        suiteBudgetTrips.push({ caseId: c.id, limit: sample.budgetReport.stoppedBy });
      } else if (traceSummary && traceSummary.guardrailTrips.length > 0) {
        for (const trip of traceSummary.guardrailTrips) {
          const limit = trip as LimitName;
          caseTrips.push(limit);
          suiteBudgetTrips.push({ caseId: c.id, limit });
        }
      }

      if (sample.error) {
        reasons.add(sample.error);
      }
    }

    const caseWilson = wilson(passes, total);
    const caseTriage = triage(outcomes);
    const priority: Priority = c.priority ?? 'standard';

    return {
      id: c.id,
      title: c.title ?? c.id,
      priority,
      category: c.category ?? 'general',
      outcomes,
      passes,
      total,
      passRate: caseWilson.rate,
      wilson: caseWilson,
      triage: caseTriage,
      triageLabel: mapTriageLabel(caseTriage.group),
      stoppedEarly: c.stoppedEarly ?? false,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
      costUsd,
      costPerRunUsd: total > 0 ? costUsd / total : 0,
      cacheSavedUsd,
      latencyMs: computeLatencyStats(caseDurations),
      budgetTrips: caseTrips,
      failureReasons: [...reasons],
    };
  });

  const totalRuns = caseReports.reduce((sum, c) => sum + c.total, 0);
  const totalPasses = caseReports.reduce((sum, c) => sum + c.passes, 0);
  const totalFailures = totalRuns - totalPasses;
  const overallPassRate = mean(caseReports.map((c) => c.passRate));
  const pooledWilson = wilson(totalPasses, totalRuns);

  const triageCounts = {
    consistentPass: caseReports.filter((c) => c.triageLabel === 'consistent_pass').length,
    flaky: caseReports.filter((c) => c.triageLabel === 'flaky').length,
    consistentFail: caseReports.filter((c) => c.triageLabel === 'consistent_fail').length,
  };

  const totalInputTokens = caseReports.reduce((sum, c) => sum + c.tokens.input, 0);
  const totalOutputTokens = caseReports.reduce((sum, c) => sum + c.tokens.output, 0);
  const totalCostUsd = caseReports.reduce((sum, c) => sum + c.costUsd, 0);
  const totalCacheSavedUsd = caseReports.reduce((sum, c) => sum + c.cacheSavedUsd, 0);

  const nonExploratory = caseReports.filter((c) => c.priority !== 'exploratory');
  const gatedCases =
    input.includeExploratoryInGate || nonExploratory.length === 0 ? caseReports : nonExploratory;

  const gatedTaskRuns: TaskRuns = {};
  for (const c of gatedCases) {
    gatedTaskRuns[c.id] = c.outcomes;
  }

  const allTaskRuns: TaskRuns = {};
  for (const c of caseReports) {
    allTaskRuns[c.id] = c.outcomes;
  }

  const gateDecision = releaseGate(gatedTaskRuns, target, input.bootstrapOptions);
  const blockerCases = caseReports.filter((c) => c.priority === 'blocker');
  const blockerFailures = blockerCases
    .filter((c) => c.passes < c.total)
    .map((c) => `${c.id} (${c.passes}/${c.total} passed)`);

  let baselineComparison: Comparison | undefined;
  if (input.baseline) {
    // Compare against matching task keys in baseline (either full suite or baseline subset).
    const candidateForBaseline: TaskRuns = {};
    for (const id of Object.keys(input.baseline)) {
      if (id in allTaskRuns) {
        candidateForBaseline[id] = allTaskRuns[id];
      }
    }
    // Fall back to allTaskRuns so comparePaired throws its descriptive mismatch error if keys differ.
    const bRuns =
      Object.keys(candidateForBaseline).length === Object.keys(input.baseline).length
        ? candidateForBaseline
        : allTaskRuns;
    baselineComparison = comparePaired(input.baseline, bRuns, input.compareOptions);
  }

  const gateFailureReasons: string[] = [];
  if (blockerFailures.length > 0) {
    gateFailureReasons.push(`Blocker case failure(s): ${blockerFailures.join(', ')}`);
  }
  if (!gateDecision.passes) {
    gateFailureReasons.push(
      `Suite 95% CI lower bound ${(gateDecision.ci.low * 100).toFixed(1)}% is below target ${(target * 100).toFixed(1)}%`,
    );
  }
  if ((input.blockOnBudgetTrip ?? true) && suiteBudgetTrips.length > 0) {
    const tripDesc = suiteBudgetTrips.map((t) => `${t.caseId}:${t.limit}`).join(', ');
    gateFailureReasons.push(`Runtime budget guardrail tripped: ${tripDesc}`);
  }
  if (input.budgetCapUsd !== undefined && totalCostUsd > input.budgetCapUsd) {
    gateFailureReasons.push(
      `Suite cost $${totalCostUsd.toFixed(4)} exceeded budget cap $${input.budgetCapUsd.toFixed(4)}`,
    );
  }
  if ((input.blockOnRegression ?? true) && baselineComparison?.verdict === 'regressed') {
    gateFailureReasons.push(
      `Paired baseline comparison regressed by ${(baselineComparison.delta * 100).toFixed(1)} pts (95% CI [${(baselineComparison.ci.low * 100).toFixed(1)}%, ${(baselineComparison.ci.high * 100).toFixed(1)}%])`,
    );
  }

  const passed = gateFailureReasons.length === 0;
  const reasons = passed
    ? [
        `Suite 95% CI lower bound ${(gateDecision.ci.low * 100).toFixed(1)}% clears ${(target * 100).toFixed(1)}% target (${blockerCases.length} blocker case(s) 100% green).`,
      ]
    : gateFailureReasons;

  return {
    schemaVersion: 1,
    suiteName: input.suiteName ?? 'Agent Trajectory Evaluation Suite',
    mode: input.mode ?? 'custom',
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    totals: {
      cases: caseReports.length,
      runs: totalRuns,
      passes: totalPasses,
      failures: totalFailures,
      overallPassRate,
      rawRunPassRate: totalPasses / totalRuns,
      pooledWilson,
      triageCounts,
      tokens: {
        input: totalInputTokens,
        output: totalOutputTokens,
        total: totalInputTokens + totalOutputTokens,
      },
      costUsd: totalCostUsd,
      costPerRunUsd: totalRuns > 0 ? totalCostUsd / totalRuns : 0,
      cacheSavedUsd: totalCacheSavedUsd,
      ...(input.budgetCapUsd !== undefined ? { budgetCapUsd: input.budgetCapUsd } : {}),
      budgetTrips: suiteBudgetTrips,
      latencyMs: computeLatencyStats(allDurations),
    },
    gate: {
      verdict: passed ? 'SHIP' : 'BLOCK',
      passed,
      target,
      suiteRate: gateDecision.rate,
      suiteCi: gateDecision.ci,
      pooledWilson,
      blockerCases: blockerCases.length,
      blockerFailures,
      reasons,
    },
    cases: caseReports,
    ...(baselineComparison ? { baselineComparison } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Format Renderers: JSON, JUnit XML, HTML Dashboard, Job Summary MD  */
/* ------------------------------------------------------------------ */

export function renderReportJson(report: EvalSuiteReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function escapeXml(raw: string): string {
  // Strip invalid XML 1.0 control chars (except \t, \n, \r) then escape the 5 XML entities.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderJUnitXml(report: EvalSuiteReport): string {
  const failedCases = report.cases.filter((c) => c.passes < c.total || c.budgetTrips.length > 0);
  const suiteTimeSec = (report.totals.latencyMs.total / 1000).toFixed(3);

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(report.suiteName)}" tests="${report.cases.length}" failures="${failedCases.length}" time="${suiteTimeSec}">`,
    `  <testsuite name="${escapeXml(report.suiteName)}" tests="${report.cases.length}" failures="${failedCases.length}" time="${suiteTimeSec}" timestamp="${escapeXml(report.generatedAt)}">`,
    '    <properties>',
    `      <property name="gate.verdict" value="${escapeXml(report.gate.verdict)}"/>`,
    `      <property name="gate.target" value="${report.gate.target.toFixed(4)}"/>`,
    `      <property name="gate.suiteCi.low" value="${report.gate.suiteCi.low.toFixed(4)}"/>`,
    `      <property name="gate.suiteCi.high" value="${report.gate.suiteCi.high.toFixed(4)}"/>`,
    `      <property name="wilson.pooled.low" value="${report.totals.pooledWilson.low.toFixed(4)}"/>`,
    `      <property name="wilson.pooled.high" value="${report.totals.pooledWilson.high.toFixed(4)}"/>`,
    `      <property name="cost.totalUsd" value="${report.totals.costUsd.toFixed(6)}"/>`,
    `      <property name="tokens.total" value="${report.totals.tokens.total}"/>`,
    `      <property name="mode" value="${escapeXml(report.mode)}"/>`,
    '    </properties>',
  ];

  for (const c of report.cases) {
    const caseTimeSec = (c.latencyMs.total / 1000).toFixed(3);
    const className = `${report.suiteName}.${c.category}`;
    const hasFailure = c.passes < c.total || c.budgetTrips.length > 0;

    lines.push(
      `    <testcase classname="${escapeXml(className)}" name="${escapeXml(`${c.id}: ${c.title}`)}" time="${caseTimeSec}">`,
    );
    lines.push('      <properties>');
    lines.push(`        <property name="priority" value="${escapeXml(c.priority)}"/>`);
    lines.push(`        <property name="passes" value="${c.passes}"/>`);
    lines.push(`        <property name="total" value="${c.total}"/>`);
    lines.push(`        <property name="wilson.low" value="${c.wilson.low.toFixed(4)}"/>`);
    lines.push(`        <property name="wilson.high" value="${c.wilson.high.toFixed(4)}"/>`);
    lines.push(`        <property name="triage" value="${escapeXml(c.triageLabel)}"/>`);
    lines.push(`        <property name="costUsd" value="${c.costUsd.toFixed(6)}"/>`);
    lines.push('      </properties>');

    if (hasFailure) {
      const summaryMsg =
        c.failureReasons[0] ??
        (c.budgetTrips.length > 0
          ? `Budget tripped: ${c.budgetTrips.join(', ')}`
          : `Passed ${c.passes}/${c.total} runs (Wilson 95% CI [${(c.wilson.low * 100).toFixed(1)}%, ${(c.wilson.high * 100).toFixed(1)}%])`);
      const detailLines = [
        `Case: ${c.id} (${c.priority})`,
        `Pass Rate: ${c.passes}/${c.total} (${(c.passRate * 100).toFixed(1)}%)`,
        `Wilson 95% CI: [${(c.wilson.low * 100).toFixed(1)}%, ${(c.wilson.high * 100).toFixed(1)}%]`,
        `Triage: ${c.triageLabel}`,
        ...(c.budgetTrips.length > 0 ? [`Budget Trips: ${c.budgetTrips.join(', ')}`] : []),
        ...(c.failureReasons.length > 0 ? ['Reasons:', ...c.failureReasons.map((r) => `  - ${r}`)] : []),
      ].join('\n');
      lines.push(
        `      <failure type="${escapeXml(c.priority === 'blocker' ? 'BlockerEvalFailure' : 'EvalFailure')}" message="${escapeXml(summaryMsg)}">${escapeXml(detailLines)}</failure>`,
      );
    }

    lines.push('    </testcase>');
  }

  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatTriageDisplay(label: TriageLabel): string {
  switch (label) {
    case 'consistent_pass':
      return 'Consistent Pass';
    case 'consistent_fail':
      return 'Consistent Fail';
    default:
      return 'Flaky';
  }
}

export function renderReportHtml(
  report: EvalSuiteReport,
  options: ReportRenderOptions = {},
): string {
  const pageTitle = options.title ?? report.suiteName;
  const baseCalcUrl = options.calculatorUrl ?? '../tools/wilson-calculator.html';
  const calcSep = baseCalcUrl.includes('#') ? '&' : '#';
  const deepCalcUrl = `${baseCalcUrl}${calcSep}k=${report.totals.passes}&n=${report.totals.runs}&t=${Math.round(report.gate.target * 100)}`;

  const isShip = report.gate.verdict === 'SHIP';
  const targetPct = Math.min(100, Math.max(0, report.gate.target * 100));

  const caseRowsHtml = report.cases
    .map((c) => {
      const lowPct = Math.min(100, Math.max(0, c.wilson.low * 100));
      const highPct = Math.min(100, Math.max(lowPct, c.wilson.high * 100));
      const widthPct = Math.max(1.5, highPct - lowPct);
      const ratePct = Math.min(100, Math.max(0, c.passRate * 100));

      const priorityClass =
        c.priority === 'blocker'
          ? 'badge-blocker'
          : c.priority === 'standard'
            ? 'badge-standard'
            : 'badge-exploratory';

      const triageClass =
        c.triageLabel === 'consistent_pass'
          ? 'triage-pass'
          : c.triageLabel === 'flaky'
            ? 'triage-flaky'
            : 'triage-fail';

      const barClass =
        c.passes === c.total ? 'ci-fill-ok' : c.passes === 0 ? 'ci-fill-bad' : 'ci-fill-warn';

      const reasonsHtml =
        c.failureReasons.length === 0 && c.budgetTrips.length === 0
          ? '<span class="muted">—</span>'
          : `<ul class="reasons-list">${[
              ...c.budgetTrips.map((t) => `<li>Budget tripped: <code>${escapeHtml(t)}</code></li>`),
              ...c.failureReasons.map((r) => `<li>${escapeHtml(r)}</li>`),
            ].join('')}</ul>`;

      return `
        <tr>
          <td>
            <div class="case-id">${escapeHtml(c.id)}</div>
            <div class="case-title">${escapeHtml(c.title)}</div>
            <div class="case-cat">${escapeHtml(c.category)}</div>
          </td>
          <td><span class="badge ${priorityClass}">${escapeHtml(c.priority)}</span></td>
          <td class="mono">
            <strong>${c.passes}/${c.total}</strong> (${formatPct(c.passRate)})
            ${c.stoppedEarly ? '<span class="early-tag" title="Sequential 3-or-N early stop">3-stop</span>' : ''}
          </td>
          <td>
            <div class="ci-cell">
              <div class="ci-numbers mono">[${formatPct(c.wilson.low)}, ${formatPct(c.wilson.high)}]</div>
              <div class="ci-track" title="Wilson 95% CI: ${formatPct(c.wilson.low)} to ${formatPct(c.wilson.high)}">
                <div class="ci-fill ${barClass}" style="left:${lowPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
                <div class="ci-dot" style="left:${ratePct.toFixed(1)}%"></div>
                <div class="ci-target" style="left:${targetPct.toFixed(1)}%"></div>
              </div>
            </div>
          </td>
          <td><span class="badge ${triageClass}">${escapeHtml(formatTriageDisplay(c.triageLabel))}</span></td>
          <td class="mono">
            <div>$${c.costUsd.toFixed(4)}</div>
            <div class="muted-sm">${c.tokens.total.toLocaleString('en-US')} tok · p95 ${Math.round(c.latencyMs.p95)}ms</div>
          </td>
          <td>${reasonsHtml}</td>
        </tr>`;
    })
    .join('\n');

  let baselineSectionHtml = '';
  if (report.baselineComparison) {
    const cmp = report.baselineComparison;
    const verdictClass =
      cmp.verdict === 'improved' || cmp.verdict === 'non_inferior'
        ? 'triage-pass'
        : cmp.verdict === 'regressed'
          ? 'triage-fail'
          : 'triage-flaky';
    const sign = cmp.delta >= 0 ? '+' : '';
    const perTaskRows = cmp.perTask
      .map((t) => {
        const dSign = t.delta >= 0 ? '+' : '';
        return `<tr>
          <td class="mono">${escapeHtml(t.id)}</td>
          <td class="mono">${formatPct(t.rateA)}</td>
          <td class="mono">${formatPct(t.rateB)}</td>
          <td class="mono">${dSign}${(t.delta * 100).toFixed(1)} pts</td>
        </tr>`;
      })
      .join('\n');

    baselineSectionHtml = `
      <section class="card full">
        <div class="section-head">
          <h2>Baseline Paired Comparison</h2>
          <span class="badge ${verdictClass}">${escapeHtml(cmp.verdict.toUpperCase())}</span>
        </div>
        <p class="summary-copy">
          Baseline <strong>${formatPct(cmp.rateA)}</strong> (${cmp.runsA} runs) &rarr;
          Candidate <strong>${formatPct(cmp.rateB)}</strong> (${cmp.runsB} runs) &middot;
          Delta <strong>${sign}${(cmp.delta * 100).toFixed(1)} pts</strong>
          (95% CI [${(cmp.ci.low * 100).toFixed(1)}%, ${(cmp.ci.high * 100).toFixed(1)}%])
          ${cmp.mcnemar ? `&middot; McNemar p=${cmp.mcnemar.p.toFixed(4)}` : ''}
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Task ID</th><th>Baseline</th><th>Candidate</th><th>Delta</th></tr>
            </thead>
            <tbody>${perTaskRows}</tbody>
          </table>
        </div>
        ${
          cmp.notes.length > 0
            ? `<ul class="notes-list">${cmp.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
            : ''
        }
      </section>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(pageTitle)} &middot; Eval Report</title>
<style>
:root {
  --bg: #f5f7fa;
  --surface: #ffffff;
  --surface2: #f0f3f8;
  --border: #dde2ea;
  --text: #0d1424;
  --muted: #5a6578;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #059669;
  --ok-soft: rgba(5, 150, 105, 0.12);
  --warn: #c2740a;
  --warn-soft: rgba(194, 116, 10, 0.14);
  --bad: #d92d3a;
  --bad-soft: rgba(217, 45, 58, 0.12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #080b10;
    --surface: #0f141b;
    --surface2: #151b24;
    --border: #222b38;
    --text: #e8eef6;
    --muted: #8794a7;
    --accent: #4da3ff;
    --accent-soft: rgba(77, 163, 255, 0.14);
    --ok: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.14);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.15);
    --bad: #ff6b6b;
    --bad-soft: rgba(255, 107, 107, 0.15);
  }
}
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.5;
}
.wrap { max-width: 1180px; margin: 0 auto; padding: 32px 20px 56px; }
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 22px;
}
.eyebrow {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}
h1 { font-size: clamp(22px, 3.2vw, 32px); margin: 6px 0; letter-spacing: -0.02em; }
.meta { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.cta {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--text);
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--surface);
  padding: 9px 14px;
  border-radius: 8px;
  display: inline-block;
}
.cta:hover { border-color: var(--accent); color: var(--accent); }
.banner {
  border-radius: 12px;
  padding: 16px 20px;
  margin-bottom: 20px;
  border: 1px solid;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
}
.banner.ship { border-color: var(--ok); background: var(--ok-soft); }
.banner.block { border-color: var(--bad); background: var(--bad-soft); }
.verdict-pill {
  font-family: var(--mono);
  font-weight: 700;
  font-size: 13px;
  letter-spacing: 0.08em;
  padding: 5px 12px;
  border-radius: 6px;
  color: #fff;
}
.banner.ship .verdict-pill { background: #059669; }
.banner.block .verdict-pill { background: #d92d3a; }
.banner-reasons { flex: 1; min-width: 240px; }
.banner-reasons ul { margin: 0; padding-left: 18px; }
.kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 22px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
}
.card.full { margin-bottom: 20px; }
.kpi-label {
  font-family: var(--mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}
.kpi-value {
  font-family: var(--mono);
  font-size: 24px;
  font-weight: 700;
  margin: 6px 0 4px;
  letter-spacing: -0.02em;
}
.kpi-sub { font-size: 12.5px; color: var(--muted); font-family: var(--mono); }
.section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
h2 { font-size: 16px; margin: 0; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th, td {
  text-align: left;
  padding: 11px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
th {
  font-family: var(--mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  background: var(--surface2);
}
.case-id { font-family: var(--mono); font-weight: 600; font-size: 13px; }
.case-title { color: var(--text); margin-top: 2px; }
.case-cat { font-family: var(--mono); font-size: 11.5px; color: var(--muted); margin-top: 2px; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }
.muted-sm { color: var(--muted); font-size: 11.5px; margin-top: 2px; }
.badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
}
.badge-blocker { background: var(--bad-soft); color: var(--bad); border-color: var(--bad); }
.badge-standard { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
.badge-exploratory { background: var(--surface2); color: var(--muted); border-color: var(--border); }
.triage-pass { background: var(--ok-soft); color: var(--ok); border-color: var(--ok); }
.triage-flaky { background: var(--warn-soft); color: var(--warn); border-color: var(--warn); }
.triage-fail { background: var(--bad-soft); color: var(--bad); border-color: var(--bad); }
.early-tag {
  display: inline-block;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--surface2);
  border: 1px solid var(--border);
  color: var(--muted);
  margin-left: 4px;
}
.ci-cell { min-width: 155px; }
.ci-numbers { font-size: 12px; margin-bottom: 5px; }
.ci-track {
  position: relative;
  height: 8px;
  border-radius: 5px;
  background: var(--surface2);
  border: 1px solid var(--border);
}
.ci-fill { position: absolute; top: 0; bottom: 0; border-radius: 4px; }
.ci-fill-ok { background: var(--ok); }
.ci-fill-warn { background: var(--warn); }
.ci-fill-bad { background: var(--bad); }
.ci-dot {
  position: absolute;
  top: -3px;
  width: 12px;
  height: 12px;
  margin-left: -6px;
  border-radius: 50%;
  background: var(--surface);
  border: 2px solid var(--text);
}
.ci-target {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 0;
  border-left: 2px dashed var(--warn);
}
.reasons-list { margin: 0; padding-left: 16px; font-size: 12.5px; }
.summary-copy { margin: 0 0 12px; font-size: 13.5px; }
.notes-list { margin: 10px 0 0; padding-left: 18px; font-size: 12.5px; color: var(--muted); }
footer {
  margin-top: 22px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--muted);
}
footer a { color: var(--accent); text-decoration: none; }
@media (max-width: 860px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 520px) {
  .kpis { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">Production Agent Testing Kit &middot; Mode: ${escapeHtml(report.mode.toUpperCase())}</div>
      <h1>${escapeHtml(pageTitle)}</h1>
      <div class="meta">Generated ${escapeHtml(report.generatedAt)} &middot; Gate Target ${formatPct(report.gate.target)} lower bound</div>
    </div>
    <div>
      <a class="cta" href="${escapeHtml(deepCalcUrl)}">Open Wilson Sample-Size Calculator &rarr;</a>
    </div>
  </header>

  <div class="banner ${isShip ? 'ship' : 'block'}">
    <span class="verdict-pill">${escapeHtml(report.gate.verdict)}</span>
    <div class="banner-reasons">
      <ul>
        ${report.gate.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
      </ul>
    </div>
  </div>

  <section class="kpis">
    <div class="card">
      <div class="kpi-label">Cases &amp; Runs</div>
      <div class="kpi-value">${report.totals.cases} cases</div>
      <div class="kpi-sub">${report.totals.passes}/${report.totals.runs} runs passed &middot; ${report.gate.blockerCases} blocker</div>
    </div>
    <div class="card">
      <div class="kpi-label">Suite / Pooled Wilson 95% CI</div>
      <div class="kpi-value">[${formatPct(report.gate.suiteCi.low)}, ${formatPct(report.gate.suiteCi.high)}]</div>
      <div class="kpi-sub">Pooled [${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}] &middot; Target ${formatPct(report.gate.target)}</div>
    </div>
    <div class="card">
      <div class="kpi-label">3+2 Flaky Triage</div>
      <div class="kpi-value">${report.totals.triageCounts.flaky} flaky</div>
      <div class="kpi-sub">${report.totals.triageCounts.consistentPass} pass &middot; ${report.totals.triageCounts.consistentFail} fail</div>
    </div>
    <div class="card">
      <div class="kpi-label">Total Cost, Tokens &amp; Latency</div>
      <div class="kpi-value">$${report.totals.costUsd.toFixed(4)}</div>
      <div class="kpi-sub">$${report.totals.costPerRunUsd.toFixed(4)}/run &middot; ${report.totals.tokens.total.toLocaleString('en-US')} tok &middot; p50 ${Math.round(report.totals.latencyMs.p50)}ms / p95 ${Math.round(report.totals.latencyMs.p95)}ms</div>
    </div>
  </section>

  <section class="card full">
    <div class="section-head">
      <h2>Per-Case Trajectory &amp; Statistical Breakdown</h2>
      <span class="meta">Dashed marker = ${formatPct(report.gate.target)} Wilson lower-bound target</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case</th>
            <th>Priority</th>
            <th>Pass / Total</th>
            <th>Wilson 95% CI</th>
            <th>3+2 Triage</th>
            <th>Cost &amp; Latency</th>
            <th>Failure Reasons</th>
          </tr>
        </thead>
        <tbody>
          ${caseRowsHtml}
        </tbody>
      </table>
    </div>
  </section>

  ${baselineSectionHtml}

  <footer>
    <span>production-agent-testing-kit &middot; Statistical Release Gate</span>
    <a href="${escapeHtml(deepCalcUrl)}">Interactive Wilson Score Calculator (${escapeHtml(baseCalcUrl)})</a>
  </footer>
</div>
</body>
</html>
`;
}

function sanitizeMdCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderMarkdownSummary(report: EvalSuiteReport): string {
  const badge = report.gate.verdict === 'SHIP' ? 'SHIP (PASS)' : 'BLOCK (FAIL)';
  const lines: string[] = [
    `## Agent Eval Gate: **${badge}** — ${report.suiteName}`,
    '',
    `- **Mode:** \`${report.mode}\` | **Cases:** ${report.totals.cases} (${report.gate.blockerCases} blocker) | **Runs:** ${report.totals.passes}/${report.totals.runs} (${formatPct(report.totals.rawRunPassRate)})`,
    `- **Suite 95% CI:** \`[${formatPct(report.gate.suiteCi.low)}, ${formatPct(report.gate.suiteCi.high)}]\` (target lower bound \`>= ${formatPct(report.gate.target)}\`) | **Pooled Wilson 95% CI:** \`[${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}]\``,
    `- **3+2 Triage:** ${report.totals.triageCounts.consistentPass} consistent pass, ${report.totals.triageCounts.flaky} flaky, ${report.totals.triageCounts.consistentFail} consistent fail`,
    `- **Spend & Latency:** \`$${report.totals.costUsd.toFixed(4)}\` (\`$${report.totals.costPerRunUsd.toFixed(4)}/run\`) | \`${report.totals.tokens.total}\` tokens | p50 \`${Math.round(report.totals.latencyMs.p50)}ms\` / p95 \`${Math.round(report.totals.latencyMs.p95)}ms\``,
    '',
    ...report.gate.reasons.map((r) => `> ${r}`),
    '',
    '| Case | Priority | Pass/Total | Wilson 95% CI | Triage | Cost | Notes |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const c of report.cases) {
    const notes =
      c.failureReasons.length > 0
        ? sanitizeMdCell(c.failureReasons.join('; '))
        : c.budgetTrips.length > 0
          ? sanitizeMdCell(`Budget trip: ${c.budgetTrips.join(', ')}`)
          : c.stoppedEarly
            ? '3-run early stop'
            : 'OK';
    lines.push(
      `| \`${sanitizeMdCell(c.id)}\` | ${c.priority} | ${c.passes}/${c.total} (${formatPct(c.passRate)}) | [${formatPct(c.wilson.low)}, ${formatPct(c.wilson.high)}] | ${formatTriageDisplay(c.triageLabel)} | $${c.costUsd.toFixed(4)} | ${notes} |`,
    );
  }

  if (report.baselineComparison) {
    const cmp = report.baselineComparison;
    const sign = cmp.delta >= 0 ? '+' : '';
    lines.push(
      '',
      `### Baseline Comparison: **${cmp.verdict.toUpperCase()}**`,
      `Baseline ${formatPct(cmp.rateA)} -> Candidate ${formatPct(cmp.rateB)} (${sign}${(cmp.delta * 100).toFixed(1)} pts, 95% CI [${(cmp.ci.low * 100).toFixed(1)}%, ${(cmp.ci.high * 100).toFixed(1)}%]).`,
    );
  }

  return `${lines.join('\n')}\n`;
}
