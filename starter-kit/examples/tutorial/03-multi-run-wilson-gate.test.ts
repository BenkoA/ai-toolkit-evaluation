/**
 * Lesson 03 — Statistical Release Gates: Why 4/5 Passes Fails & How Sequential Sampling Saves Runs
 *
 * Failure Mode:
 *   Teams run an LLM eval once (`1/1 = 100%`) or 5 times (`4/5 = 80%`) and ship based on raw averages.
 *   At `N = 5`, `4/5` passes has a 95% Wilson lower bound of only ~37.6% — meaning the true reliability
 *   could easily be below 40%! Meanwhile, running every stable case 8-25 times wastes CI token budget.
 *
 * Tools Used:
 *   - `wilson(k, n)` — 95% binomial lower bound for single-task reliability
 *   - `evaluateSequential(fn, initialRuns, maxRuns)` — 3-or-8 sequential stopping rule
 *   - `releaseGate(taskRuns, target, opts)` — two-level bootstrap + pooled Wilson CI gate
 */
import { describe, expect, it } from 'vitest';
import { releaseGate } from 'production-agent-testing-kit/compare';
import type { TaskRuns } from 'production-agent-testing-kit/compare';
import { evaluateSequential, wilson } from 'production-agent-testing-kit/stats';

describe('Lesson 03: Multi-Run Wilson Lower Bounds & Release Gates', () => {
  it('shows why 1/1 (100% raw) and 4/5 (80% raw) fail an 80% reliability bar', () => {
    const oneOfOne = wilson(1, 1);
    expect(oneOfOne.rate).toBe(1.0);
    expect(oneOfOne.low).toBeLessThan(0.21); // 1/1 only proves ~20.7% lower bound!

    const fourOfFive = wilson(4, 5);
    expect(fourOfFive.rate).toBe(0.8);
    expect(fourOfFive.low).toBeCloseTo(0.3755, 3); // ~38% lower bound < 0.80 target!

    // With 25/25 passes, the 95% Wilson lower bound crosses 0.85 (~86.7%).
    const twentyFiveOfTwentyFive = wilson(25, 25);
    expect(twentyFiveOfTwentyFive.low).toBeGreaterThan(0.85);
  });

  it('uses evaluateSequential (3-or-8 rule) to save 62.5% of runs on stable cases while expanding flaky ones', async () => {
    let stableExecutions = 0;
    const stableReport = await evaluateSequential(
      async () => {
        stableExecutions++;
      },
      3,
      8,
    );

    expect(stableExecutions).toBe(3); // Stopped after 3 unanimous passes (saved 5 runs!)
    expect(stableReport.stoppedEarly).toBe(true);
    expect(stableReport.passRate).toBe(1);

    let flakyExecutions = 0;
    const flakyReport = await evaluateSequential(
      async (runIdx) => {
        flakyExecutions++;
        if (runIdx === 1 || runIdx === 5) {
          throw new Error('intermittent tool argument drift');
        }
      },
      3,
      8,
    );

    expect(flakyExecutions).toBe(8); // Mixed initial 3 runs -> expanded automatically to 8 runs
    expect(flakyReport.stoppedEarly).toBe(false);
    expect(flakyReport.successes).toBe(6);
    expect(flakyReport.total).toBe(8);
    expect(flakyReport.lowerBound).toBeLessThan(0.45);
  });

  it('blocks a flaky candidate in releaseGate while passing a consistently reliable suite', () => {
    // Flaky suite: 80% raw pass rate across 5 tasks (4/5 each), target 80% lower bound
    const flakySuite: TaskRuns = {
      'refund-happy-001': [true, true, true, true, false],
      'refund-empty-002': [true, true, false, true, true],
      'refund-timeout-003': [true, false, true, true, true],
      'refund-currency-004': [false, true, true, true, true],
      'refund-partial-005': [true, true, true, false, true],
    };

    const flakyDecision = releaseGate(flakySuite, 0.8, { seed: 42 });
    expect(flakyDecision.rate).toBeCloseTo(0.8, 5);
    expect(flakyDecision.passes).toBe(false); // Raw rate is 80%, but lower bound is ~58% -> BLOCKED!

    // Hardened suite: 10 tasks x 5 runs (50/50 passes) -> lower bound ~92.9% >= 0.85 target -> SHIP!
    const hardenedSuite: TaskRuns = Object.fromEntries(
      Array.from({ length: 10 }, (_, idx) => [`refund-case-${idx + 1}`, [true, true, true, true, true]]),
    );

    const hardenedDecision = releaseGate(hardenedSuite, 0.85, { seed: 42 });
    expect(hardenedDecision.passes).toBe(true);
    expect(hardenedDecision.ci.low).toBeGreaterThan(0.85);
  });
});
