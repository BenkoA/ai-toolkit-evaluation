// history-and-budgeting.ts: Rolling results history store, flakiness classification,
// change-impact case selection, adaptive Wilson-CI run budgeting, and upstream provider drift detection.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomicSync } from './internal-io.js';
import { canonicalize } from './guardrails.js';
import type { Priority } from './schemas.js';
import { wilson, type Interval } from './stats.js';

/* ------------------------------------------------------------------ */
/* 1. Results History Store                                           */
/* ------------------------------------------------------------------ */

export interface CaseRunHistoryEntry {
  runAt: string;
  mode: 'pr' | 'nightly';
  passes: number;
  runs: number;
  simulated: boolean;
  modelHash: string;
  promptHash: string;
  toolsetHash: string;
  caseInputHash?: string;
  meanLatencyMs?: number;
}

export interface CaseHistoryRecord {
  caseId: string;
  tags: string[];
  history: CaseRunHistoryEntry[];
}

export interface BaselineComponentHashes {
  modelHash: string;
  promptHash: string;
  toolsetHash: string;
  promptSectionHashes?: Record<string, string>;
  toolHashes?: Record<string, string>;
}

export interface GateKillRateHistoryEntry {
  runAt: string;
  killRate: number;
  killedMutants: number;
  totalMutants: number;
}

export interface ResultsHistoryFile {
  schemaVersion: 1;
  updatedAt: string;
  baselineHashes?: BaselineComponentHashes;
  cases: Record<string, CaseHistoryRecord>;
  /** Historical mutant kill rates grouped by gate/category ID. */
  gateKillRates?: Record<string, GateKillRateHistoryEntry[]>;
}

export interface SuiteHistoryObservation {
  runAt?: string;
  mode: 'pr' | 'nightly';
  simulated: boolean;
  hashes: BaselineComponentHashes;
  /** When true (defaults to true on 'nightly' runs or when no baselineHashes exist yet), updates `baselineHashes`. */
  updateBaselineHashes?: boolean;
  /** Rolling history retention cap per case (default: 50). */
  maxEntriesPerCase?: number;
  /** Optional per-gate mutant kill rates from this run's mutation suite. */
  gateKillRates?: Record<string, { killedMutants: number; totalMutants: number; killRate: number }>;
  cases: Array<{
    caseId: string;
    tags?: string[];
    passes: number;
    runs: number;
    caseInputHash?: string;
    meanLatencyMs?: number;
  }>;
}

/** Deterministic SHA-256 hex digest over any string or JSON-serializable component. */
export function computeComponentHash(value: unknown): string {
  const payload = typeof value === 'string' ? value : canonicalize(value);
  return createHash('sha256').update(payload).digest('hex');
}

export function createEmptyResultsHistory(nowIso = new Date().toISOString()): ResultsHistoryFile {
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    cases: {},
  };
}

