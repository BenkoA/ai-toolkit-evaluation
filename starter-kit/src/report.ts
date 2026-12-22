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
  type ProviderDriftReport,
  type TaskRuns,
  type Triage,
} from './compare.js';
import type { StratifiedMutationReport } from './external-mutations.js';
import type { BudgetReport, LimitName } from './guardrails.js';
import { isPlaceholderPricingModel } from './llm-replay.js';
import {
  assignSplit,
  attributeFailure,
  overfitSignal,
  summarizeFailureAttributions,
  type FailureAttribution,
  type FailureLayer,
  type SuiteFailureAttributionSummary,
} from './pipeline.js';
import { summarizeTrace, type Priority, type Split, type Trace } from './schemas.js';
import {
  mean,
  passToTheK,
  suitePassToTheK,
  wilson,
  type Interval,
  type PassPowerKResult,
  type SuitePassPowerKSummary,
} from './stats.js';
import {
  summarizeSuiteJudgeMetrics,
  type JudgeCallMetrics,
  type SuiteJudgeMetricsSummary,
} from './tiered-grader.js';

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
  simulated?: boolean;
  replayed?: boolean;
  deterministicReplay?: boolean;
  judgeMetrics?: JudgeCallMetrics;
}

export interface EvalCaseInput {
  id: string;
  title?: string;
  /** Defaults to "standard". Any failed run on a "blocker" case forces a BLOCK verdict. */
  priority?: Priority;
  category?: string;
  /** Deterministic dev vs held-out split (defaults to `assignSplit(id)`). */
  split?: Split;
  /** Granular component tags (`model:*`, `prompt:*`, `tool:*`, `category:*`). */
  tags?: string[];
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
  split: Split;
  tags: string[];
  outcomes: boolean[];
  passes: number;
  total: number;
  passRate: number;
  wilson: Interval;
  /** Multi-run reliability `pass^k` (default k=3) alongside `pass@k`. */
  passPowerK: PassPowerKResult;
  triage: Triage;
  triageLabel: TriageLabel;
  stoppedEarly: boolean;
  simulatedRuns: number;
  realRuns: number;
  isSimulated: boolean;
  deterministicReplay: boolean;
  judgeCalls: number;
  simulatedJudgeCalls: number;
  tokens: TokenUsageSummary;
  costUsd: number;
  costPerRunUsd: number;
  cacheSavedUsd: number;
  latencyMs: LatencyStats;
  budgetTrips: LimitName[];
  failureReasons: string[];
  /** Deduplicated root-cause layer attributions across failing runs for this case. */
  failureAttributions: FailureAttribution[];
  /** Dominant failure layer when `passes < total`. */
  primaryFailureLayer?: FailureLayer;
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

export type EvidenceMode = 'real' | 'mixed' | 'simulated';

export interface SplitOverfitSummary {
  devCases: number;
  heldoutCases: number;
  devRate: number;
  heldoutRate: number;
  devCi95: CI;
  heldoutCi95: CI;
  gap: number;
  overfitDetected: boolean;
}

export interface SuiteCalibrationSummary {
  status: 'calibrated' | 'pending_human_labels' | 'failed';
  annotatorCount: number;
  itemCount: number;
  humanCeilingKappa?: number;
  judgeConsensusKappa?: number;
  ceilingAttainmentRatio?: number | null;
  labellingHtmlPath?: string;
  note: string;
}

export interface SuiteSelectionSummary {
  mode: 'full' | 'changed_only';
  selectedCases: number;
  skippedUnchangedCases: number;
  changedComponents: string[];
}

export interface EvalSuiteReport {
  schemaVersion: 1;
  suiteName: string;
  mode: 'pr' | 'nightly' | 'custom';
  generatedAt: string;
  evidenceMode: EvidenceMode;
  placeholderPricingNotice?: string;
  totals: {
    cases: number;
    runs: number;
    passes: number;
    failures: number;
    simulatedRuns: number;
    realRuns: number;
    judgeCalls: number;
    cheapJudgeCalls: number;
    strongJudgeCalls: number;
    simulatedJudgeCalls: number;
    skippedJudgeCalls: number;
    judgeCallsPerRun: number;
    placeholderPricingUsed: boolean;
    placeholderPricingModels: string[];
    /** Mean of per-case pass rates (each task weighted equally). */
    overallPassRate: number;
    /** Raw pooled run pass rate (`passes / runs`). */
    rawRunPassRate: number;
    pooledWilson: Interval;
    /** Suite-level `pass^k` multi-run reliability summary (default k=3). */
    passPowerK: SuitePassPowerKSummary;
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
  splitSummary?: SplitOverfitSummary;
  judgeSummary?: SuiteJudgeMetricsSummary;
  calibrationSummary?: SuiteCalibrationSummary;
  mutationSummary?: StratifiedMutationReport;
  selectionSummary?: SuiteSelectionSummary;
  driftSummary?: ProviderDriftReport;
  /** Root-cause failure attribution across prompt, retrieval, tool contract, trajectory loop, model truncation, and budget. */
  failureAttributionSummary: SuiteFailureAttributionSummary;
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
  /** Block release when `splitSummary.overfitDetected` is true. Default false. */
  blockOnOverfit?: boolean;
  /** Optional baseline TaskRuns for paired A/B regression comparison (`comparePaired`). */
  baseline?: TaskRuns;
  /** Options forwarded to `comparePaired` when `baseline` is supplied. */
  compareOptions?: CompareOptions;
  /** Block release when `baselineComparison.verdict === "regressed"`. Default true. */
  blockOnRegression?: boolean;
  /** Bootstrap options forwarded to `releaseGate`. */
  bootstrapOptions?: BootstrapOptions;
  /** Optional explicit model names to check against `PLACEHOLDER_PRICING_MODELS`. */
  modelsUsed?: string[];
  /** Horizon `k` for multi-run `pass^k` reliability reporting (default 3). */
  passKHorizon?: number;
  /** Optional pre-aggregated judge metrics summary (auto-computed when `sample.judgeMetrics` is present). */
  judgeSummary?: SuiteJudgeMetricsSummary;
  calibrationSummary?: SuiteCalibrationSummary;
  mutationSummary?: StratifiedMutationReport;
  selectionSummary?: SuiteSelectionSummary;
  driftSummary?: ProviderDriftReport;
  /** Optional pre-computed failure attribution summary (auto-computed from failed runs when omitted). */
  failureAttributionSummary?: SuiteFailureAttributionSummary;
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
  const passKHorizon = input.passKHorizon ?? 3;
  if (!Number.isInteger(passKHorizon) || passKHorizon < 1) {
    throw new RangeError(`passKHorizon must be a positive integer, got ${passKHorizon}`);
  }

  const seenIds = new Set<string>();
  const allDurations: number[] = [];
  const suiteBudgetTrips: Array<{ caseId: string; limit: LimitName }> = [];
  const allJudgeMetrics: JudgeCallMetrics[] = [];
  const allFailureAttributions: Array<{ caseId: string; attribution: FailureAttribution }> = [];
  const placeholderModelsFound = new Set<string>();
  for (const m of input.modelsUsed ?? []) {
    if (isPlaceholderPricingModel(m)) placeholderModelsFound.add(m);
  }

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
    let simulatedRuns = 0;
    let realRuns = 0;
    let detReplayCount = 0;
    let caseJudgeCalls = 0;
    let caseSimulatedJudgeCalls = 0;
    const caseDurations: number[] = [];
    const caseTrips: LimitName[] = [];
    const reasons = new Set<string>(c.failureReasons ?? []);
    const caseAttributionByLayer = new Map<FailureLayer, FailureAttribution>();
    const caseLayerCounts = new Map<FailureLayer, number>();

    for (const sample of samples) {
      if (sample.simulated) {
        simulatedRuns += 1;
      } else {
        realRuns += 1;
      }
      if (sample.deterministicReplay || sample.replayed) {
        detReplayCount += 1;
      }
      if (sample.judgeMetrics) {
        allJudgeMetrics.push(sample.judgeMetrics);
        caseJudgeCalls += sample.judgeMetrics.totalJudgeCalls;
        caseSimulatedJudgeCalls += sample.judgeMetrics.simulatedJudgeCalls ?? 0;
      }
      if (sample.trace) {
        for (const ev of sample.trace.events) {
          if (ev.type === 'model_turn') {
            if (isPlaceholderPricingModel(ev.returnedModel)) {
              placeholderModelsFound.add(ev.returnedModel);
            } else if (isPlaceholderPricingModel(ev.requestedModel)) {
              placeholderModelsFound.add(ev.requestedModel);
            }
          }
        }
      }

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

      if (!sample.passed) {
        const runTrips: string[] = [];
        if (sample.budgetReport?.status === 'stopped' && sample.budgetReport.stoppedBy) {
          runTrips.push(sample.budgetReport.stoppedBy);
        } else if (traceSummary && traceSummary.guardrailTrips.length > 0) {
          runTrips.push(...traceSummary.guardrailTrips);
        }
        const attr = attributeFailure({
          trace: sample.trace,
          error: sample.error,
          failureReasons: c.failureReasons,
          budgetTrips: runTrips,
          tags: c.tags,
        });
        allFailureAttributions.push({ caseId: c.id, attribution: attr });
        if (!caseAttributionByLayer.has(attr.layer)) {
          caseAttributionByLayer.set(attr.layer, attr);
        }
        caseLayerCounts.set(attr.layer, (caseLayerCounts.get(attr.layer) ?? 0) + 1);
      }
    }

    const caseWilson = wilson(passes, total);
    const casePassPowerK = passToTheK(passes, total, passKHorizon);
    const caseTriage = triage(outcomes);
    const priority: Priority = c.priority ?? 'standard';
    const split: Split = c.split ?? assignSplit(c.id);
    const failureAttributions = [...caseAttributionByLayer.values()];
    let primaryFailureLayer: FailureLayer | undefined;
    let bestLayerCount = 0;
    for (const [layer, cnt] of caseLayerCounts.entries()) {
      if (cnt > bestLayerCount) {
        bestLayerCount = cnt;
        primaryFailureLayer = layer;
      }
    }

    return {
      id: c.id,
      title: c.title ?? c.id,
      priority,
      category: c.category ?? 'general',
      split,
      tags: c.tags ? [...c.tags] : [],
      outcomes,
      passes,
      total,
      passRate: caseWilson.rate,
      wilson: caseWilson,
      passPowerK: casePassPowerK,
      triage: caseTriage,
      triageLabel: mapTriageLabel(caseTriage.group),
      stoppedEarly: c.stoppedEarly ?? false,
      simulatedRuns,
      realRuns,
      isSimulated: simulatedRuns > 0,
      deterministicReplay: detReplayCount === total && total > 0,
      judgeCalls: caseJudgeCalls,
      simulatedJudgeCalls: caseSimulatedJudgeCalls,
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
      failureAttributions,
      ...(primaryFailureLayer ? { primaryFailureLayer } : {}),
    };
  });

