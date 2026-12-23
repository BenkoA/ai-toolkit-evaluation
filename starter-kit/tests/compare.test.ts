import { expect, it, test } from "vitest";
import assert from "node:assert/strict";
import {
  aaNoiseFloor,
  adjustedAlpha,
  comparePaired,
  gateCommit,
  hiddenFlakyRisk,
  minDetectableDelta,
  pairedSampleSize,
  poolAttempts,
  releaseGate,
  rerunUntilGreenRisk,
  suiteRateInterval,
  triage,
  type TaskRuns,
} from "../src/compare.js";
import { binomHalfCdf, cohensKappa, hash53, mcnemarExact, mulberry32, normInv, tCritical95, wilson } from "../src/stats.js";

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

/** n tasks, each with `runs` runs of which `passes` pass. */
function uniform(n: number, runs: number, passes: number, prefix = "t"): TaskRuns {
  const out: TaskRuns = {};
  for (let i = 0; i < n; i++) out[`${prefix}${i}`] = Array.from({ length: runs }, (_, j) => j < passes);
  return out;
}

/* ---------------- stats ---------------- */

test("wilson matches the playbook's worked examples", () => {
  const a = wilson(18, 20);
  close(a.low, 0.699, 0.005);
  close(a.high, 0.972, 0.005);
  const b = wilson(57, 60);
  close(b.low, 0.862, 0.005);
});

test("normInv, McNemar exact p-values and the binomial CDF", () => {
  close(normInv(0.975), 1.959964, 1e-5);
  close(normInv(0.8), 0.841621, 1e-5);
  close(mcnemarExact(0, 10).p, 2 * 0.5 ** 10);
  close(mcnemarExact(5, 5).p, 1);
  close(mcnemarExact(2, 8).p, 0.109375, 1e-9); // 2 * (1 + 10 + 45) / 1024
  assert.equal(mcnemarExact(0, 0).p, 1);
  close(binomHalfCdf(10, 10), 1);
});

test("t critical values, kappa, seeded RNG and hash are deterministic", () => {
  assert.equal(tCritical95(4), 2.776);
  assert.equal(tCritical95(1), 12.706);
  assert.equal(cohensKappa([true, true, false, false], [true, true, false, false]), 1);
  assert.equal(cohensKappa([true, true, false, false], [true, false, true, false]), 0);
  const r1 = mulberry32(7);
  const r2 = mulberry32(7);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()]);
  assert.equal(hash53("abc"), hash53("abc"));
  assert.notEqual(hash53("abc"), hash53("abd"));
});

/* ---------------- sample size ---------------- */

test("paired sample sizes: the playbook's 'a 30-task suite cannot detect 5 points' is true", () => {
  assert.equal(pairedSampleSize({ delta: 0.05, discordant: 0.2 }), 626);
  assert.equal(pairedSampleSize({ delta: 0.1, discordant: 0.2 }), 155);
  assert.ok(pairedSampleSize({ delta: 0.05, discordant: 0.1 }) < pairedSampleSize({ delta: 0.05, discordant: 0.2 }));
  // Thirty tasks cannot resolve ANY difference when 20% of tasks flip between versions.
  assert.equal(minDetectableDelta({ tasks: 30, discordant: 0.2 }), null);
  // More tasks, smaller detectable change.
  const d100 = minDetectableDelta({ tasks: 100, discordant: 0.2 });
  const d400 = minDetectableDelta({ tasks: 400, discordant: 0.2 });
  assert.ok(d100 !== null && d400 !== null && d400 < d100);
  assert.ok(d100 > 0.1 && d100 < 0.14);
  assert.throws(() => pairedSampleSize({ delta: 0.3, discordant: 0.2 }), RangeError);
});

/* ---------------- suite interval and unit of analysis ---------------- */

test("task-level interval is wider than a pooled-runs Wilson interval", () => {
  // Half the tasks always pass, half always fail: 10 tasks x 5 runs = 50 runs.
  const tasks: TaskRuns = { ...uniform(5, 5, 5, "p"), ...uniform(5, 5, 0, "f") };
  const s = suiteRateInterval(tasks);
  const pooled = wilson(25, 50);
  assert.equal(s.rate, 0.5);
  assert.ok(s.ci.high - s.ci.low > (pooled.high - pooled.low) * 1.5, "pooled Wilson understates the uncertainty");
});

test("intervals are reproducible with a seed and shrink with more tasks", () => {
  const t = uniform(20, 3, 2);
  assert.deepEqual(suiteRateInterval(t, { seed: 5 }), suiteRateInterval(t, { seed: 5 }));
  const mixed = (n: number): TaskRuns => {
    const out: TaskRuns = {};
    for (let i = 0; i < n; i++) out[`t${i}`] = [i % 4 !== 0, i % 4 !== 1, true];
    return out;
  };
  const small = suiteRateInterval(mixed(12));
  const large = suiteRateInterval(mixed(120));
  assert.ok(large.ci.high - large.ci.low < small.ci.high - small.ci.low);
});

test("releaseGate compares the LOWER end of the interval to the target", () => {
  const strong = uniform(60, 3, 3); // everything passes
  assert.equal(releaseGate(strong, 0.95).passes, true);
  const mostly: TaskRuns = {};
  for (let i = 0; i < 20; i++) mostly[`t${i}`] = [true, true, true, i < 18]; // observed ~97.5%
  const g = releaseGate(mostly, 0.97);
  assert.ok(g.rate > 0.97);
  assert.equal(g.passes, false); // observed rate clears the bar, the lower bound does not
});

/* ---------------- paired comparison ---------------- */

