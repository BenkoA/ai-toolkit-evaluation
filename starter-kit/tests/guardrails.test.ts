import { expect, test } from "vitest";
import assert from "node:assert/strict";
import {
  BudgetExceeded,
  InMemorySpendLedger,
  RunBudget,
  canonicalize,
  worstCaseCostUsd,
  type Limits,
} from "../src/guardrails.js";

const LIMITS: Limits = {
  maxCostUsd: 1,
  maxSteps: 20,
  maxMs: 60_000,
  maxRetriesPerTool: 3,
  maxIdenticalCalls: 5,
};
const instant = async () => {};
const fast = { sleep: instant, random: () => 0 };

async function withBudget<T>(
  limits: Limits,
  opts: Parameters<typeof RunBudget.start>[1],
  body: (b: RunBudget) => Promise<T>,
): Promise<T> {
  const b = await RunBudget.start(limits, { ...fast, ...opts });
  try {
    return await body(b);
  } finally {
    b.dispose();
  }
}

test("canonicalize ignores key order, keeps array order", () => {
  assert.equal(canonicalize({ a: 1, b: { c: 2, d: 3 } }), canonicalize({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(canonicalize([1, 2]), canonicalize([2, 1]));
});

test("failing read tool stops within the retry budget", async () => {
  let calls = 0;
  await withBudget(LIMITS, {}, async (b) => {
    await assert.rejects(
      b.toolCall("sync", { id: 1 }, async () => { calls += 1; throw new Error("503"); }, { sideEffect: "read" }),
      (e) => e instanceof BudgetExceeded && e.limit === "maxRetriesPerTool",
    );
    assert.equal(calls, 4); // 1 call + 3 retries
    assert.equal(b.report().status, "stopped");
    assert.equal(b.report().stoppedBy, "maxRetriesPerTool");
  });
});

test("writes are never retried by the budget", async () => {
  let calls = 0;
  await withBudget(LIMITS, {}, async (b) => {
    await assert.rejects(
      b.toolCall("create_order", { sku: "17" }, async () => { calls += 1; throw new Error("timeout"); }, { sideEffect: "write" }),
      /timeout/,
    );
    assert.equal(calls, 1);
    assert.equal(b.report().status, "ok"); // a failed write is not a budget trip
  });
});

test("a loop with changing arguments hits the step cap", async () => {
  await withBudget({ ...LIMITS, maxSteps: 10 }, {}, async (b) => {
    let i = 0;
    await assert.rejects(
      (async () => { for (;;) await b.toolCall("search", { q: i++ }, async () => [], { sideEffect: "read" }); })(),
      (e) => e instanceof BudgetExceeded && e.limit === "maxSteps",
    );
    assert.equal(b.report().usage.toolCalls, 11);
  });
});

test("model turns count toward the step cap", async () => {
  await withBudget({ ...LIMITS, maxSteps: 4 }, {}, async (b) => {
    const turn = () => b.modelCall(0.001, async () => ({ result: "ok", actualCostUsd: 0.001 }));
    await turn();
    await b.toolCall("a", {}, async () => 1, { sideEffect: "read" });
    await turn();
    await b.toolCall("b", {}, async () => 1, { sideEffect: "read" });
    await assert.rejects(turn(), (e) => e instanceof BudgetExceeded && e.limit === "maxSteps");
  });
});

test("identical-call limit ignores argument key order", async () => {
  await withBudget({ ...LIMITS, maxIdenticalCalls: 3, maxRetriesPerTool: 2 }, {}, async (b) => {
    const call = (args: unknown) => b.toolCall("lookup", args, async () => [], { sideEffect: "read" });
    await call({ a: 1, b: 2 });
    await call({ b: 2, a: 1 });
    await call({ a: 1, b: 2 });
    await assert.rejects(call({ b: 2, a: 1 }), (e) => e instanceof BudgetExceeded && e.limit === "maxIdenticalCalls");
  });
});

test("a hung tool is stopped by the wall-clock timer", async () => {
  await withBudget({ ...LIMITS, maxMs: 40 }, {}, async (b) => {
    const started = Date.now();
    await assert.rejects(
      b.toolCall("slow", {}, () => new Promise(() => {}), { sideEffect: "read" }), // never resolves
      (e) => e instanceof BudgetExceeded && e.limit === "maxMs",
    );
    assert.ok(Date.now() - started < 1_000);
    assert.equal(b.signal.aborted, true); // in-flight work can cancel itself
  });
});

test("a hung model call is stopped and charged at worst case", async () => {
  const ledger = new InMemorySpendLedger({ windowMs: 60_000, maxCostUsd: 10, maxRuns: 10 });
  await withBudget({ ...LIMITS, maxMs: 40 }, { ledger, ledgerKey: "acct:1" }, async (b) => {
    await assert.rejects(
      b.modelCall(0.25, () => new Promise(() => {})),
      (e) => e instanceof BudgetExceeded && e.limit === "maxMs",
    );
    assert.equal(ledger.spent("acct:1"), 0.25); // abandoned call may still bill
    assert.equal(b.report().usage.costUsd, 0.25);
  });
});

test("worst-case projection blocks a call BEFORE it runs", async () => {
  await withBudget({ ...LIMITS, maxCostUsd: 1 }, {}, async (b) => {
    await b.modelCall(0.6, async () => ({ result: 1, actualCostUsd: 0.6 }));
    let ran = false;
    await assert.rejects(
      b.modelCall(0.6, async () => { ran = true; return { result: 1, actualCostUsd: 0.6 }; }),
      (e) => e instanceof BudgetExceeded && e.limit === "maxCostUsd",
    );
    assert.equal(ran, false);
    assert.ok(b.report().usage.costUsd <= 1);
  });
});

test("a bad estimate is caught after the call", async () => {
  await withBudget({ ...LIMITS, maxCostUsd: 1 }, {}, async (b) => {
    await assert.rejects(
      b.modelCall(0.1, async () => ({ result: 1, actualCostUsd: 2 })), // estimate was wrong
      (e) => e instanceof BudgetExceeded && e.limit === "maxCostUsd",
    );
  });
});

test("worstCaseCostUsd bounds input plus the full output allowance", () => {
  const usd = worstCaseCostUsd(10_000, 4_000, { inputUsdPerMTok: 3, outputUsdPerMTok: 15 });
  assert.ok(Math.abs(usd - 0.09) < 1e-9);
});

test("a trip is latched: swallowing the error does not reopen the run", async () => {
  await withBudget({ ...LIMITS, maxSteps: 2 }, {}, async (b) => {
    const call = (n: number) => b.toolCall("t", { n }, async () => n, { sideEffect: "read" });
    await call(1);
    await call(2);
    await assert.rejects(call(3), BudgetExceeded);
    // The agent loop catches the error and tries again:
    await assert.rejects(call(4), (e) => e instanceof BudgetExceeded && e.limit === "maxSteps");
    await assert.rejects(
      b.modelCall(0.001, async () => ({ result: 1, actualCostUsd: 0 })),
      (e) => e instanceof BudgetExceeded && e.limit === "maxSteps",
    );
  });
});

test("the ledger caps spend across runs", async () => {
  const ledger = new InMemorySpendLedger({ windowMs: 60_000, maxCostUsd: 1, maxRuns: 100 });
  const run = () =>
    withBudget(LIMITS, { ledger, ledgerKey: "acct:1" }, (b) =>
      b.modelCall(0.4, async () => ({ result: 1, actualCostUsd: 0.4 })),
    );
  await run();
  await run();
  await assert.rejects(run(), (e) => e instanceof BudgetExceeded && e.limit === "maxWindowCostUsd");
});

test("the ledger caps run starts (re-invoking orchestrator)", async () => {
  const ledger = new InMemorySpendLedger({ windowMs: 60_000, maxCostUsd: 100, maxRuns: 2 });
  const start = () => RunBudget.start(LIMITS, { ledger, ledgerKey: "agent:refunds", ...fast });
  (await start()).dispose();
  (await start()).dispose();
  await assert.rejects(start(), (e) => e instanceof BudgetExceeded && e.limit === "maxRunsPerWindow");
});

test("the ledger window rolls over", async () => {
  let t = 0;
  const ledger = new InMemorySpendLedger({ windowMs: 1_000, maxCostUsd: 1, maxRuns: 1 }, () => t);
  (await RunBudget.start(LIMITS, { ledger, ...fast })).dispose();
  await assert.rejects(RunBudget.start(LIMITS, { ledger, ...fast }), BudgetExceeded);
  t = 1_000;
  (await RunBudget.start(LIMITS, { ledger, ...fast })).dispose();
});

test("onTrip fires once, with the report", async () => {
  const trips: string[] = [];
  await withBudget({ ...LIMITS, maxSteps: 1 }, { onTrip: (l) => trips.push(l) }, async (b) => {
    await b.toolCall("t", { n: 1 }, async () => 1, { sideEffect: "read" });
    await assert.rejects(b.toolCall("t", { n: 2 }, async () => 1, { sideEffect: "read" }));
    await assert.rejects(b.toolCall("t", { n: 3 }, async () => 1, { sideEffect: "read" }));
  });
  assert.deepEqual(trips, ["maxSteps"]);
});

test("near-misses are reported before anything trips", async () => {
  await withBudget({ ...LIMITS, maxSteps: 10 }, {}, async (b) => {
    for (let i = 0; i < 9; i++) await b.toolCall("t", { i }, async () => i, { sideEffect: "read" });
    const r = b.report();
    assert.equal(r.status, "ok");
    assert.deepEqual(r.nearMisses, ["maxSteps"]);
  });
});

test("no false alarms: a healthy run trips nothing and reports no near-misses", async () => {
  await withBudget(LIMITS, {}, async (b) => {
    for (let i = 0; i < 3; i++) {
      await b.modelCall(0.01, async () => ({ result: i, actualCostUsd: 0.005 }));
      await b.toolCall("lookup", { i }, async () => i, { sideEffect: "read" });
    }
    const r = b.report();
    assert.equal(r.status, "ok");
    assert.deepEqual(r.nearMisses, []);
    assert.equal(r.usage.steps, 6);
  });
});

test("a read that fails once then succeeds is retried transparently", async () => {
  let calls = 0;
  await withBudget(LIMITS, {}, async (b) => {
    const out = await b.toolCall("get", {}, async () => {
      calls += 1;
      if (calls === 1) throw new Error("blip");
      return "data";
    }, { sideEffect: "read" });
    assert.equal(out, "data");
    assert.deepEqual(b.report().usage.retries, { get: 1 });
  });
});

test("limit configuration is validated", async () => {
  await assert.rejects(RunBudget.start({ ...LIMITS, maxIdenticalCalls: 2, maxRetriesPerTool: 3 }), RangeError);
  await assert.rejects(RunBudget.start({ ...LIMITS, maxMs: 0 }), RangeError);
});

  test("1. guardrails.canonicalize handles shared DAG siblings, genuine cycles, and top-level undefined", () => {
    const shared = { id: 42, tag: "vip" };
    const dag = { a: shared, b: shared, arr: [shared, shared] };
    expect(canonicalize(dag)).toBe(
      '{"a":{"id":42,"tag":"vip"},"arr":[{"id":42,"tag":"vip"},{"id":42,"tag":"vip"}],"b":{"id":42,"tag":"vip"}}',
    );

    const cyclic: Record<string, unknown> = { id: 1 };
    cyclic.self = cyclic;
    expect(canonicalize(cyclic)).toBe('{"id":1,"self":"[circular]"}');

    expect(canonicalize(undefined)).toBe("undefined");
  });