export function loadResultsHistory(filePath: string): ResultsHistoryFile {
  if (!existsSync(filePath)) {
    return createEmptyResultsHistory();
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ResultsHistoryFile;
  if (parsed.schemaVersion !== 1 || typeof parsed.cases !== 'object' || parsed.cases === null) {
    throw new Error(`Invalid ResultsHistoryFile at '${filePath}' (expected schemaVersion: 1).`);
  }
  return parsed;
}

export function saveResultsHistory(filePath: string, data: ResultsHistoryFile): void {
  const sortedCases: Record<string, CaseHistoryRecord> = {};
  for (const id of Object.keys(data.cases).sort()) {
    const rec = data.cases[id];
    if (rec) sortedCases[id] = rec;
  }
  const normalized: ResultsHistoryFile = {
    schemaVersion: 1,
    updatedAt: data.updatedAt,
    ...(data.baselineHashes ? { baselineHashes: data.baselineHashes } : {}),
    cases: sortedCases,
    ...(data.gateKillRates ? { gateKillRates: data.gateKillRates } : {}),
  };
  writeFileAtomicSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
}

export function appendSuiteToHistory(
  history: ResultsHistoryFile,
  observation: SuiteHistoryObservation,
): ResultsHistoryFile {
  const runAt = observation.runAt ?? new Date().toISOString();
  const maxEntries = observation.maxEntriesPerCase ?? 50;
  const nextCases: Record<string, CaseHistoryRecord> = {};

  for (const [id, rec] of Object.entries(history.cases)) {
    nextCases[id] = {
      caseId: rec.caseId,
      tags: [...rec.tags],
      history: [...rec.history],
    };
  }

  for (const c of observation.cases) {
    const existing = nextCases[c.caseId];
    const entry: CaseRunHistoryEntry = {
      runAt,
      mode: observation.mode,
      passes: c.passes,
      runs: c.runs,
      simulated: observation.simulated,
      modelHash: observation.hashes.modelHash,
      promptHash: observation.hashes.promptHash,
      toolsetHash: observation.hashes.toolsetHash,
      ...(c.caseInputHash !== undefined ? { caseInputHash: c.caseInputHash } : {}),
      ...(c.meanLatencyMs !== undefined ? { meanLatencyMs: c.meanLatencyMs } : {}),
    };

    const mergedTags = c.tags ? [...new Set(c.tags)] : existing ? existing.tags : [];
    const mergedHistory = existing ? [...existing.history, entry] : [entry];
    const trimmedHistory =
      mergedHistory.length > maxEntries
        ? mergedHistory.slice(mergedHistory.length - maxEntries)
        : mergedHistory;

    nextCases[c.caseId] = {
      caseId: c.caseId,
      tags: mergedTags,
      history: trimmedHistory,
    };
  }

  const shouldUpdateBaseline =
    observation.updateBaselineHashes ??
    (observation.mode === 'nightly' || history.baselineHashes === undefined);

  let nextGateKillRates: Record<string, GateKillRateHistoryEntry[]> | undefined =
    history.gateKillRates
      ? Object.fromEntries(
          Object.entries(history.gateKillRates).map(([k, list]) => [k, [...list]]),
        )
      : undefined;
  if (observation.gateKillRates && Object.keys(observation.gateKillRates).length > 0) {
    nextGateKillRates = nextGateKillRates ?? {};
    for (const [gateId, entry] of Object.entries(observation.gateKillRates)) {
      const merged = [
        ...(nextGateKillRates[gateId] ?? []),
        {
          runAt,
          killRate: entry.killRate,
          killedMutants: entry.killedMutants,
          totalMutants: entry.totalMutants,
        },
      ];
      nextGateKillRates[gateId] =
        merged.length > maxEntries ? merged.slice(merged.length - maxEntries) : merged;
    }
  }

  return {
    schemaVersion: 1,
    updatedAt: runAt,
    baselineHashes: shouldUpdateBaseline
      ? structuredClone(observation.hashes)
      : history.baselineHashes
        ? structuredClone(history.baselineHashes)
        : undefined,
    cases: nextCases,
    ...(nextGateKillRates ? { gateKillRates: nextGateKillRates } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* 2. Flakiness Analysis                                              */
/* ------------------------------------------------------------------ */

export type CaseStability = 'stable_pass' | 'stable_fail' | 'flaky' | 'new';

export interface CaseFlakinessAnalysis {
  caseId: string;
  windowEntries: number;
  totalPasses: number;
  totalRuns: number;
  passRate: number;
  mixedOutcomeRuns: number;
  outcomeFlips: number;
  flakinessScore: number;
  stability: CaseStability;
}

export interface FlakinessOptions {
  /** Number of most recent history entries to analyze (default: 10). */
  window?: number;
  /** Whether simulated replay entries count toward flakiness history (default: true). */
  includeSimulated?: boolean;
}

export function analyzeCaseFlakiness(
  record: CaseHistoryRecord | undefined,
  opts: FlakinessOptions = {},
): CaseFlakinessAnalysis {
  const windowSize = opts.window ?? 10;
  const includeSimulated = opts.includeSimulated !== false;

  if (!record || record.history.length === 0) {
    return {
      caseId: record?.caseId ?? 'unknown',
      windowEntries: 0,
      totalPasses: 0,
      totalRuns: 0,
      passRate: 0,
      mixedOutcomeRuns: 0,
      outcomeFlips: 0,
      flakinessScore: 0,
      stability: 'new',
    };
  }

  const eligible = record.history.filter(
    (e) => e.runs > 0 && (includeSimulated || !e.simulated),
  );
  const recent = eligible.slice(-windowSize);

  if (recent.length === 0) {
    return {
      caseId: record.caseId,
      windowEntries: 0,
      totalPasses: 0,
      totalRuns: 0,
      passRate: 0,
      mixedOutcomeRuns: 0,
      outcomeFlips: 0,
      flakinessScore: 0,
      stability: 'new',
    };
  }

  let totalPasses = 0;
  let totalRuns = 0;
  let mixedOutcomeRuns = 0;
  let outcomeFlips = 0;

  for (let i = 0; i < recent.length; i++) {
    const e = recent[i]!;
    totalPasses += e.passes;
    totalRuns += e.runs;
    if (e.passes > 0 && e.passes < e.runs) {
      mixedOutcomeRuns += 1;
    }
    if (i > 0) {
      const prev = recent[i - 1]!;
      const prevMajorityPass = prev.passes / prev.runs >= 0.5;
      const currMajorityPass = e.passes / e.runs >= 0.5;
      if (prevMajorityPass !== currMajorityPass) {
        outcomeFlips += 1;
      }
    }
  }

  const passRate = totalRuns > 0 ? totalPasses / totalRuns : 0;
  const varianceSignal = 4 * passRate * (1 - passRate); // 0 at p=0 or p=1, 1 at p=0.5
  const flipRate = recent.length > 1 ? outcomeFlips / (recent.length - 1) : 0;
  const mixedRate = mixedOutcomeRuns / recent.length;

  const isFlaky =
    mixedOutcomeRuns > 0 || outcomeFlips > 0 || (totalPasses > 0 && totalPasses < totalRuns);

  const flakinessScore = isFlaky
    ? Number(
        Math.min(
          1,
          Math.max(0.05, 0.45 * varianceSignal + 0.35 * flipRate + 0.2 * mixedRate),
        ).toFixed(4),
      )
    : 0;

  const stability: CaseStability = isFlaky
    ? 'flaky'
    : totalPasses === totalRuns
      ? 'stable_pass'
      : 'stable_fail';

  return {
    caseId: record.caseId,
    windowEntries: recent.length,
    totalPasses,
    totalRuns,
    passRate: Number(passRate.toFixed(4)),
    mixedOutcomeRuns,
    outcomeFlips,
    flakinessScore,
    stability,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Change-Impact Case Selector                                     */
/* ------------------------------------------------------------------ */

export interface SelectableCaseDescriptor {
  id: string;
  tags?: string[];
  priority?: Priority;
  isBlocker?: boolean;
  caseDefinitionHash?: string;
}

export interface ChangeSelectionOptions {
  history?: ResultsHistoryFile;
  previousCaseHashes?: Record<string, string>;
  /** Re-run known flaky blocker cases even when their tagged components did not change (default: true). */
  alwaysIncludeFlakyBlockers?: boolean;
  flakinessWindow?: number;
}

export interface ChangeSelectionResult {
  selectedCaseIds: string[];
  skippedCaseIds: string[];
  reasonsByCase: Record<string, string[]>;
  changedComponents: string[];
}

export function selectCasesForChange(
  cases: SelectableCaseDescriptor[],
  currentHashes: BaselineComponentHashes,
  previousBaselineHashes?: BaselineComponentHashes,
  opts: ChangeSelectionOptions = {},
): ChangeSelectionResult {
  if (!previousBaselineHashes) {
    const reasonsByCase: Record<string, string[]> = {};
    for (const c of cases) {
      reasonsByCase[c.id] = ['no_baseline'];
    }
    return {
      selectedCaseIds: cases.map((c) => c.id),
      skippedCaseIds: [],
      reasonsByCase,
      changedComponents: ['no_baseline'],
    };
  }

  const changedComponents: string[] = [];
  const modelChanged = currentHashes.modelHash !== previousBaselineHashes.modelHash;
  if (modelChanged) changedComponents.push('model');

  // Prompt section granularity vs global promptHash fallback
  const changedPromptSections = new Set<string>();
  const currSections = currentHashes.promptSectionHashes;
  const prevSections = previousBaselineHashes.promptSectionHashes;
  let globalPromptChanged = false;

  if (currSections && prevSections) {
    const allSections = new Set([...Object.keys(currSections), ...Object.keys(prevSections)]);
    for (const sec of [...allSections].sort()) {
      if (currSections[sec] !== prevSections[sec]) {
        changedPromptSections.add(sec);
        changedComponents.push(`prompt:${sec}`);
      }
    }
    if (
      currentHashes.promptHash !== previousBaselineHashes.promptHash &&
      changedPromptSections.size === 0
    ) {
      globalPromptChanged = true;
      changedComponents.push('prompt');
    }
  } else if (currentHashes.promptHash !== previousBaselineHashes.promptHash) {
    globalPromptChanged = true;
    changedComponents.push('prompt');
  }

  // Per-tool hash granularity vs global toolsetHash fallback
  const changedTools = new Set<string>();
  const currTools = currentHashes.toolHashes;
  const prevTools = previousBaselineHashes.toolHashes;
  let globalToolsetChanged = false;

  if (currTools && prevTools) {
    const allTools = new Set([...Object.keys(currTools), ...Object.keys(prevTools)]);
    for (const toolName of [...allTools].sort()) {
      if (currTools[toolName] !== prevTools[toolName]) {
        changedTools.add(toolName);
        changedComponents.push(`tool:${toolName}`);
      }
    }
    if (
      currentHashes.toolsetHash !== previousBaselineHashes.toolsetHash &&
      changedTools.size === 0
    ) {
      globalToolsetChanged = true;
      changedComponents.push('toolset');
    }
  } else if (currentHashes.toolsetHash !== previousBaselineHashes.toolsetHash) {
    globalToolsetChanged = true;
    changedComponents.push('toolset');
  }

  const selectedCaseIds: string[] = [];
  const skippedCaseIds: string[] = [];
  const reasonsByCase: Record<string, string[]> = {};
  const includeFlakyBlockers = opts.alwaysIncludeFlakyBlockers !== false;

  for (const c of cases) {
    const histRecord = opts.history?.cases[c.id];
    const tags = c.tags ?? histRecord?.tags ?? [];
    const reasons: string[] = [];

    if (modelChanged) {
      const isStaticOnly = tags.includes('no_agent') || tags.includes('static_fixture');
      if (tags.some((t) => t.startsWith('model:')) || !isStaticOnly) {
        reasons.push('model_changed');
      }
    }

    for (const sec of changedPromptSections) {
      if (tags.includes(`prompt:${sec}`) || tags.includes('prompt:*')) {
        reasons.push(`prompt:${sec}`);
      }
    }
    if (globalPromptChanged && (tags.some((t) => t.startsWith('prompt:')) || !tags.includes('no_prompt'))) {
      reasons.push('prompt_changed');
    }

    for (const toolName of changedTools) {
      if (tags.includes(`tool:${toolName}`) || tags.includes('tool:*')) {
        reasons.push(`tool:${toolName}`);
      }
    }
    if (globalToolsetChanged && (tags.some((t) => t.startsWith('tool:')) || tags.length === 0)) {
      reasons.push('toolset_changed');
    }

    // Per-case definition change or 'new' case in history
    const explicitPrevCaseHash = opts.previousCaseHashes?.[c.id];
    const lastEntry = histRecord?.history[histRecord.history.length - 1];
    const recordedPrevCaseHash = explicitPrevCaseHash ?? lastEntry?.caseInputHash;

    if (
      c.caseDefinitionHash !== undefined &&
      recordedPrevCaseHash !== undefined &&
      c.caseDefinitionHash !== recordedPrevCaseHash
    ) {
      reasons.push('case_definition_changed');
    }

    if (opts.history) {
      const flakiness = analyzeCaseFlakiness(histRecord, { window: opts.flakinessWindow });
      if (flakiness.stability === 'new') {
        reasons.push('new_case');
      } else if (
        includeFlakyBlockers &&
        (c.isBlocker === true || c.priority === 'blocker') &&
        flakiness.stability === 'flaky'
      ) {
        reasons.push('flaky_blocker');
      }
    }

    reasonsByCase[c.id] = reasons;
    if (reasons.length > 0) {
      selectedCaseIds.push(c.id);
    } else {
      skippedCaseIds.push(c.id);
    }
  }

  return {
    selectedCaseIds,
    skippedCaseIds,
    reasonsByCase,
    changedComponents,
  };
}

/* ------------------------------------------------------------------ */
/* 4. Adaptive Run Allocator & Statistical Early Stopping             */
/* ------------------------------------------------------------------ */

export interface CaseRunBudgetOptions {
  mode: 'pr' | 'nightly';
  isBlocker?: boolean;
  /**
   * CRITICAL HONESTY FLAG: Set `true` when replaying a cached recording or deterministic stub.
   * Re-running a deterministic replay 3–8 times produces identical clones and fake narrow Wilson CIs.
   */
  isDeterministicReplay?: boolean;
  maxBudgetRuns?: number;
}

export interface CaseRunBudgetPlan {
  caseId: string;
  stability: CaseStability;
  mode: 'pr' | 'nightly';
  isBlocker: boolean;
  isDeterministicReplay: boolean;
  minRuns: number;
  maxRuns: number;
  reason:
    | 'deterministic_replay'
    | 'stable_pass_fast_path'
    | 'new_case_probe'
    | 'stable_fail_verify'
    | 'flaky_focus_budget';
}

export function planCaseRunBudget(
  flakiness: Pick<CaseFlakinessAnalysis, 'stability'> & { caseId?: string } | CaseStability,
  opts: CaseRunBudgetOptions,
): CaseRunBudgetPlan {
  const stability: CaseStability =
    typeof flakiness === 'string' ? flakiness : flakiness.stability;
  const caseId =
    typeof flakiness === 'string' ? 'case' : (flakiness.caseId ?? 'case');
  const isBlocker = opts.isBlocker ?? false;
  const isDeterministicReplay = opts.isDeterministicReplay ?? false;

  if (isDeterministicReplay) {
    return {
      caseId,
      stability,
      mode: opts.mode,
      isBlocker,
      isDeterministicReplay: true,
      minRuns: 1,
      maxRuns: 1,
      reason: 'deterministic_replay',
    };
  }

  if (stability === 'stable_pass') {
    const defaultMax = opts.mode === 'nightly' ? 2 : 1;
    const maxRuns =
      opts.maxBudgetRuns !== undefined
        ? Math.max(1, Math.min(defaultMax, opts.maxBudgetRuns))
        : defaultMax;
    return {
      caseId,
      stability,
      mode: opts.mode,
      isBlocker,
      isDeterministicReplay: false,
      minRuns: 1,
      maxRuns,
      reason: 'stable_pass_fast_path',
    };
  }

  if (stability === 'new' || stability === 'stable_fail') {
    const defaultMin = opts.mode === 'nightly' ? 3 : 2;
    const defaultMax = opts.mode === 'nightly' ? 5 : 3;
    const maxRuns =
      opts.maxBudgetRuns !== undefined
        ? Math.max(1, Math.min(defaultMax, opts.maxBudgetRuns))
        : defaultMax;
    const minRuns = Math.min(defaultMin, maxRuns);
    return {
      caseId,
      stability,
      mode: opts.mode,
      isBlocker,
      isDeterministicReplay: false,
      minRuns,
      maxRuns,
      reason: stability === 'new' ? 'new_case_probe' : 'stable_fail_verify',
    };
  }

  // 'flaky' -> focus the evaluation run budget here!
  const flakyMax = Math.max(
    1,
    opts.maxBudgetRuns ?? (opts.mode === 'nightly' ? 12 : 8),
  );
  const flakyMin = Math.min(3, flakyMax);
  return {
    caseId,
    stability: 'flaky',
    mode: opts.mode,
    isBlocker,
    isDeterministicReplay: false,
    minRuns: flakyMin,
    maxRuns: flakyMax,
    reason: 'flaky_focus_budget',
  };
}

export interface AdaptiveSingleRunOutcome {
  passed: boolean;
}

export type AdaptiveStopReason =
  | 'deterministic_single_run'
  | 'blocker_failed_early'
  | 'wilson_settled_pass'
  | 'wilson_settled_fail'
  | 'max_budget_reached';

export interface AdaptiveCaseRunResult<TRun extends AdaptiveSingleRunOutcome> {
  runs: TRun[];
  passes: number;
  total: number;
  passRate: number;
  wilsonCi: Interval;
  stoppedEarly: boolean;
  stopReason: AdaptiveStopReason;
  plannedMaxRuns: number;
}

/**
 * Executes a case adaptively up to `plan.maxRuns`, stopping early once either:
 * - A blocker fails on any trial (`plan.isBlocker && !run.passed`) -> immediate settled FAIL, or
 * - At `n >= plan.minRuns`, the 95% Wilson interval settles strictly above or strictly below `targetPassRate`.
 */
export async function runAdaptiveCase<TRun extends AdaptiveSingleRunOutcome>(
  plan: CaseRunBudgetPlan,
  targetPassRate: number,
  executeSingleRun: (runIndex: number) => Promise<TRun> | TRun,
): Promise<AdaptiveCaseRunResult<TRun>> {
  if (!(targetPassRate > 0 && targetPassRate <= 1)) {
    throw new RangeError(`targetPassRate must be in (0, 1], got ${targetPassRate}`);
  }
  if (plan.maxRuns < 1) {
    throw new RangeError(`plan.maxRuns must be >= 1, got ${plan.maxRuns}`);
  }

  const runs: TRun[] = [];
  let passes = 0;
  let stoppedEarly = false;
  let stopReason: AdaptiveStopReason = plan.isDeterministicReplay
    ? 'deterministic_single_run'
    : 'max_budget_reached';

  for (let i = 0; i < plan.maxRuns; i++) {
    const outcome = await executeSingleRun(i);
    runs.push(outcome);
    if (outcome.passed) passes += 1;

    const n = runs.length;

    if (plan.isBlocker && !outcome.passed) {
      stopReason = 'blocker_failed_early';
      stoppedEarly = n < plan.maxRuns;
      break;
    }

    if (n >= plan.minRuns && n < plan.maxRuns) {
      const ci = wilson(passes, n);
      if (ci.low >= targetPassRate) {
        stoppedEarly = true;
        stopReason = 'wilson_settled_pass';
        break;
      }
      if (ci.high < targetPassRate) {
        stoppedEarly = true;
        stopReason = 'wilson_settled_fail';
        break;
      }
    }
  }

  const total = runs.length;
  const wilsonCi = wilson(passes, total);
  return {
    runs,
    passes,
    total,
    passRate: Number((passes / total).toFixed(4)),
    wilsonCi,
    stoppedEarly,
    stopReason,
    plannedMaxRuns: plan.maxRuns,
  };
}

/* ------------------------------------------------------------------ */
/* 5. Upstream Provider Drift Detection                               */
/* ------------------------------------------------------------------ */

export interface DriftedCaseDetail {
  caseId: string;
  baselinePasses: number;
  baselineRuns: number;
  baselineRate: number;
  currentPasses: number;
  currentRuns: number;
  currentRate: number;
  delta: number;
  zScore: number;
  reason: string;
}

export interface ProviderDriftReport {
  status: 'no_baseline' | 'agent_changed_not_drift' | 'stable' | 'drift_detected';
  simulatedComparison?: boolean;
  simulatedWarning?: string;
  baselinePassRate?: number;
  currentPassRate?: number;
  passRateDelta?: number;
  suiteZScore?: number;
  driftedCases: DriftedCaseDetail[];
}

export interface DetectProviderDriftOptions {
  /** Minimum baseline passes for a 100%-stable case to flag sudden failures immediately (default: 5). */
  minStableBaselineRuns?: number;
  /** Two-proportion z-score threshold for significant degradation (default: 1.96). */
  zThreshold?: number;
  /** Modes eligible as baseline entries (default: `['nightly']`). */
  baselineModes?: Array<'pr' | 'nightly'>;
}

function twoProportionDegradationZ(
  basePasses: number,
  baseRuns: number,
  currPasses: number,
  currRuns: number,
): number {
  if (baseRuns <= 0 || currRuns <= 0) return 0;
  const pBase = basePasses / baseRuns;
  const pCurr = currPasses / currRuns;
  const pooled = (basePasses + currPasses) / (baseRuns + currRuns);
  if (pooled <= 0 || pooled >= 1) return 0;
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / baseRuns + 1 / currRuns));
  return se > 0 ? (pBase - pCurr) / se : 0;
}

/**
 * Isolates upstream model-provider drift by comparing current nightly outcomes ONLY against
 * historical baseline entries recorded under the **exact same `modelHash`, `promptHash`, and `toolsetHash`**.
 */
export function detectProviderDrift(
  history: ResultsHistoryFile,
  currentObservation: SuiteHistoryObservation,
  opts: DetectProviderDriftOptions = {},
): ProviderDriftReport {
  const minStableBaselineRuns = opts.minStableBaselineRuns ?? 5;
  const zThreshold = opts.zThreshold ?? 1.96;
  const allowedModes = new Set(opts.baselineModes ?? ['nightly']);

  const simulatedComparison = currentObservation.simulated;
  const simulatedWarning = simulatedComparison
    ? 'Current observation is marked simulated; provider drift requires live non-simulated runs to measure real upstream model changes.'
    : undefined;

  let anyEligibleHistoryAtAll = false;
  let anyMatchingHashHistory = false;

  const baselineByCase = new Map<string, { passes: number; runs: number }>();

  for (const rec of Object.values(history.cases)) {
    for (const entry of rec.history) {
      if (entry.runs <= 0) continue;
      if (!allowedModes.has(entry.mode)) continue;
      // Never pollute live drift detection with simulated replay entries.
      if (!simulatedComparison && entry.simulated) continue;

      anyEligibleHistoryAtAll = true;

      const sameAgent =
        entry.modelHash === currentObservation.hashes.modelHash &&
        entry.promptHash === currentObservation.hashes.promptHash &&
        entry.toolsetHash === currentObservation.hashes.toolsetHash;

      if (!sameAgent) continue;

      anyMatchingHashHistory = true;
      const agg = baselineByCase.get(rec.caseId) ?? { passes: 0, runs: 0 };
      agg.passes += entry.passes;
      agg.runs += entry.runs;
      baselineByCase.set(rec.caseId, agg);
    }
  }

  if (!anyEligibleHistoryAtAll) {
    return {
      status: 'no_baseline',
      ...(simulatedComparison ? { simulatedComparison, simulatedWarning } : {}),
      driftedCases: [],
    };
  }

  if (!anyMatchingHashHistory) {
    return {
      status: 'agent_changed_not_drift',
      ...(simulatedComparison ? { simulatedComparison, simulatedWarning } : {}),
      driftedCases: [],
    };
  }

  const driftedCases: DriftedCaseDetail[] = [];
  let suiteBasePasses = 0;
  let suiteBaseRuns = 0;
  let suiteCurrPasses = 0;
  let suiteCurrRuns = 0;

  for (const curr of currentObservation.cases) {
    if (curr.runs <= 0) continue;
    const base = baselineByCase.get(curr.caseId);
    if (!base || base.runs <= 0) continue;

    suiteBasePasses += base.passes;
    suiteBaseRuns += base.runs;
    suiteCurrPasses += curr.passes;
    suiteCurrRuns += curr.runs;

    const baselineRate = base.passes / base.runs;
    const currentRate = curr.passes / curr.runs;
    const delta = currentRate - baselineRate;

    if (delta >= 0) continue;

    const zScore = twoProportionDegradationZ(base.passes, base.runs, curr.passes, curr.runs);
    const baseCi = wilson(base.passes, base.runs);
    const currCi = wilson(curr.passes, curr.runs);

    const wilsonSeparated = currCi.high < baseCi.low;
    const zSignificant = zScore >= zThreshold;
    const suddenStableBreak =
      base.passes === base.runs &&
      base.runs >= minStableBaselineRuns &&
      curr.passes < curr.runs;

    if (wilsonSeparated || zSignificant || suddenStableBreak) {
      const reasons: string[] = [];
      if (wilsonSeparated) {
        reasons.push(
          `Wilson 95% CIs separated ([${currCi.low.toFixed(2)}, ${currCi.high.toFixed(2)}] < [${baseCi.low.toFixed(2)}, ${baseCi.high.toFixed(2)}])`,
        );
      }
      if (zSignificant) {
        reasons.push(`two-proportion z=${zScore.toFixed(2)} >= ${zThreshold}`);
      }
      if (suddenStableBreak) {
        reasons.push(
          `previously 100%-stable baseline (${base.passes}/${base.runs}) dropped to ${curr.passes}/${curr.runs}`,
        );
      }

      driftedCases.push({
        caseId: curr.caseId,
        baselinePasses: base.passes,
        baselineRuns: base.runs,
        baselineRate: Number(baselineRate.toFixed(4)),
        currentPasses: curr.passes,
        currentRuns: curr.runs,
        currentRate: Number(currentRate.toFixed(4)),
        delta: Number(delta.toFixed(4)),
        zScore: Number(zScore.toFixed(4)),
        reason: reasons.join('; '),
      });
    }
  }

  if (suiteBaseRuns === 0 || suiteCurrRuns === 0) {
    return {
      status: 'no_baseline',
      ...(simulatedComparison ? { simulatedComparison, simulatedWarning } : {}),
      driftedCases: [],
    };
  }

  const baselinePassRate = Number((suiteBasePasses / suiteBaseRuns).toFixed(4));
  const currentPassRate = Number((suiteCurrPasses / suiteCurrRuns).toFixed(4));
  const passRateDelta = Number((currentPassRate - baselinePassRate).toFixed(4));
  const suiteZScore = Number(
    twoProportionDegradationZ(
      suiteBasePasses,
      suiteBaseRuns,
      suiteCurrPasses,
      suiteCurrRuns,
    ).toFixed(4),
  );
  const suiteBaseCi = wilson(suiteBasePasses, suiteBaseRuns);
  const suiteCurrCi = wilson(suiteCurrPasses, suiteCurrRuns);
  const suiteDrifted =
    passRateDelta < 0 && (suiteZScore >= zThreshold || suiteCurrCi.high < suiteBaseCi.low);

  const status = driftedCases.length > 0 || suiteDrifted ? 'drift_detected' : 'stable';

  return {
    status,
    ...(simulatedComparison ? { simulatedComparison, simulatedWarning } : {}),
    baselinePassRate,
    currentPassRate,
    passRateDelta,
    suiteZScore,
    driftedCases,
  };
}
