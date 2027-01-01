// report.ts: multi-format evaluation suite reporting (JSON, JUnit XML, HTML dashboard, Markdown summary).
// Integrates stats.ts (wilson), compare.ts (releaseGate, triage, comparePaired), guardrails.ts (BudgetReport), and schemas.ts (Trace).

import { z } from 'zod';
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
import type { StratifiedMutationReport } from './external-mutations.js';
import type { BudgetReport, LimitName, RunBudget } from './guardrails.js';
import type {
  BaselineComponentHashes,
  ProviderDriftReport,
  ResultsHistoryFile,
} from './history-and-budgeting.js';
import { isPlaceholderPricingModel } from './llm-replay.js';
import type { CuratedTestCase } from './schemas.js';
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
  /** Optional redacted sample trace used to render interactive waterfall & call-graph panels. */
  sampleTrace?: Trace;
  /** Optional 0-based `event.seq` identifying the causal pivot where failure originated. */
  pivotEventSeq?: number;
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
  /** Optional redacted representative trace attached for HTML waterfall/graph inspection. */
  sampleTrace?: Trace;
  /** Optional 0-based `event.seq` marking the causal pivot event. */
  pivotEventSeq?: number;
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
  /** When true, simulated or mixed evidence causes `gate.verdict` to become `'BLOCK'`. */
  requireRealEvidence?: boolean;
}

/**
 * Optional custom runner hook for golden cases (e.g. custom live endpoints in `--mode=nightly`).
 */
export type GoldenCaseRunner = (
  testCase: CuratedTestCase,
  runIndex: number,
  budget: RunBudget,
) => Promise<{
  trace: Trace;
  claimsSuccess: boolean;
  simulated?: boolean;
  replayed?: boolean;
  liveCostUsd?: number;
  savedCostUsd?: number;
}>;

export interface EvalReportSuiteContext {
  mode: 'pr' | 'nightly';
  cwd: string;
  absOutDir: string;
  target: number;
  budgetCapUsd?: number;
  record: boolean;
  changedOnly: boolean;
  includeQuarantined: boolean;
  requireRealEvidence: boolean;
  history: ResultsHistoryFile;
  goldenCaseRunner?: GoldenCaseRunner;
  skipBuiltInMutations?: boolean;
}

export interface EvalReportSuiteResult {
  suiteName?: string;
  cases: EvalCaseInput[];
  budgetCapUsd?: number;
  modelsUsed?: string[];
  calibrationSummary?: SuiteCalibrationSummary;
  mutationSummary?: StratifiedMutationReport;
  selectionSummary?: SuiteSelectionSummary;
  baselineHashes?: BaselineComponentHashes;
  qaHtmlPath?: string;
}

/**
 * User-supplied evaluation config loaded via `--config=<path>` (by `agent-eval report` or `scripts/run-report.ts`)
 * so teams can plug in their own agent and test suite without editing repository scripts.
 */
export interface EvalReportConfig {
  suiteName?: string;
  mode?: 'pr' | 'nightly';
  outDir?: string;
  target?: number;
  budgetCapUsd?: number;
  enforceGate?: boolean;
  /** When true, simulated or mixed runs fail the release gate. */
  requireRealEvidence?: boolean;
  /** Custom cases to evaluate directly without wiring into the built-in refund demo. */
  cases?: EvalCaseInput[];
  /** Optional custom runner for `golden_cases.csv` rows. */
  goldenCaseRunner?: GoldenCaseRunner;
  /** Include the built-in refund demo cases (default: true when `cases` is omitted, false when provided). */
  includeBuiltInCases?: boolean;
  /** Skip the built-in refund mutation suite (default: true when `cases` or `goldenCaseRunner` is provided). */
  skipBuiltInMutations?: boolean;
  /** Optional custom suite execution hook for full control over case execution, history-aware budgeting, mutations, and calibration. */
  runSuite?: (
    context: EvalReportSuiteContext,
  ) => Promise<EvalReportSuiteResult> | EvalReportSuiteResult;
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

