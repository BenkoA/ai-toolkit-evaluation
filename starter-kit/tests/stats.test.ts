import { describe, expect, it } from 'vitest';
import * as statsPkg from '../src/stats.js';
import {
  evaluateMultiRun,
  evaluateSequential,
  wilson,
} from '../src/stats.js';

describe('Multi-Run & Sequential Stopping Evaluators', () => {
  it('computes realistic Wilson lower bounds for small sample sizes', () => {
    const singleRun = wilson(1, 1);
    expect(singleRun.rate).toBe(1);
    expect(singleRun.low).toBeLessThan(0.25);

    const fiveRuns = wilson(5, 5);
    expect(fiveRuns.low).toBeGreaterThan(0.5);
  });

  it('gates multi-run capability tests on lower bound', async () => {
    let calls = 0;
    const report = await evaluateMultiRun(
      async () => {
        calls++;
        if (calls === 2) throw new Error('flaky LLM output');
      },
      5,
      0.35,
    );

    expect(report.total).toBe(5);
    expect(report.successes).toBe(4);
    expect(report.passed).toBe(true);
    expect(report.errors).toHaveLength(1);
  });

  it('stops early after 3 unanimous passes to save eval budget', async () => {
    let runs = 0;
    const report = await evaluateSequential(
      async () => {
        runs++;
      },
      3,
      8,
    );

    expect(runs).toBe(3);
    expect(report.stoppedEarly).toBe(true);
    expect(report.successes).toBe(3);
    expect(report.total).toBe(3);
  });

  it('expands to maxRuns (8) when initial 3 runs are mixed', async () => {
    let runs = 0;
    const report = await evaluateSequential(
      async (idx) => {
        runs++;
        if (idx === 1) throw new Error('flaky run');
      },
      3,
      8,
    );

    expect(runs).toBe(8);
    expect(report.stoppedEarly).toBe(false);
    expect(report.successes).toBe(7);
    expect(report.total).toBe(8);
  });
});

