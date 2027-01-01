// compare.ts: comparing agent versions and gating releases. No dependencies.
//
// Four rules this module enforces:
//   1. The unit of analysis is the TASK. Runs of one task are not independent
//      evidence, so every interval resamples tasks first, then runs inside tasks.
//   2. Versions are compared on the SAME tasks (paired), which needs far fewer
//      tasks than comparing two independent pools.
//   3. "No detectable difference" is reported as "inconclusive", never as
//      "equivalent". Equivalence needs a non-inferiority margin chosen in advance.
//   4. A gate result belongs to the COMMIT, not to the last attempt. Every
//      attempt is pooled, so re-running until green cannot launder a failure.

import {
  binomHalfCdf,
  cohensKappa, // re-exported for judge-reliability checks
  mcnemarExact,
  mean,
  minDetectableDelta,
  mulberry32,
  pairedSampleSize,
  sd,
  tCritical95,
  wilson,
} from "./stats.js";

export { cohensKappa, minDetectableDelta, pairedSampleSize };

/** taskId -> pass/fail outcome of each run of that task. */
export type TaskRuns = Record<string, boolean[]>;

export interface CI {
  low: number;
  high: number;
}

const rateOf = (runs: boolean[]): number => runs.filter(Boolean).length / runs.length;

function assertTasks(tasks: TaskRuns, label: string): string[] {
  const ids = Object.keys(tasks);
  if (ids.length === 0) throw new Error(`${label}: no tasks`);
  for (const id of ids) {
    if (tasks[id].length === 0) throw new Error(`${label}: task '${id}' has no runs`);
  }
  return ids;
}

function percentileCI(samples: number[], level = 0.95): CI {
  const s = [...samples].sort((x, y) => x - y);
  const alphaHalf = (1 - level) / 2;
  const lowIdx = Math.min(s.length - 1, Math.max(0, Math.floor(alphaHalf * s.length)));
  const highIdx = Math.min(s.length - 1, Math.max(0, Math.ceil((1 - alphaHalf) * s.length) - 1));
  return { low: s[lowIdx], high: s[highIdx] };
}

function resample<T>(xs: T[], rng: () => number): T[] {
  return xs.map(() => xs[Math.floor(rng() * xs.length)]);
}

export interface BootstrapOptions {
  /** Bootstrap iterations. Default 2000. */
  iterations?: number;
  /** Seed, so a reported interval can be reproduced. Default 1. */
  seed?: number;
}

/* ------------------------------------------------------------------ */
/* Suite pass rate with a task-level interval                          */
/* ------------------------------------------------------------------ */

export interface SuiteInterval {
  tasks: number;
  runs: number;
  /** Mean of per-task pass rates (every task counts once, however often it ran). */
  rate: number;
  ci: CI;
}

/**
 * Suite pass rate with a two-level bootstrap interval: resample tasks, then
 * resample runs within each chosen task. Bounded outward by the pooled-runs
 * Wilson interval so boundary-collapsed samples (e.g. 1/1 or N/N all passing)
 * never report a narrower interval than N independent Bernoulli trials.
 */
export function suiteRateInterval(tasks: TaskRuns, opts: BootstrapOptions = {}): SuiteInterval {
  const ids = assertTasks(tasks, "tasks");
  const B = opts.iterations ?? 2000;
  const rng = mulberry32(opts.seed ?? 1);
  const samples: number[] = [];
  for (let b = 0; b < B; b++) {
    const rates = resample(ids, rng).map((id) => rateOf(resample(tasks[id], rng)));
    samples.push(mean(rates));
  }
  const boot = percentileCI(samples);
  const totalRuns = ids.reduce((n, id) => n + tasks[id].length, 0);
  const totalPasses = ids.reduce((n, id) => n + tasks[id].filter(Boolean).length, 0);
  const pooled = wilson(totalPasses, totalRuns);
  return {
    tasks: ids.length,
    runs: totalRuns,
    rate: mean(ids.map((id) => rateOf(tasks[id]))),
    ci: {
      low: Math.min(boot.low, pooled.low),
      high: Math.max(boot.high, pooled.high),
    },
  };
}

/** Ship only if the LOWER end of the task-level interval clears the target. */
export function releaseGate(tasks: TaskRuns, target: number, opts: BootstrapOptions = {}) {
  const s = suiteRateInterval(tasks, opts);
  return { ...s, target, passes: s.ci.low >= target };
}