    const sampleTrace =
      c.sampleTrace ??
      samples.find((s) => !s.passed && s.trace)?.trace ??
      samples.find((s) => s.trace)?.trace;
    const pivotEventSeq = c.pivotEventSeq;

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
      ...(sampleTrace ? { sampleTrace } : {}),
      ...(pivotEventSeq !== undefined ? { pivotEventSeq } : {}),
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
  if (input.requireRealEvidence === true && evidenceMode !== 'real') {
    gateFailureReasons.push(
      `Simulated evidence rejected by requireRealEvidence: ${totalSimulatedRuns}/${totalRuns} run(s) are simulated (evidenceMode=${evidenceMode}).`,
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

const intervalZod = z.object({
  p: z.number(),
  low: z.number(),
  high: z.number(),
});

const ciZod = z.object({
  low: z.number(),
  high: z.number(),
});

const tokenUsageZod = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

const latencyStatsZod = z.object({
  mean: z.number().nonnegative(),
  p50: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  total: z.number().nonnegative(),
});

const failureLayerZod = z.enum([
  'retrieval_context',
  'tool_contract',
  'trajectory_loop',
  'model_truncation',
  'guardrail_budget',
  'rubric_or_prompt',
]);

const failureAttributionZod = z.object({
  layer: failureLayerZod,
  confidence: z.enum(['high', 'medium', 'low']),
  evidence: z.string(),
  remediation: z.string(),
});

const evalCaseReportZod = z.object({
  id: z.string(),
  title: z.string(),
  priority: z.enum(['blocker', 'standard', 'exploratory']),
  category: z.string(),
  split: z.enum(['dev', 'heldout']),
  tags: z.array(z.string()),
  outcomes: z.array(z.boolean()),
  passes: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  passRate: z.number().min(0).max(1),
  wilson: intervalZod,
  passPowerK: z.object({
    k: z.number().int().positive(),
    plugin: z.number().min(0).max(1),
    unbiased: z.number().min(0).max(1).nullable(),
    passAtK: z.number().min(0).max(1),
  }),
  triage: z.enum(['pass', 'flaky', 'fail']),
  triageLabel: z.enum(['consistent_pass', 'flaky', 'consistent_fail']),
  stoppedEarly: z.boolean(),
  simulatedRuns: z.number().int().nonnegative(),
  realRuns: z.number().int().nonnegative(),
  isSimulated: z.boolean(),
  deterministicReplay: z.boolean(),
  judgeCalls: z.number().int().nonnegative(),
  simulatedJudgeCalls: z.number().int().nonnegative(),
  tokens: tokenUsageZod,
  costUsd: z.number().nonnegative(),
  costPerRunUsd: z.number().nonnegative(),
  cacheSavedUsd: z.number().nonnegative(),
  latencyMs: latencyStatsZod,
  budgetTrips: z.array(z.string()),
  failureReasons: z.array(z.string()),
  failureAttributions: z.array(failureAttributionZod),
  primaryFailureLayer: failureLayerZod.optional(),
  sampleTrace: z.unknown().optional(),
  pivotEventSeq: z.number().int().nonnegative().optional(),
});

const evalSuiteReportZodSchema = z.object({
  schemaVersion: z.literal(1),
  suiteName: z.string(),
  mode: z.enum(['pr', 'nightly', 'custom']),
  generatedAt: z.string(),
  evidenceMode: z.enum(['real', 'mixed', 'simulated']),
  placeholderPricingNotice: z.string().optional(),
  totals: z.object({
    cases: z.number().int().nonnegative(),
    runs: z.number().int().nonnegative(),
    passes: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    simulatedRuns: z.number().int().nonnegative(),
    realRuns: z.number().int().nonnegative(),
    judgeCalls: z.number().int().nonnegative(),
    cheapJudgeCalls: z.number().int().nonnegative(),
    strongJudgeCalls: z.number().int().nonnegative(),
    simulatedJudgeCalls: z.number().int().nonnegative(),
    skippedJudgeCalls: z.number().int().nonnegative(),
    judgeCallsPerRun: z.number().nonnegative(),
    placeholderPricingUsed: z.boolean(),
    placeholderPricingModels: z.array(z.string()),
    overallPassRate: z.number().min(0).max(1),
    rawRunPassRate: z.number().min(0).max(1),
    pooledWilson: intervalZod,
    passPowerK: z.object({
      k: z.number().int().positive(),
      pluginMean: z.number().min(0).max(1),
      unbiasedMean: z.number().min(0).max(1).nullable(),
      passAtKMean: z.number().min(0).max(1),
    }),
    triageCounts: z.object({
      consistentPass: z.number().int().nonnegative(),
      flaky: z.number().int().nonnegative(),
      consistentFail: z.number().int().nonnegative(),
    }),
    tokens: tokenUsageZod,
    costUsd: z.number().nonnegative(),
    costPerRunUsd: z.number().nonnegative(),
    cacheSavedUsd: z.number().nonnegative(),
    budgetCapUsd: z.number().nonnegative().optional(),
    budgetTrips: z.array(z.object({ caseId: z.string(), limit: z.string() })),
    latencyMs: latencyStatsZod,
  }),
  gate: z.object({
    verdict: z.enum(['SHIP', 'BLOCK']),
    passed: z.boolean(),
    target: z.number().min(0).max(1),
    suiteRate: z.number().min(0).max(1),
    suiteCi: ciZod,
    pooledWilson: intervalZod,
    blockerCases: z.number().int().nonnegative(),
    blockerFailures: z.array(z.string()),
    reasons: z.array(z.string()),
  }),
  cases: z.array(evalCaseReportZod),
  baselineComparison: z.record(z.string(), z.unknown()).optional(),
  splitSummary: z.record(z.string(), z.unknown()).optional(),
  judgeSummary: z.record(z.string(), z.unknown()).optional(),
  calibrationSummary: z.record(z.string(), z.unknown()).optional(),
  mutationSummary: z.record(z.string(), z.unknown()).optional(),
  selectionSummary: z.record(z.string(), z.unknown()).optional(),
  driftSummary: z.record(z.string(), z.unknown()).optional(),
  failureAttributionSummary: z.object({
    totalFailedRuns: z.number().int().nonnegative(),
    byLayer: z.record(z.string(), z.number().int().nonnegative()),
    dominantLayer: failureLayerZod.nullable(),
    topRemediation: z.string().nullable(),
  }),
});

/** Exports the machine-readable JSON Schema (Draft 2020-12) for `EvalSuiteReport` (`schemaVersion: 1`). */
export function exportEvalReportJsonSchema(): Record<string, unknown> {
  return {
    $id: 'https://production-agent-testing-kit.dev/schemas/eval-report.v1.schema.json',
    title: 'EvalSuiteReport',
    ...(z.toJSONSchema(evalSuiteReportZodSchema) as Record<string, unknown>),
  };
}

export * from './report-renderers.js';