describe('1. pass^k Reliability & Rank/Linear Correlations (src/stats.ts)', () => {
  it('computes unbiased hypergeometric C(c,k)/C(n,k), plug-in p^k, wilsonLow^k, and pass@k estimators', () => {
    // C(4,3)/C(5,3) = 4 / 10 = 0.4; (4/5)*(3/4)*(2/3) = 0.4
    const r1 = statsPkg.passToTheK(4, 5, 3);
    expect(r1.unbiased).toBeCloseTo(0.4, 10);
    expect(r1.plugin).toBeCloseTo(0.8 ** 3, 10);
    expect(r1.wilsonLow).toBeCloseTo(statsPkg.wilson(4, 5).low ** 3, 10);
    expect(r1.passAtKUnbiased).toBe(1); // only 1 failure in 5 runs, so every subset of 3 has >= 1 pass
    expect(r1.passAtKPlugin).toBeCloseTo(1 - 0.2 ** 3, 10);

    // Fewer successes than k -> unbiased pass^k is 0; failures = 3 -> pass@3 unbiased = 1 - C(3,3)/C(5,3) = 0.9
    const r2 = statsPkg.passToTheK(2, 5, 3);
    expect(r2.unbiased).toBe(0);
    expect(r2.plugin).toBeCloseTo(0.4 ** 3, 10);
    expect(r2.passAtKUnbiased).toBeCloseTo(0.9, 10);
    expect(r2.passAtKPlugin).toBeCloseTo(1 - 0.6 ** 3, 10);

    // k > runs -> unbiased estimators return null, plug-in remains defined
    const r3 = statsPkg.passToTheK(3, 3, 5);
    expect(r3.unbiased).toBeNull();
    expect(r3.passAtKUnbiased).toBeNull();
    expect(r3.plugin).toBe(1);
    expect(r3.passAtKPlugin).toBe(1);
    expect(r3.wilsonLow).toBeCloseTo(statsPkg.wilson(3, 3).low ** 5, 10);

    expect(() => statsPkg.passToTheK(0, 0, 3)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(6, 5, 3)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(3, 5, 0)).toThrow(RangeError);
  });

  it('aggregates suitePassToTheK cleanly across mixed run-counts and empty suites', () => {
    const empty = statsPkg.suitePassToTheK([], 3);
    expect(empty).toEqual({
      k: 3,
      totalTasks: 0,
      eligibleTasksForUnbiased: 0,
      unbiasedMean: null,
      pluginMean: 0,
      wilsonLowMean: 0,
      passAtKPluginMean: 0,
    });

    const mixed = statsPkg.suitePassToTheK(
      [
        { successes: 4, runs: 5 }, // eligible: unbiased = 0.4, plugin = 0.512
        { successes: 3, runs: 3 }, // eligible: unbiased = 1.0, plugin = 1.0
        { successes: 1, runs: 2 }, // ineligible (runs < 3): unbiased = null, plugin = 0.125
      ],
      3,
    );
    expect(mixed.totalTasks).toBe(3);
    expect(mixed.eligibleTasksForUnbiased).toBe(2);
    expect(mixed.unbiasedMean).toBeCloseTo((0.4 + 1.0) / 2, 10);
    expect(mixed.pluginMean).toBeCloseTo((0.512 + 1.0 + 0.125) / 3, 10);
    expect(mixed.passAtKPluginMean).toBeCloseTo((0.992 + 1.0 + 0.875) / 3, 10);

    const noneEligible = statsPkg.suitePassToTheK(
      [
        { successes: 2, runs: 2 },
        { successes: 1, runs: 2 },
      ],
      4,
    );
    expect(noneEligible.eligibleTasksForUnbiased).toBe(0);
    expect(noneEligible.unbiasedMean).toBeNull();
    expect(noneEligible.pluginMean).toBeCloseTo((1 + 0.0625) / 2, 10);
  });

  it('computes pearsonCorrelation and spearmanCorrelation including average-tie ranking and zero-variance guards', () => {
    expect(statsPkg.pearsonCorrelation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 10);
    expect(statsPkg.pearsonCorrelation([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1, 10);
    expect(statsPkg.pearsonCorrelation([5, 5, 5], [1, 2, 3])).toBe(0);

    // Strictly monotonic exponential relationship: Spearman = 1, Pearson < 1
    const xs = [1, 2, 3, 4, 5];
    const ys = [1, 10, 100, 1000, 10000];
    expect(statsPkg.spearmanCorrelation(xs, ys)).toBeCloseTo(1, 10);
    expect(statsPkg.pearsonCorrelation(xs, ys)).toBeLessThan(0.9);

    // Average-tie ranking: [10, 20, 20, 40] -> ranks [1, 2.5, 2.5, 4]
    expect(statsPkg.spearmanCorrelation([10, 20, 20, 40], [1, 5, 5, 9])).toBeCloseTo(1, 10);
    expect(statsPkg.spearmanCorrelation([10, 20, 20, 40], [9, 5, 5, 1])).toBeCloseTo(-1, 10);
    expect(statsPkg.spearmanCorrelation([7, 7, 7], [1, 2, 3])).toBe(0);

    expect(() => statsPkg.pearsonCorrelation([1], [1])).toThrow(RangeError);
    expect(() => statsPkg.spearmanCorrelation([1, 2], [1])).toThrow(RangeError);
  });
});

describe('Wilson Score Property Invariants (src/stats.ts)', () => {
  it('satisfies Wilson score bounds and monotonicity for all 0 <= k <= n <= 25', () => {
    for (let n = 1; n <= 25; n++) {
      let prevLow = -1;
      for (let k = 0; k <= n; k++) {
        const w = wilson(k, n);
        expect(w.low).toBeGreaterThanOrEqual(0);
        expect(w.high).toBeLessThanOrEqual(1);
        expect(w.low).toBeLessThanOrEqual(w.rate + 1e-12);
        expect(w.rate).toBeLessThanOrEqual(w.high + 1e-12);
        expect(w.low).toBeGreaterThanOrEqual(prevLow - 1e-12);
        prevLow = w.low;
      }
    }
  });

  it('guards invalid passToTheK, wilson, and correlation inputs', () => {
    expect(() => wilson(-1, 5)).toThrow(RangeError);
    expect(() => wilson(6, 5)).toThrow(RangeError);
    expect(() => wilson(0, 0)).toThrow(RangeError);

    expect(() => statsPkg.passToTheK(1, 5, 0)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(-1, 5, 2)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(6, 5, 2)).toThrow(RangeError);
    // When n < k, unbiased hypergeometric falls back cleanly to null/undefined or plug-in
    const smallN = statsPkg.passToTheK(2, 2, 3);
    expect(smallN.plugin).toBeCloseTo(1, 10);
    expect(smallN.unbiased).toBeNull();

    expect(() => statsPkg.pearsonCorrelation([1, 2], [1])).toThrow(RangeError);
    expect(() => statsPkg.pearsonCorrelation([1], [1])).toThrow(RangeError);
    expect(() => statsPkg.spearmanCorrelation([1, 2], [1])).toThrow(RangeError);
    expect(() => statsPkg.spearmanCorrelation([1], [1])).toThrow(RangeError);
  });

  it('guards evaluateMultiRun/evaluateSequential inputs and supports bounded concurrency', async () => {
    await expect(evaluateMultiRun(async () => {}, 0)).rejects.toThrow(RangeError);
    await expect(evaluateMultiRun(async () => {}, 1.5)).rejects.toThrow(RangeError);
    await expect(evaluateMultiRun(async () => {}, 3, -0.1)).rejects.toThrow(RangeError);
    await expect(evaluateMultiRun(async () => {}, 3, 1.1)).rejects.toThrow(RangeError);
    await expect(evaluateMultiRun(async () => {}, 3, 0.5, 0.95, 0)).rejects.toThrow(RangeError);

    await expect(evaluateSequential(async () => {}, 0, 5)).rejects.toThrow(RangeError);
    await expect(evaluateSequential(async () => {}, 5, 3)).rejects.toThrow(RangeError);

    let inFlight = 0;
    let peak = 0;
    const report = await evaluateMultiRun(
      async (idx) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        if (idx === 1 || idx === 3) throw new Error(`boom-${idx}`);
      },
      5,
      0.1,
      0.95,
      2,
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    expect(report.successes).toBe(3);
    expect(report.errors).toEqual(['Run 2: boom-1', 'Run 4: boom-3']);
  });
});