  const totalRuns = caseReports.reduce((sum, c) => sum + c.total, 0);
  const totalPasses = caseReports.reduce((sum, c) => sum + c.passes, 0);
  const totalFailures = totalRuns - totalPasses;
  const overallPassRate = mean(caseReports.map((c) => c.passRate));
  const pooledWilson = wilson(totalPasses, totalRuns);
  const suitePassK = suitePassToTheK(
    caseReports.map((c) => ({ successes: c.passes, runs: c.total })),
    passKHorizon,
  );
  const failureAttributionSummary =
    input.failureAttributionSummary ?? summarizeFailureAttributions(allFailureAttributions);

  const triageCounts = {
    consistentPass: caseReports.filter((c) => c.triageLabel === 'consistent_pass').length,
    flaky: caseReports.filter((c) => c.triageLabel === 'flaky').length,
    consistentFail: caseReports.filter((c) => c.triageLabel === 'consistent_fail').length,
  };

  const totalInputTokens = caseReports.reduce((sum, c) => sum + c.tokens.input, 0);
  const totalOutputTokens = caseReports.reduce((sum, c) => sum + c.tokens.output, 0);
  const totalCostUsd = caseReports.reduce((sum, c) => sum + c.costUsd, 0);
  const totalCacheSavedUsd = caseReports.reduce((sum, c) => sum + c.cacheSavedUsd, 0);
  const totalSimulatedRuns = caseReports.reduce((sum, c) => sum + c.simulatedRuns, 0);
  const totalRealRuns = caseReports.reduce((sum, c) => sum + c.realRuns, 0);
  const evidenceMode: EvidenceMode =
    totalSimulatedRuns === 0 ? 'real' : totalRealRuns === 0 ? 'simulated' : 'mixed';