/* ------------------------------------------------------------------ */
/* Paired comparison of two versions                                   */
/* ------------------------------------------------------------------ */

export type Verdict = "improved" | "regressed" | "non_inferior" | "inconclusive";

export interface Comparison {
  tasks: number;
  runsA: number;
  runsB: number;
  rateA: number;
  rateB: number;
  /** rateB - rateA, in pass-rate points (0.05 = 5 points). */
  delta: number;
  ci: CI;
  verdict: Verdict;
  /** Set when an A/A noise floor was supplied. */
  belowNoiseFloor?: boolean;
  /** Present only when every task has exactly one run per version. */
  mcnemar?: { aOnly: number; bOnly: number; both: number; neither: number; p: number };
  perTask: Array<{ id: string; rateA: number; rateB: number; delta: number }>;
  notes: string[];
}

export interface CompareOptions extends BootstrapOptions {
  /**
   * Non-inferiority margin, chosen BEFORE the run: B may be worse than A by at
   * most this much (0.03 = 3 points). Without it, a result whose interval
   * straddles zero is only "inconclusive".
   */
  margin?: number;
  /** From aaNoiseFloor(). Used to flag deltas that single-run suite scores could not resolve. */
  noiseFloor?: number;
}

export function comparePaired(a: TaskRuns, b: TaskRuns, opts: CompareOptions = {}): Comparison {
  const idsA = assertTasks(a, "version A");
  const idsB = assertTasks(b, "version B");
  const setB = new Set(idsB);
  const missingInB = idsA.filter((id) => !setB.has(id));
  const missingInA = idsB.filter((id) => !(id in a));
  if (missingInA.length || missingInB.length) {
    throw new Error(
      `versions must be run on the same tasks. Only in A: [${missingInB.join(", ")}]. Only in B: [${missingInA.join(", ")}]`,
    );
  }
  const ids = idsA;
  const B = opts.iterations ?? 2000;
  const rng = mulberry32(opts.seed ?? 1);

  const perTask = ids.map((id) => {
    const rateA = rateOf(a[id]);
    const rateB = rateOf(b[id]);
    return { id, rateA, rateB, delta: rateB - rateA };
  });
  const rateA = mean(perTask.map((t) => t.rateA));
  const rateB = mean(perTask.map((t) => t.rateB));
  const delta = rateB - rateA;

  const samples: number[] = [];
  for (let i = 0; i < B; i++) {
    const diffs = resample(ids, rng).map((id) => rateOf(resample(b[id], rng)) - rateOf(resample(a[id], rng)));
    samples.push(mean(diffs));
  }
  const ci = percentileCI(samples);

  let verdict: Verdict = "inconclusive";
  if (ci.low > 0) verdict = "improved";
  else if (ci.high < 0) verdict = "regressed";
  else if (opts.margin !== undefined && ci.low > -opts.margin) verdict = "non_inferior";

  const notes: string[] = [];
  if (ids.length < 30) notes.push(`only ${ids.length} tasks: the interval is wide; add tasks before adding runs`);
  if (verdict === "inconclusive") notes.push("inconclusive is not evidence of equivalence; set a non-inferiority margin before the run if equivalence is the goal");
  if (opts.margin === undefined && verdict !== "improved") notes.push("no non-inferiority margin was set");

  let mcnemar: Comparison["mcnemar"];
  if (ids.every((id) => a[id].length === 1 && b[id].length === 1)) {
    let aOnly = 0, bOnly = 0, both = 0, neither = 0;
    for (const id of ids) {
      const pa = a[id][0], pb = b[id][0];
      if (pa && pb) both++;
      else if (!pa && !pb) neither++;
      else if (pa) aOnly++;
      else bOnly++;
    }
    mcnemar = { aOnly, bOnly, both, neither, p: mcnemarExact(aOnly, bOnly).p };
  } else {
    notes.push("McNemar skipped: it needs exactly one run per task and version");
  }

  return {
    tasks: ids.length,
    runsA: ids.reduce((n, id) => n + a[id].length, 0),
    runsB: ids.reduce((n, id) => n + b[id].length, 0),
    rateA,
    rateB,
    delta,
    ci,
    verdict,
    belowNoiseFloor: opts.noiseFloor === undefined ? undefined : Math.abs(delta) < opts.noiseFloor,
    mcnemar,
    perTask,
    notes,
  };
}