test("clear improvement, regression, and no change are told apart", () => {
  const a = uniform(40, 5, 3);
  const better = uniform(40, 5, 5);
  assert.equal(comparePaired(a, better).verdict, "improved");
  assert.equal(comparePaired(better, a).verdict, "regressed");

  const same = comparePaired(a, uniform(40, 5, 3));
  assert.equal(same.verdict, "inconclusive");
  assert.ok(same.ci.low < 0 && same.ci.high > 0);
  assert.ok(same.notes.some((n) => /not evidence of equivalence/.test(n)));
});

test("non-inferiority needs a margin chosen up front", () => {
  const a = uniform(40, 5, 3);
  const b = uniform(40, 5, 3);
  assert.equal(comparePaired(a, b, { margin: 0.05 }).verdict, "inconclusive"); // too tight for this much data
  assert.equal(comparePaired(a, b, { margin: 0.2 }).verdict, "non_inferior");
});

test("versions must be run on the same tasks", () => {
  assert.throws(() => comparePaired(uniform(3, 1, 1, "a"), uniform(3, 1, 1, "b")), /same tasks/);
  assert.throws(() => comparePaired({ t: [] }, { t: [true] }), /no runs/);
});

test("McNemar appears only for single-run designs", () => {
  const a: TaskRuns = {};
  const b: TaskRuns = {};
  for (let i = 0; i < 20; i++) {
    a[`t${i}`] = [i >= 10]; // A passes 10 tasks
    b[`t${i}`] = [true]; // B passes all 20: 10 tasks only B passes, none only A
  }
  const r = comparePaired(a, b);
  assert.deepEqual({ ...r.mcnemar!, p: Math.round(r.mcnemar!.p * 1e6) / 1e6 }, { aOnly: 0, bOnly: 10, both: 10, neither: 0, p: 0.001953 });
  assert.equal(comparePaired(uniform(5, 2, 1), uniform(5, 2, 2)).mcnemar, undefined);
});

test("a noise floor flags deltas that single-run suite scores could not resolve", () => {
  const nf = aaNoiseFloor([0.8, 0.84, 0.78, 0.82, 0.76]);
  assert.equal(nf.repeats, 5);
  assert.ok(nf.floor > 0.07, `floor was ${nf.floor}`);
  assert.deepEqual(nf.warnings, []);
  assert.equal(aaNoiseFloor([0.8, 0.82]).warnings.length, 1);
  const c = comparePaired(uniform(40, 5, 3), uniform(40, 5, 3), { noiseFloor: nf.floor });
  assert.equal(c.belowNoiseFloor, true);
});

/* ---------------- triage and reruns ---------------- */

test("3 + 2 triage: groups, extra runs, provisional labels", () => {
  assert.deepEqual(triage([true, true, true]), { group: "stable_pass", passRate: 1, runsStillNeeded: 0, confidence: "provisional" });
  assert.equal(triage([false, false, false]).group, "stable_fail");
  const flaky = triage([true, false, true]);
  assert.equal(flaky.group, "flaky");
  assert.equal(flaky.runsStillNeeded, 2);
  assert.equal(triage([true, false, true, true, false]).runsStillNeeded, 0);
  assert.equal(triage([true]).runsStillNeeded, 2);
  assert.equal(triage(Array(12).fill(true)).confidence, "firm");
});

test("an 80% task looks stable about half the time at n = 3", () => {
  close(hiddenFlakyRisk(0.8, 3), 0.52, 1e-9);
});

test("rerunning until green inflates false passes, and pooling prevents it", () => {
  close(rerunUntilGreenRisk(1), 0.05, 1e-12);
  close(rerunUntilGreenRisk(3), 1 - 0.95 ** 3, 1e-12);
  close(adjustedAlpha(5), 0.01, 1e-12);

  // Attempt 1 is bad, attempt 2 is perfect. Judged alone, attempt 2 would be green.
  const bad = uniform(30, 3, 1);
  const green = uniform(30, 3, 3);
  assert.equal(releaseGate(green, 0.9).passes, true);
  const pooled = poolAttempts([bad, green]);
  assert.equal(pooled.t0.length, 6);
  const decision = gateCommit([bad, green], 0.9);
  assert.equal(decision.passes, false);
  assert.equal(decision.attempts, 2);
  close(decision.riskIfJudgedSeparately, 1 - 0.95 ** 2, 1e-12);
  assert.throws(() => poolAttempts([]), /no attempts/);
});

  test("2. compare.releaseGate prevents 1-run bootstrap collapse and stats rejects invalid integer counts", () => {
    const gate = releaseGate({ t1: [true] }, 0.95);
    expect(gate.rate).toBe(1);
    expect(gate.ci.low).toBeCloseTo(0.2065, 3);
    expect(gate.passes).toBe(false);

    expect(() => binomHalfCdf(1.5, 5)).toThrow(RangeError);
    expect(() => binomHalfCdf(1, -2)).toThrow(RangeError);
    expect(() => mcnemarExact(-1, 4)).toThrow(RangeError);
    expect(() => mcnemarExact(2, 1.2)).toThrow(RangeError);
  });

  it('enforces compare.ts guards on empty tasks, empty runs, noise floor, and poolAttempts', () => {
    expect(() => releaseGate({}, 0.8)).toThrow(/no tasks/);
    expect(() => releaseGate({ t1: [] }, 0.8)).toThrow(/no runs/);
    expect(() => comparePaired({ a: [true] }, { b: [true] })).toThrow(/same tasks/);
    expect(() => aaNoiseFloor([0.9])).toThrow(RangeError);
    expect(() => poolAttempts([])).toThrow(/no attempts/);
  });