  const computedJudgeSummary: SuiteJudgeMetricsSummary | undefined =
    input.judgeSummary ??
    (allJudgeMetrics.length > 0
      ? summarizeSuiteJudgeMetrics(allJudgeMetrics, totalRuns)
      : undefined);

  const placeholderPricingModels = [...placeholderModelsFound].sort();
  const placeholderPricingUsed = placeholderPricingModels.length > 0;
  const placeholderPricingNotice = placeholderPricingUsed
    ? `[PLACEHOLDER PRICING] Cost/cache-savings estimates for ${placeholderPricingModels.join(', ')} use unpublished placeholder rates ($1.50/$8.00 per 1M tokens) — replace DEFAULT_MODEL_PRICING with published rates.`
    : undefined;

  const nonExploratory = caseReports.filter((c) => c.priority !== 'exploratory');
  const gatedCases =
    input.includeExploratoryInGate || nonExploratory.length === 0 ? caseReports : nonExploratory;

  const gatedTaskRuns: TaskRuns = {};
  const devTaskRuns: TaskRuns = {};
  const heldoutTaskRuns: TaskRuns = {};
  for (const c of gatedCases) {
    gatedTaskRuns[c.id] = c.outcomes;
    if (c.split === 'heldout') {
      heldoutTaskRuns[c.id] = c.outcomes;
    } else {
      devTaskRuns[c.id] = c.outcomes;
    }
  }