/* ------------------------------------------------------------------ */
/* A/A noise floor                                                     */
/* ------------------------------------------------------------------ */

export interface NoiseFloor {
  repeats: number;
  meanScore: number;
  sd: number;
  /**
   * 95% bound on |difference| between two single-run suite scores of the SAME
   * version. A change smaller than this, measured from one run per version, is unproven.
   */
  floor: number;
  warnings: string[];
}

/**
 * `scores` are suite pass rates from repeated complete runs of one UNCHANGED
 * version. Two repeats give a wild estimate of the spread; use at least five.
 */
export function aaNoiseFloor(scores: number[]): NoiseFloor {
  if (scores.length < 2) throw new RangeError("need at least 2 repeats of the unchanged version");
  const s = sd(scores);
  const warnings: string[] = [];
  if (scores.length < 5) warnings.push(`only ${scores.length} repeats: the noise floor itself is a noisy estimate (use 5 or more)`);
  return {
    repeats: scores.length,
    meanScore: mean(scores),
    sd: s,
    floor: tCritical95(scores.length - 1) * s * Math.SQRT2,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* 3 + 2 triage (NOT a gate)                                           */
/* ------------------------------------------------------------------ */

export type TriageGroup = "stable_pass" | "stable_fail" | "flaky";

export interface Triage {
  group: TriageGroup;
  passRate: number;
  /** Extra runs the 3 + 2 rule asks for before this label is used. */
  runsStillNeeded: number;
  /** "provisional" for any all-same verdict seen in fewer than 10 runs. */
  confidence: "provisional" | "firm";
}

/**
 * Triage for deciding where to LOOK: run 3, run 2 more if the first 3 disagree.
 * Use it to find bugs and flaky tasks. Never use it to approve a release, and
 * never read "stable" as "reliable": a task passing 80% of the time gives three
 * identical verdicts 52% of the time.
 */
export function triage(runs: boolean[]): Triage {
  const passes = runs.filter(Boolean).length;
  const n = runs.length;
  const unanimous = passes === 0 || passes === n;
  const group: TriageGroup = passes === n ? "stable_pass" : passes === 0 ? "stable_fail" : "flaky";
  let runsStillNeeded = 0;
  if (n < 3) runsStillNeeded = 3 - n;
  else if (!unanimous && n < 5) runsStillNeeded = 5 - n;
  return { group, passRate: n ? passes / n : 0, runsStillNeeded, confidence: unanimous && n < 10 ? "provisional" : "firm" };
}

/** Chance that n runs of a task with true pass rate p all agree, so it looks stable. */
export function hiddenFlakyRisk(p: number, n = 3): number {
  return p ** n + (1 - p) ** n;
}

/* ------------------------------------------------------------------ */
/* Re-running until green                                              */
/* ------------------------------------------------------------------ */

/** Merge every attempt for one commit. The decision uses all of them, not the last. */
export function poolAttempts(attempts: TaskRuns[]): TaskRuns {
  if (attempts.length === 0) throw new Error("no attempts to pool");
  const pooled: TaskRuns = {};
  for (const attempt of attempts) {
    for (const [id, runs] of Object.entries(attempt)) {
      pooled[id] = [...(pooled[id] ?? []), ...runs];
    }
  }
  return pooled;
}

/** Chance that a gate with false-positive rate `alpha` passes at least once in `attempts` tries. */
export function rerunUntilGreenRisk(attempts: number, alpha = 0.05): number {
  return 1 - (1 - alpha) ** attempts;
}

/** Bonferroni-style alpha if attempts are judged separately instead of pooled. */
export function adjustedAlpha(attempts: number, alpha = 0.05): number {
  return alpha / attempts;
}

/**
 * Gate a commit on ALL attempts so far. A rerun adds evidence; it does not
 * replace the earlier attempts. Returns the pooled decision and the extra
 * false-pass risk the reruns would have created if judged one at a time.
 */
export function gateCommit(attempts: TaskRuns[], target: number, opts: BootstrapOptions = {}) {
  const decision = releaseGate(poolAttempts(attempts), target, opts);
  return { ...decision, attempts: attempts.length, riskIfJudgedSeparately: rerunUntilGreenRisk(attempts.length) };
}

/* ================================================================== */
/* Pairwise A/B Evaluation Runner (with swap debiasing)                */
/* ================================================================== */

export interface PairwiseItem {
  caseId: string;
  outputA: string;
  outputB: string;
  inputContext?: string;
}

export interface PairwiseJudgeDecision {
  winner: "A" | "B" | "tie";
  rationale?: string;
}

export type PairwiseJudgeFn = (
  first: string,
  second: string,
  item: PairwiseItem,
) => Promise<PairwiseJudgeDecision> | PairwiseJudgeDecision;

export interface PairwiseItemOutcome {
  caseId: string;
  outcome: "A" | "B" | "tie" | "inconsistent_tie";
  forwardWinner: "A" | "B" | "tie";
  reversedWinner?: "A" | "B" | "tie";
  rationale?: string;
}

export interface PairwiseComparisonResult {
  items: PairwiseItemOutcome[];
  total: number;
  aWins: number;
  bWins: number;
  ties: number;
  inconsistentTies: number;
  decisiveCount: number;
  aWinRate: number;
  aWinRateCi95: { rate: number; low: number; high: number };
  positionBiasRate: number;
  pValue: number;
  verdict: "A_better" | "B_better" | "tie" | "inconclusive";
}

function twoSidedBinomialPValue(k: number, n: number): number {
  if (n <= 0) return 1;
  const tail = Math.min(k, n - k);
  return Math.min(1, Math.max(0, 2 * binomHalfCdf(tail, n)));
}

/**
 * Runs a head-to-head A/B comparison across `items` with optional `(A, B)` / `(B, A)`
 * swap debiasing. Inconsistent flips become `"inconsistent_tie"` and are counted in `positionBiasRate`.
 */
export async function runPairwiseComparison(
  items: PairwiseItem[],
  judge: PairwiseJudgeFn,
  opts: { swapDebias?: boolean; alpha?: number } = {},
): Promise<PairwiseComparisonResult> {
  const swapDebias = opts.swapDebias ?? true;
  const alpha = opts.alpha ?? 0.05;
  const outcomes: PairwiseItemOutcome[] = [];
  let aWins = 0;
  let bWins = 0;
  let ties = 0;
  let inconsistentTies = 0;

  for (const item of items) {
    const fwd = await judge(item.outputA, item.outputB, item);
    if (!swapDebias) {
      if (fwd.winner === "A") aWins += 1;
      else if (fwd.winner === "B") bWins += 1;
      else ties += 1;
      outcomes.push({
        caseId: item.caseId,
        outcome: fwd.winner,
        forwardWinner: fwd.winner,
        rationale: fwd.rationale,
      });
      continue;
    }

    const revRaw = await judge(item.outputB, item.outputA, item);
    const revMapped: "A" | "B" | "tie" =
      revRaw.winner === "A" ? "B" : revRaw.winner === "B" ? "A" : "tie";

    if (fwd.winner === revMapped) {
      if (fwd.winner === "A") aWins += 1;
      else if (fwd.winner === "B") bWins += 1;
      else ties += 1;
      outcomes.push({
        caseId: item.caseId,
        outcome: fwd.winner,
        forwardWinner: fwd.winner,
        reversedWinner: revMapped,
        rationale: fwd.rationale,
      });
    } else {
      inconsistentTies += 1;
      outcomes.push({
        caseId: item.caseId,
        outcome: "inconsistent_tie",
        forwardWinner: fwd.winner,
        reversedWinner: revMapped,
        rationale: `position swap disagreed: forward=${fwd.winner}, reversed=${revMapped}`,
      });
    }
  }

  const total = items.length;
  const decisiveCount = aWins + bWins;
  const aWinRate = decisiveCount > 0 ? aWins / decisiveCount : 0.5;
  const aWinRateCi95 =
    decisiveCount > 0
      ? wilson(aWins, decisiveCount)
      : { rate: 0.5, low: 0, high: 1 };
  const positionBiasRate = total > 0 ? inconsistentTies / total : 0;
  const pValue = twoSidedBinomialPValue(aWins, decisiveCount);

  let verdict: PairwiseComparisonResult["verdict"];
  if (decisiveCount === 0) {
    verdict = total > 0 ? "tie" : "inconclusive";
  } else if (pValue < alpha) {
    verdict = aWins > bWins ? "A_better" : "B_better";
  } else {
    verdict = "inconclusive";
  }

  return {
    items: outcomes,
    total,
    aWins,
    bWins,
    ties,
    inconsistentTies,
    decisiveCount,
    aWinRate,
    aWinRateCi95,
    positionBiasRate,
    pValue,
    verdict,
  };
}
