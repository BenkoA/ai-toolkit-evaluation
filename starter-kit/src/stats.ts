// stats.ts: small statistics utilities shared by compare.ts, pipeline.ts and faults.ts.
// No dependencies. Erasable TypeScript.

export interface Interval {
  rate: number;
  low: number;
  high: number;
}

/** Wilson score interval for k passes in n runs of ONE task (or n independent trials). */
export function wilson(k: number, n: number, z = 1.96): Interval {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`n must be a positive integer, got ${n}`);
  if (!Number.isInteger(k) || k < 0 || k > n) throw new RangeError(`k must be an integer from 0 to n, got ${k}`);
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return { rate: p, low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

export function mean(xs: number[]): number {
  if (xs.length === 0) throw new RangeError("mean of an empty list");
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Sample standard deviation (n - 1). */
export function sd(xs: number[]): number {
  if (xs.length < 2) throw new RangeError("sd needs at least 2 values");
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Deterministic RNG in [0, 1). Same seed, same sequence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 53-bit non-cryptographic string hash (cyrb53). For fingerprints, splits and test keys. */
export function hash53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Inverse standard normal CDF (Acklam's approximation, relative error about 1e-9). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`p must be in (0, 1), got ${p}`);
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= 1 - plow) {
    const q = p - 0.5;
    const r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/** P(X <= k) for X ~ Binomial(n, 0.5), computed in log space so large n is safe. */
export function binomHalfCdf(k: number, n: number): number {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`n must be a non-negative integer, got ${n}`);
  if (!Number.isInteger(k)) throw new RangeError(`k must be an integer, got ${k}`);
  if (k < 0) return 0;
  if (k >= n) return 1;
  const lf = [0];
  for (let i = 1; i <= n; i++) lf[i] = lf[i - 1] + Math.log(i);
  let total = 0;
  for (let i = 0; i <= k; i++) {
    total += Math.exp(lf[n] - lf[i] - lf[n - i] - n * Math.LN2);
  }
  return Math.min(1, total);
}

/**
 * Exact McNemar test on discordant pairs: `aOnly` tasks that only version A
 * passed, `bOnly` tasks that only version B passed. Two-sided p-value.
 * Valid when each task has exactly one run per version.
 */
export function mcnemarExact(aOnly: number, bOnly: number): { discordant: number; p: number } {
  if (!Number.isInteger(aOnly) || aOnly < 0) throw new RangeError(`aOnly must be a non-negative integer, got ${aOnly}`);
  if (!Number.isInteger(bOnly) || bOnly < 0) throw new RangeError(`bOnly must be a non-negative integer, got ${bOnly}`);
  const n = aOnly + bOnly;
  if (n === 0) return { discordant: 0, p: 1 };
  return { discordant: n, p: Math.min(1, 2 * binomHalfCdf(Math.min(aOnly, bOnly), n)) };
}

/**
 * Tasks needed to detect a paired difference `delta` (B minus A pass rate) when
 * a share `discordant` of tasks flip between versions (Connor 1987, normal
 * approximation). `discordant` is the main input and must come from your own
 * A/A or pilot data: noisy agents have a high discordant rate and need more tasks.
 */
export function pairedSampleSize(opts: { delta: number; discordant: number; alpha?: number; power?: number }): number {
  const { delta, discordant: psi } = opts;
  if (!(delta > 0)) throw new RangeError("delta must be > 0");
  if (!(psi > 0 && psi <= 1)) throw new RangeError("discordant must be in (0, 1]");
  if (delta > psi) throw new RangeError("delta cannot exceed the discordant rate");
  const za = normInv(1 - (opts.alpha ?? 0.05) / 2);
  const zb = normInv(opts.power ?? 0.8);
  const n = (za * Math.sqrt(psi) + zb * Math.sqrt(psi - delta * delta)) ** 2 / (delta * delta);
  return Math.ceil(n);
}

/**
 * Smallest delta a suite of `tasks` tasks can detect, or null when even the
 * largest possible delta (all discordant pairs favour B) is not detectable
 * under the normal approximation.
 */
export function minDetectableDelta(opts: { tasks: number; discordant: number; alpha?: number; power?: number }): number | null {
  const need = (delta: number) => pairedSampleSize({ delta, discordant: opts.discordant, alpha: opts.alpha, power: opts.power });
  if (need(opts.discordant) > opts.tasks) return null;
  let lo = 1e-6;
  let hi = opts.discordant;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (need(mid) <= opts.tasks) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** Two-sided 95% t critical value. Uses the next lower tabulated df, which is conservative. */
export function tCritical95(df: number): number {
  if (!Number.isInteger(df) || df < 1) throw new RangeError(`df must be a positive integer, got ${df}`);
  const table: Array<[number, number]> = [
    [1, 12.706], [2, 4.303], [3, 3.182], [4, 2.776], [5, 2.571], [6, 2.447], [7, 2.365],
    [8, 2.306], [9, 2.262], [10, 2.228], [11, 2.201], [12, 2.179], [15, 2.131], [20, 2.086], [30, 2.042],
  ];
  let t = 1.96;
  for (const [d, v] of table) if (d <= df) t = v;
  return df >= 120 ? 1.98 : df > 30 ? 2.042 : t;
}

/** Cohen's kappa for two raters (or two grader runs) giving pass/fail labels. */
export function cohensKappa(a: boolean[], b: boolean[]): number {
  if (a.length !== b.length || a.length === 0) throw new RangeError("label lists must be the same non-zero length");
  const n = a.length;
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) agree += 1;
    if (a[i]) aYes += 1;
    if (b[i]) bYes += 1;
  }
  const po = agree / n;
  const pe = (aYes / n) * (bYes / n) + (1 - aYes / n) * (1 - bYes / n);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

export interface PassPowerKResult {
  k: number;
  successes: number;
  runs: number;
  /** Unbiased hypergeometric estimator C(c, k) / C(n, k) (Yao et al., tau-bench) when k <= runs; null when k > runs. */
  unbiased: number | null;
  /** Plug-in estimator (c / n)^k, defined for any k >= 1. */
  plugin: number;
  /** Conservative lower bound (wilson_low)^k at confidence z (default 95%). */
  wilsonLow: number;
  /** Unbiased pass@k = 1 - C(n - c, k) / C(n, k) (Chen et al., Codex) when k <= runs; null when k > runs. */
  passAtKUnbiased: number | null;
  /** Plug-in pass@k = 1 - (1 - c / n)^k. */
  passAtKPlugin: number;
}

/**
 * Multi-run reliability metric `pass^k` (fraction of tasks/attempts where ALL k
 * independent runs succeed) alongside `pass@k` (at least 1 of k succeeds).
 */
export function passToTheK(successes: number, runs: number, k: number, z = 1.96): PassPowerKResult {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError(`runs must be a positive integer, got ${runs}`);
  if (!Number.isInteger(successes) || successes < 0 || successes > runs) {
    throw new RangeError(`successes must be an integer in [0, runs], got ${successes}`);
  }
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);

  const p = successes / runs;
  const w = wilson(successes, runs, z);
  const plugin = Math.pow(p, k);
  const wilsonLow = Math.pow(w.low, k);
  const passAtKPlugin = 1 - Math.pow(1 - p, k);

  let unbiased: number | null = null;
  let passAtKUnbiased: number | null = null;

  if (k <= runs) {
    if (successes < k) {
      unbiased = 0;
    } else {
      let prod = 1;
      for (let i = 0; i < k; i++) {
        prod *= (successes - i) / (runs - i);
      }
      unbiased = Math.min(1, Math.max(0, prod));
    }

    const failures = runs - successes;
    if (failures < k) {
      passAtKUnbiased = 1;
    } else {
      let failProd = 1;
      for (let i = 0; i < k; i++) {
        failProd *= (failures - i) / (runs - i);
      }
      passAtKUnbiased = Math.min(1, Math.max(0, 1 - failProd));
    }
  }

  return {
    k,
    successes,
    runs,
    unbiased,
    plugin,
    wilsonLow,
    passAtKUnbiased,
    passAtKPlugin,
  };
}

export interface SuitePassPowerKSummary {
  k: number;
  totalTasks: number;
  /** Count of tasks with runs >= k eligible for the unbiased estimator. */
  eligibleTasksForUnbiased: number;
  /** Mean unbiased pass^k across tasks with runs >= k (null if no task has runs >= k). */
  unbiasedMean: number | null;
  /** Mean plug-in pass^k across all tasks. */
  pluginMean: number;
  /** Mean conservative (wilson_low)^k across all tasks. */
  wilsonLowMean: number;
  /** Mean plug-in pass@k across all tasks. */
  passAtKPluginMean: number;
}

/** Aggregates per-task `pass^k` across a suite of tasks. */
export function suitePassToTheK(
  tasks: ReadonlyArray<{ successes: number; runs: number }>,
  k: number,
  z = 1.96,
): SuitePassPowerKSummary {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);
  if (tasks.length === 0) {
    return {
      k,
      totalTasks: 0,
      eligibleTasksForUnbiased: 0,
      unbiasedMean: null,
      pluginMean: 0,
      wilsonLowMean: 0,
      passAtKPluginMean: 0,
    };
  }

  let pluginSum = 0;
  let wilsonLowSum = 0;
  let passAtKSum = 0;
  let unbiasedSum = 0;
  let eligible = 0;

  for (const t of tasks) {
    const r = passToTheK(t.successes, t.runs, k, z);
    pluginSum += r.plugin;
    wilsonLowSum += r.wilsonLow;
    passAtKSum += r.passAtKPlugin;
    if (r.unbiased !== null) {
      unbiasedSum += r.unbiased;
      eligible += 1;
    }
  }

  return {
    k,
    totalTasks: tasks.length,
    eligibleTasksForUnbiased: eligible,
    unbiasedMean: eligible > 0 ? unbiasedSum / eligible : null,
    pluginMean: pluginSum / tasks.length,
    wilsonLowMean: wilsonLowSum / tasks.length,
    passAtKPluginMean: passAtKSum / tasks.length,
  };
}

/** Sample Pearson correlation r in [-1, 1]. Returns 0 when either variable has zero variance. */
export function pearsonCorrelation(xs: number[], ys: number[]): number {
  if (xs.length !== ys.length || xs.length < 2) {
    throw new RangeError("pearsonCorrelation requires two equal-length arrays with at least 2 elements");
  }
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom === 0 ? 0 : Math.max(-1, Math.min(1, num / denom));
}

function averageTieRanks(xs: number[]): number[] {
  const indexed = xs.map((v, idx) => ({ v, idx })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(xs.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i + 1;
    while (j < indexed.length && indexed[j]!.v === indexed[i]!.v) {
      j += 1;
    }
    const avgRank = (i + 1 + j) / 2;
    for (let m = i; m < j; m++) {
      ranks[indexed[m]!.idx] = avgRank;
    }
    i = j;
  }
  return ranks;
}

/** Spearman rank correlation rho in [-1, 1] with average-tie ranking. */
export function spearmanCorrelation(xs: number[], ys: number[]): number {
  if (xs.length !== ys.length || xs.length < 2) {
    throw new RangeError("spearmanCorrelation requires two equal-length arrays with at least 2 elements");
  }
  return pearsonCorrelation(averageTieRanks(xs), averageTieRanks(ys));
}

export type WilsonConfidence = 0.9 | 0.95 | 0.99;

const WILSON_Z_SCORES: Record<WilsonConfidence, number> = {
  0.9: 1.6448536269514722,
  0.95: 1.959963984540054,
  0.99: 2.5758293035489004,
};

export interface MultiRunReport {
  successes: number;
  total: number;
  passRate: number;
  lowerBound: number;
  upperBound: number;
  confidence: WilsonConfidence;
  passed: boolean;
  minLowerBound: number;
  errors: string[];
}

/**
 * Runs a non-deterministic evaluation N times and gates on the Wilson lower bound
 * rather than a single lucky pass.
 */
export async function evaluateMultiRun(
  fn: (runIndex: number) => Promise<void>,
  runs = 5,
  minLowerBound = 0.5,
  confidence: WilsonConfidence = 0.95,
  concurrency = 1,
): Promise<MultiRunReport> {
  if (!Number.isInteger(runs) || runs < 1) {
    throw new RangeError(`evaluateMultiRun runs must be an integer >= 1, got ${runs}`);
  }
  if (!Number.isFinite(minLowerBound) || minLowerBound < 0 || minLowerBound > 1) {
    throw new RangeError(`evaluateMultiRun minLowerBound must be in [0, 1], got ${minLowerBound}`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`evaluateMultiRun concurrency must be an integer >= 1, got ${concurrency}`);
  }

  const passedFlags = new Array<boolean>(runs).fill(false);
  const errorsByIndex = new Array<string | undefined>(runs);
  let nextIdx = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const i = nextIdx++;
      if (i >= runs) return;
      try {
        await fn(i);
        passedFlags[i] = true;
      } catch (err) {
        errorsByIndex[i] = `Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  };

  const workerCount = Math.min(concurrency, runs);
  if (workerCount <= 1) {
    await runWorker();
  } else {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const successes = passedFlags.filter(Boolean).length;
  const errors = errorsByIndex.filter((e): e is string => e !== undefined);

  const interval = wilson(successes, runs, WILSON_Z_SCORES[confidence]);
  return {
    successes,
    total: runs,
    passRate: interval.rate,
    lowerBound: interval.low,
    upperBound: interval.high,
    confidence,
    minLowerBound,
    passed: interval.low >= minLowerBound,
    errors,
  };
}

export interface SequentialRunReport {
  successes: number;
  total: number;
  passRate: number;
  lowerBound: number;
  upperBound: number;
  confidence: WilsonConfidence;
  stoppedEarly: boolean;
  errors: string[];
}

/**
 * Sequential stopping evaluator (3-or-N rule):
 * Runs `initialRuns` (default 3). If unanimous (all pass or all fail), stops early
 * to save token budget. Only expands up to `maxRuns` (default 8) when results are mixed.
 */
export async function evaluateSequential(
  fn: (runIndex: number) => Promise<void>,
  initialRuns = 3,
  maxRuns = 8,
  confidence: WilsonConfidence = 0.95,
): Promise<SequentialRunReport> {
  if (!Number.isInteger(initialRuns) || initialRuns < 1) {
    throw new RangeError(`evaluateSequential initialRuns must be an integer >= 1, got ${initialRuns}`);
  }
  if (!Number.isInteger(maxRuns) || maxRuns < initialRuns) {
    throw new RangeError(`evaluateSequential maxRuns (${maxRuns}) must be an integer >= initialRuns (${initialRuns})`);
  }

  let successes = 0;
  let total = 0;
  const errors: string[] = [];

  for (let i = 0; i < initialRuns; i++) {
    total++;
    try {
      await fn(i);
      successes++;
    } catch (err) {
      errors.push(`Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (successes === initialRuns || successes === 0) {
    const interval = wilson(successes, total, WILSON_Z_SCORES[confidence]);
    return {
      successes,
      total,
      passRate: interval.rate,
      lowerBound: interval.low,
      upperBound: interval.high,
      confidence,
      stoppedEarly: true,
      errors,
    };
  }

  for (let i = initialRuns; i < maxRuns; i++) {
    total++;
    try {
      await fn(i);
      successes++;
    } catch (err) {
      errors.push(`Run ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const interval = wilson(successes, total, WILSON_Z_SCORES[confidence]);
  return {
    successes,
    total,
    passRate: interval.rate,
    lowerBound: interval.low,
    upperBound: interval.high,
    confidence,
    stoppedEarly: false,
    errors,
  };
}