  let splitSummary: SplitOverfitSummary | undefined;
  const devCaseCount = Object.keys(devTaskRuns).length;
  const heldoutCaseCount = Object.keys(heldoutTaskRuns).length;
  if (devCaseCount > 0 && heldoutCaseCount > 0) {
    const sig = overfitSignal(devTaskRuns, heldoutTaskRuns, {
      seed: input.bootstrapOptions?.seed,
    });
    splitSummary = {
      devCases: devCaseCount,
      heldoutCases: heldoutCaseCount,
      devRate: sig.dev.rate,
      heldoutRate: sig.heldout.rate,
      devCi95: sig.dev.ci,
      heldoutCi95: sig.heldout.ci,
      gap: sig.gap,
      overfitDetected: sig.overfit,
    };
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
  if (input.blockOnOverfit === true && splitSummary?.overfitDetected) {
    gateFailureReasons.push(
      `Held-out split overfitting detected: held-out 95% CI [${(splitSummary.heldoutCi95.low * 100).toFixed(1)}%, ${(splitSummary.heldoutCi95.high * 100).toFixed(1)}%] sits strictly below dev 95% CI [${(splitSummary.devCi95.low * 100).toFixed(1)}%, ${(splitSummary.devCi95.high * 100).toFixed(1)}%] (gap ${(splitSummary.gap * 100).toFixed(1)} pts)`,
    );
  }

  const passed = gateFailureReasons.length === 0;
  const reasons = passed
    ? [
        `Suite 95% CI lower bound ${(gateDecision.ci.low * 100).toFixed(1)}% clears ${(target * 100).toFixed(1)}% target (${blockerCases.length} blocker case(s) 100% green).`,
      ]
    : gateFailureReasons;

  const totalJudgeCalls = computedJudgeSummary?.totalJudgeCalls ?? 0;
  const cheapJudgeCalls = computedJudgeSummary?.cheapJudgeCalls ?? 0;
  const strongJudgeCalls = computedJudgeSummary?.strongJudgeCalls ?? 0;
  const simulatedJudgeCalls = computedJudgeSummary?.simulatedJudgeCalls ?? 0;
  const skippedJudgeCalls = computedJudgeSummary?.skippedRubricAssertions ?? 0;
  const judgeCallsPerRun =
    computedJudgeSummary?.judgeCallsPerRun ??
    (totalRuns > 0 ? Number((totalJudgeCalls / totalRuns).toFixed(4)) : 0);

  return {
    schemaVersion: 1,
    suiteName: input.suiteName ?? 'Agent Trajectory Evaluation Suite',
    mode: input.mode ?? 'custom',
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    evidenceMode,
    ...(placeholderPricingNotice ? { placeholderPricingNotice } : {}),
    totals: {
      cases: caseReports.length,
      runs: totalRuns,
      passes: totalPasses,
      failures: totalFailures,
      simulatedRuns: totalSimulatedRuns,
      realRuns: totalRealRuns,
      judgeCalls: totalJudgeCalls,
      cheapJudgeCalls,
      strongJudgeCalls,
      simulatedJudgeCalls,
      skippedJudgeCalls,
      judgeCallsPerRun,
      placeholderPricingUsed,
      placeholderPricingModels,
      overallPassRate,
      rawRunPassRate: totalPasses / totalRuns,
      pooledWilson,
      passPowerK: suitePassK,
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
    ...(splitSummary ? { splitSummary } : {}),
    ...(computedJudgeSummary ? { judgeSummary: computedJudgeSummary } : {}),
    ...(input.calibrationSummary ? { calibrationSummary: input.calibrationSummary } : {}),
    ...(input.mutationSummary ? { mutationSummary: input.mutationSummary } : {}),
    ...(input.selectionSummary ? { selectionSummary: input.selectionSummary } : {}),
    ...(input.driftSummary ? { driftSummary: input.driftSummary } : {}),
    failureAttributionSummary,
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

      const layerBadge = c.primaryFailureLayer
        ? `<div style="margin-bottom:4px"><span class="early-tag" title="${escapeHtml(c.failureAttributions[0]?.remediation ?? '')}">layer: ${escapeHtml(c.primaryFailureLayer)}</span></div>`
        : '';

      const reasonsHtml =
        c.failureReasons.length === 0 && c.budgetTrips.length === 0 && !c.primaryFailureLayer
          ? '<span class="muted">—</span>'
          : `${layerBadge}<ul class="reasons-list">${[
              ...c.budgetTrips.map((t) => `<li>Budget tripped: <code>${escapeHtml(t)}</code></li>`),
              ...c.failureReasons.map((r) => `<li>${escapeHtml(r)}</li>`),
            ].join('')}</ul>`;

      const passKHtml =
        c.passPowerK.unbiased !== null
          ? `pass^${c.passPowerK.k}: ${formatPct(c.passPowerK.unbiased)}`
          : `pass^${c.passPowerK.k}: N/A (n=${c.total})`;

      return `
        <tr>
          <td>
            <div class="case-id">${escapeHtml(c.id)} ${c.isSimulated ? '<span class="badge triage-flaky">[SIMULATED]</span>' : ''} <span class="early-tag">${escapeHtml(c.split)}</span></div>
            <div class="case-title">${escapeHtml(c.title)}</div>
            <div class="case-cat">${escapeHtml(c.category)}</div>
          </td>
          <td><span class="badge ${priorityClass}">${escapeHtml(c.priority)}</span></td>
          <td class="mono">
            <strong>${c.passes}/${c.total}</strong> (${formatPct(c.passRate)})
            ${c.stoppedEarly ? '<span class="early-tag" title="Sequential 3-or-N early stop">3-stop</span>' : ''}
            <div class="muted-sm">${passKHtml}</div>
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

  const simulatedWarningText =
    report.evidenceMode !== 'real'
      ? `[SIMULATED EVIDENCE] ${report.totals.simulatedRuns} of ${report.totals.runs} runs used simulated bootstrap recordings or deterministic fixtures ($0 live API spend). Confidence intervals on 1-run deterministic replays carry no stochastic model variance. Set an API key (GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY) and run 'npm run record -- --live' to record real model traces.`
      : '';

  const simulatedBannerHtml = simulatedWarningText
    ? `<div class="banner" style="border-color:var(--warn);background:var(--warn-soft)">
        <span class="verdict-pill" style="background:#c2740a">[SIMULATED]</span>
        <div class="banner-reasons"><p style="margin:0;font-weight:600">${escapeHtml(simulatedWarningText)}</p>${
          report.placeholderPricingNotice
            ? `<p style="margin:6px 0 0;font-size:12.5px">${escapeHtml(report.placeholderPricingNotice)}</p>`
            : ''
        }</div>
      </div>`
    : report.placeholderPricingNotice
      ? `<div class="banner" style="border-color:var(--warn);background:var(--warn-soft)">
          <span class="verdict-pill" style="background:#c2740a">[PRICING]</span>
          <div class="banner-reasons"><p style="margin:0">${escapeHtml(report.placeholderPricingNotice)}</p></div>
        </div>`
      : '';

  const extraSectionsHtml: string[] = [];

  if (report.judgeSummary || report.splitSummary || report.calibrationSummary) {
    const cards: string[] = [];
    if (report.judgeSummary) {
      const js = report.judgeSummary;
      const simInfo =
        js.simulatedJudgeCalls > 0
          ? `${js.simulatedJudgeCalls} simulated heuristic checks [SIMULATED] (not real LLM judge verdicts)`
          : `${js.cheapJudgeCalls} cheap / ${js.strongJudgeCalls} strong`;
      cards.push(`<div class="card">
        <div class="kpi-label">Tiered Judge Calls / Run</div>
        <div class="kpi-value">${js.judgeCallsPerRun.toFixed(2)} real/run</div>
        <div class="kpi-sub">${js.totalJudgeCalls} real calls (${escapeHtml(simInfo)}) &middot; ${js.skippedRubricAssertions} skipped by free checks</div>
      </div>`);
    }
    if (report.splitSummary) {
      const sp = report.splitSummary;
      cards.push(`<div class="card">
        <div class="kpi-label">Dev vs Held-Out Split</div>
        <div class="kpi-value">${sp.overfitDetected ? 'OVERFIT ALERT' : 'BALANCED'}</div>
        <div class="kpi-sub">Dev (${sp.devCases}): ${formatPct(sp.devRate)} [${formatPct(sp.devCi95.low)}, ${formatPct(sp.devCi95.high)}] &middot; Held-out (${sp.heldoutCases}): ${formatPct(sp.heldoutRate)} [${formatPct(sp.heldoutCi95.low)}, ${formatPct(sp.heldoutCi95.high)}]</div>
      </div>`);
    }
    if (report.calibrationSummary) {
      const cal = report.calibrationSummary;
      const statusDisplay =
        cal.status === 'pending_human_labels'
          ? 'PENDING_HUMAN_LABELS'
          : cal.status.toUpperCase();
      const kappaLine =
        cal.status === 'calibrated' &&
        cal.humanCeilingKappa !== undefined &&
        cal.judgeConsensusKappa !== undefined
          ? `Human ceiling κ=${cal.humanCeilingKappa.toFixed(3)} &middot; Judge κ=${cal.judgeConsensusKappa.toFixed(3)}${
              cal.ceilingAttainmentRatio != null
                ? ` (${(cal.ceilingAttainmentRatio * 100).toFixed(0)}% of ceiling)`
                : ''
            }`
          : escapeHtml(cal.note);
      const linkHtml = cal.labellingHtmlPath
        ? ` &middot; <a href="${escapeHtml(cal.labellingHtmlPath)}">Open QA Labelling UI (${cal.itemCount} items)</a>`
        : '';
      cards.push(`<div class="card">
        <div class="kpi-label">Dual-QA Judge Calibration</div>
        <div class="kpi-value">${escapeHtml(statusDisplay)}</div>
        <div class="kpi-sub">${kappaLine}${linkHtml}</div>
      </div>`);
    }
    extraSectionsHtml.push(
      `<section class="kpis" style="grid-template-columns:repeat(${Math.max(1, cards.length)},minmax(0,1fr))">${cards.join('')}</section>`,
    );
  }

  if (report.mutationSummary) {
    const ms = report.mutationSummary;
    const auth = ms.byProvenance.author_synthetic;
    const tmpl = ms.byProvenance.placeholder_template;
    const prod = ms.byProvenance.production_incident;
    const ext = ms.byProvenance.frozen_external_model;
    const fmtBucket = (label: string, b: typeof prod | null, tag: string) =>
      b
        ? `<tr>
            <td><strong>${escapeHtml(label)}</strong> <span class="early-tag">${escapeHtml(tag)}</span></td>
            <td class="mono">${b.totalMutants}</td>
            <td class="mono">${b.totalMutants > 0 ? `${b.killedDeterministic}/${b.totalMutants} (${formatPct(b.deterministicKillScore)})` : '0/0 (empty)'}</td>
            <td class="mono">${b.totalMutants > 0 ? `${b.killedTiered}/${b.totalMutants} (${formatPct(b.tieredKillScore)})` : '0/0 (empty)'}</td>
            <td class="mono">${b.falsePositives}/${b.healthyBaselineRuns}</td>
          </tr>`
        : '';
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Stratified Broken-Agent Mutation Kill Score</h2>
          <span class="badge ${ms.realExternalCorpusEmpty ? 'triage-flaky' : 'triage-pass'}">${
            ms.realExternalCorpusEmpty
              ? '0 REAL EXTERNAL MUTANTS'
              : `External ${ms.killedExternalTiered}/${ms.totalExternalMutants}`
          }</span>
        </div>
        <p class="summary-copy">${escapeHtml(ms.honestyNote)}</p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Provenance Bucket</th><th>Mutants</th><th>Deterministic Kill</th><th>Tiered Kill</th><th>Healthy False Positives</th></tr>
            </thead>
            <tbody>
              ${fmtBucket('Author Synthetic (examples/refund-agent)', auth, 'author-coupled')}
              ${fmtBucket('Placeholder Templates (external_broken_agents.frozen.json)', tmpl, 'author-coupled')}
              ${fmtBucket('Production Incidents', prod, 'independent')}
              ${fmtBucket('Frozen External Model', ext, 'independent')}
            </tbody>
          </table>
        </div>
      </section>`);
  }

  if (report.selectionSummary || report.driftSummary) {
    const sel = report.selectionSummary;
    const dr = report.driftSummary;
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Change-Impact Selection &amp; Nightly Provider Drift</h2>
          <span class="meta">${dr ? `Drift: ${escapeHtml(dr.status.toUpperCase())}` : 'History Tracking'}</span>
        </div>
        ${
          sel
            ? `<p class="summary-copy">Selection mode: <code>${escapeHtml(sel.mode)}</code> &middot; Selected <strong>${sel.selectedCases}</strong> case(s), skipped <strong>${sel.skippedUnchangedCases}</strong> unchanged &middot; Changed components: <code>${escapeHtml(sel.changedComponents.join(', ') || 'none')}</code></p>`
            : ''
        }
        ${
          dr
            ? `<p class="summary-copy">Provider drift status: <strong>${escapeHtml(dr.status)}</strong>${
                dr.passRateDelta !== undefined
                  ? ` &middot; Pass-rate delta ${(dr.passRateDelta * 100).toFixed(1)} pts (z=${(dr.suiteZScore ?? 0).toFixed(2)})`
                  : ''
              }${dr.simulatedWarning ? ` &middot; <em>${escapeHtml(dr.simulatedWarning)}</em>` : ''}</p>`
            : ''
        }
      </section>`);
  }

  if (report.failureAttributionSummary.totalAttributedFailures > 0) {
    const fa = report.failureAttributionSummary;
    const rows = fa.byLayer
      .map(
        (b) => `<tr>
          <td class="mono"><strong>${escapeHtml(b.layer)}</strong></td>
          <td class="mono">${b.failedRuns} (${formatPct(b.shareOfFailures)})</td>
          <td class="mono">${escapeHtml(b.affectedCaseIds.join(', '))}</td>
          <td>${escapeHtml(b.remediation)}</td>
        </tr>`,
      )
      .join('\n');
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Root-Cause Failure Attribution (Actionability Breakdown)</h2>
          <span class="meta">Dominant layer: ${escapeHtml(fa.dominantLayer ?? 'none')} (${fa.totalAttributedFailures} failed run(s))</span>
        </div>
        ${fa.topRemediation ? `<p class="summary-copy"><strong>Next action:</strong> ${escapeHtml(fa.topRemediation)}</p>` : ''}
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Failure Layer</th><th>Failed Runs</th><th>Affected Cases</th><th>Recommended Fix</th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>`);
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

  ${simulatedBannerHtml}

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
      <div class="kpi-sub">Pooled [${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}] &middot; ${report.totals.passPowerK.unbiasedMean !== null ? `pass^${report.totals.passPowerK.k} ${formatPct(report.totals.passPowerK.unbiasedMean)}` : `pass^${report.totals.passPowerK.k}: N/A (1-run mode)`}</div>
    </div>
    <div class="card">
      <div class="kpi-label">3+2 Flaky Triage</div>
      <div class="kpi-value">${report.totals.triageCounts.flaky} flaky</div>
      <div class="kpi-sub">${report.totals.triageCounts.consistentPass} pass &middot; ${report.totals.triageCounts.consistentFail} fail</div>
    </div>
    <div class="card">
      <div class="kpi-label">Total Cost, Tokens &amp; Latency</div>
      <div class="kpi-value">$${report.totals.costUsd.toFixed(4)}${report.totals.placeholderPricingUsed ? ' <span class="early-tag" title="Uses unpublished placeholder model rates">placeholder*</span>' : ''}</div>
      <div class="kpi-sub">$${report.totals.costPerRunUsd.toFixed(4)}/run &middot; ${report.totals.tokens.total.toLocaleString('en-US')} tok &middot; p50 ${Math.round(report.totals.latencyMs.p50)}ms / p95 ${Math.round(report.totals.latencyMs.p95)}ms</div>
    </div>
  </section>

  ${extraSectionsHtml.join('\n')}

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
  ];

  if (report.evidenceMode !== 'real') {
    lines.push(
      `> **[SIMULATED EVIDENCE]** ${report.totals.simulatedRuns} of ${report.totals.runs} runs used simulated bootstrap recordings or deterministic fixtures ($0 live API spend). Confidence intervals on 1-run deterministic replays carry no stochastic model variance. Set an API key (GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY) and run 'npm run record -- --live' to record real model traces.`,
      '',
    );
  }
  if (report.placeholderPricingNotice) {
    lines.push(`> ${report.placeholderPricingNotice}`, '');
  }

  const passPowerKLine =
    report.totals.passPowerK.unbiasedMean !== null
      ? `- **pass^${report.totals.passPowerK.k} Reliability:** \`${formatPct(report.totals.passPowerK.unbiasedMean)}\` (unbiased across ${report.totals.passPowerK.eligibleTasksForUnbiased} task(s), conservative Wilson-low^${report.totals.passPowerK.k} \`${formatPct(report.totals.passPowerK.wilsonLowMean)}\`)`
      : `- **pass^${report.totals.passPowerK.k} Reliability:** \`N/A\` (requires >= ${report.totals.passPowerK.k} stochastic runs/case; 1-run deterministic mode)`;

  lines.push(
    `- **Mode:** \`${report.mode}\` | **Evidence:** \`${report.evidenceMode}\` | **Cases:** ${report.totals.cases} (${report.gate.blockerCases} blocker) | **Runs:** ${report.totals.passes}/${report.totals.runs} (${formatPct(report.totals.rawRunPassRate)})`,
    `- **Suite 95% CI:** \`[${formatPct(report.gate.suiteCi.low)}, ${formatPct(report.gate.suiteCi.high)}]\` (target lower bound \`>= ${formatPct(report.gate.target)}\`) | **Pooled Wilson 95% CI:** \`[${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}]\``,
    passPowerKLine,
    `- **3+2 Triage:** ${report.totals.triageCounts.consistentPass} consistent pass, ${report.totals.triageCounts.flaky} flaky, ${report.totals.triageCounts.consistentFail} consistent fail`,
    `- **Spend & Latency:** \`$${report.totals.costUsd.toFixed(4)}\` (\`$${report.totals.costPerRunUsd.toFixed(4)}/run\`) | \`${report.totals.tokens.total}\` tokens | p50 \`${Math.round(report.totals.latencyMs.p50)}ms\` / p95 \`${Math.round(report.totals.latencyMs.p95)}ms\``,
  );

  if (report.judgeSummary) {
    const js = report.judgeSummary;
    const simNote =
      js.simulatedJudgeCalls > 0
        ? `, \`${js.simulatedJudgeCalls}\` simulated heuristic checks \`[SIMULATED]\` (not real judge verdicts)`
        : '';
    lines.push(
      `- **Tiered Judge:** \`${js.judgeCallsPerRun.toFixed(2)}\` real calls/run (\`${js.cheapJudgeCalls}\` cheap, \`${js.strongJudgeCalls}\` strong${simNote}, \`${js.skippedRubricAssertions}\` skipped by free deterministic checks)`,
    );
  }
  if (report.splitSummary) {
    const sp = report.splitSummary;
    lines.push(
      `- **Dev vs Held-Out Split:** Dev (${sp.devCases}) \`${formatPct(sp.devRate)}\` \`[${formatPct(sp.devCi95.low)}, ${formatPct(sp.devCi95.high)}]\` vs Held-out (${sp.heldoutCases}) \`${formatPct(sp.heldoutRate)}\` \`[${formatPct(sp.heldoutCi95.low)}, ${formatPct(sp.heldoutCi95.high)}]\` — overfit: \`${sp.overfitDetected}\``,
    );
  }
  if (report.calibrationSummary) {
    const cal = report.calibrationSummary;
    if (
      cal.status === 'calibrated' &&
      cal.humanCeilingKappa !== undefined &&
      cal.judgeConsensusKappa !== undefined
    ) {
      lines.push(
        `- **Judge Calibration:** \`CALIBRATED\` — Human ceiling κ=\`${cal.humanCeilingKappa.toFixed(3)}\`, Judge consensus κ=\`${cal.judgeConsensusKappa.toFixed(3)}\`${cal.labellingHtmlPath ? ` ([QA Labelling UI](${cal.labellingHtmlPath}))` : ''}`,
      );
    } else {
      lines.push(
        `- **Judge Calibration:** \`${cal.status === 'pending_human_labels' ? 'PENDING_HUMAN_LABELS' : cal.status.toUpperCase()}\` — ${cal.note}${cal.labellingHtmlPath ? ` ([QA Labelling UI](${cal.labellingHtmlPath}))` : ''}`,
      );
    }
  }
  if (report.mutationSummary) {
    const ms = report.mutationSummary;
    const auth = ms.byProvenance.author_synthetic;
    const tmpl = ms.byProvenance.placeholder_template;
    const prod = ms.byProvenance.production_incident;
    const ext = ms.byProvenance.frozen_external_model;
    lines.push(
      `- **Stratified Mutations:** Author Synthetic \`${auth ? `${auth.killedTiered}/${auth.totalMutants}` : 'n/a'}\` (author-coupled) | Placeholder Templates \`${tmpl.killedDeterministic}/${tmpl.totalMutants}\` det / \`${tmpl.killedTiered}/${tmpl.totalMutants}\` tiered (author-coupled) | Production Incidents \`${prod.killedTiered}/${prod.totalMutants}\` | Frozen External Model \`${ext.killedTiered}/${ext.totalMutants}\` — ${ms.honestyNote}`,
    );
  }
  if (report.selectionSummary) {
    const sel = report.selectionSummary;
    lines.push(
      `- **Change Selection:** mode=\`${sel.mode}\`, selected=${sel.selectedCases}, skipped=${sel.skippedUnchangedCases} (changed: \`${sel.changedComponents.join(', ') || 'none'}\`)`,
    );
  }
  if (report.driftSummary) {
    const dr = report.driftSummary;
    lines.push(
      `- **Nightly Provider Drift:** \`${dr.status}\`${dr.simulatedWarning ? ` (${dr.simulatedWarning})` : ''}`,
    );
  }
  if (report.failureAttributionSummary.totalAttributedFailures > 0) {
    const fa = report.failureAttributionSummary;
    const breakdown = fa.byLayer.map((b) => `\`${b.layer}\`: ${b.failedRuns}`).join(', ');
    lines.push(
      `- **Failure Attribution:** ${breakdown} — **Next fix:** ${fa.topRemediation ?? 'n/a'}`,
    );
  }

  lines.push(
    '',
    ...report.gate.reasons.map((r) => `> ${r}`),
    '',
    '| Case | Priority | Pass/Total | Wilson 95% CI | Triage | Cost | Notes |',
    '|---|---|---|---|---|---|---|',
  );

  for (const c of report.cases) {
    const notes =
      c.failureReasons.length > 0
        ? sanitizeMdCell(c.failureReasons.join('; '))
        : c.budgetTrips.length > 0
          ? sanitizeMdCell(`Budget trip: ${c.budgetTrips.join(', ')}`)
          : c.stoppedEarly
            ? '3-run early stop'
            : 'OK';
    const caseCell = c.isSimulated
      ? `\`${sanitizeMdCell(c.id)}\` \`[SIMULATED]\``
      : `\`${sanitizeMdCell(c.id)}\``;
    lines.push(
      `| ${caseCell} | ${c.priority} | ${c.passes}/${c.total} (${formatPct(c.passRate)}) | [${formatPct(c.wilson.low)}, ${formatPct(c.wilson.high)}] | ${formatTriageDisplay(c.triageLabel)} | $${c.costUsd.toFixed(4)} | ${notes} |`,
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
