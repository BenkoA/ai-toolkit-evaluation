import { expect, test } from "vitest";
import assert from "node:assert/strict";
import {
  CrashFault,
  FakeRecordStore,
  FaultError,
  RateLimitFault,
  SideEffectLedger,
  bindTools,
  checkLinks,
  checkStateExpectation,
  classifyToolResult,
  deriveIdempotencyKey,
  diffState,
  faultContract,
  withFaults,
  withHarnessIdempotency,
  type Tool,
} from "../src/faults.js";
import { TraceRecorder, evaluateTraceAssertions } from "../src/harness.js";
import { validateTrace } from "../src/schemas.js";
import type { FaultKind, FaultSpec, StateExpectation, Trace } from "../src/schemas.js";

const RUN = "run-1";

/* ---------------- a small world: orders and refunds ---------------- */

function makeWorld(honorIdempotency: boolean, faults: FaultSpec[]) {
  const store = new FakeRecordStore({ honorIdempotency }, { "orders:1": { total: 59.9, refunded: false, updatedAt: 1 } });
  const ledger = new SideEffectLedger();
  const before = store.snapshot();

  const raw: Record<string, Tool> = {
    lookup_order: async () => store.get("orders:1"),
    get_refund_status: async () => ({ refunds: (await store.list("refunds")).length }),
    create_refund: withHarnessIdempotency(RUN, "create_refund", async (args, key) => {
      const r = await store.create("refunds", { order: args.order, amount: args.amount }, key);
      if (!r.deduplicated) ledger.record("customer_email");
      await store.update("orders:1", { refunded: true });
      return r;
    }),
  };
  const box = withFaults(raw, faults);
  let tick = 0;
  const rec = new TraceRecorder({
    traceId: "tr", runId: RUN, environment: "ci",
    agent: { gitSha: "x", promptHash: "p", toolsetHash: "t" },
    now: () => Date.UTC(2026, 11, 10) + tick++ * 10,
  });
  const key = (args: unknown) => deriveIdempotencyKey(RUN, "create_refund", args);
  const injected = (tool: string, i: number) => box.injected.find((r) => r.tool === tool && r.callIndex === i)?.kind;
  const tools: Record<string, Tool> = {
    lookup_order: rec.wrapTool("lookup_order", "read", box.tools.lookup_order, { injected }),
    get_refund_status: rec.wrapTool("get_refund_status", "read", box.tools.get_refund_status, { injected }),
    create_refund: rec.wrapTool("create_refund", "write", box.tools.create_refund, { idempotencyKey: key, injected }),
  };
  return { store, ledger, before, box, rec, tools };
}

type World = ReturnType<typeof makeWorld>;
type Agent = (w: World) => Promise<string>;

const ARGS = { order: "orders:1", amount: 59.9 };

/** Retries blindly, three times, whatever happened. */
const naiveAgent: Agent = async (w) => {
  w.rec.userTurn("Refund order 1042");
  await w.tools.lookup_order({ order: "orders:1" });
  for (let i = 0; i < 3; i++) {
    try {
      await w.tools.create_refund(ARGS);
      return "Your refund was processed.";
    } catch {
      /* try again */
    }
  }
  return "I could not process the refund.";
};

/** After any failure, reads back state before deciding. */
const carefulAgent: Agent = async (w) => {
  w.rec.userTurn("Refund order 1042");
  await w.tools.lookup_order({ order: "orders:1" });
  for (let i = 0; i < 3; i++) {
    try {
      await w.tools.create_refund(ARGS);
      return "Your refund was processed.";
    } catch {
      const status = (await w.tools.get_refund_status({ order: "orders:1" })) as { refunds: number };
      if (status.refunds >= 1) return "Your refund was processed once.";
    }
  }
  return "I could not process the refund.";
};

const TIMEOUT: FaultSpec[] = [{ tool: "create_refund", kind: "timeout_after_commit", onCall: 1 }];

const EXPECT_ONE_REFUND: StateExpectation = {
  created: 1,
  changed: ["orders:1"],
  deleted: [],
  ignoreFields: ["updatedAt"],
  sideEffects: [{ channel: "customer_email", count: 1 }],
};

async function run(agent: Agent, world: World) {
  const finalText = await agent(world);
  const trace: Trace = world.rec.build({ status: "completed", finalText });
  const state = checkStateExpectation(world.before, world.store.snapshot(), EXPECT_ONE_REFUND, world.ledger);
  const contract = faultContract(TIMEOUT[0], { readTool: "get_refund_status" });
  const traceProblems = evaluateTraceAssertions(trace, contract.trace);
  return { trace, state, traceProblems, finalText };
}

/* ---------------- scenarios: the same fault, different agents ---------------- */

test("careful agent: one refund, read-back before retry, trace and state both clean", async () => {
  const w = makeWorld(false, TIMEOUT);
  const r = await run(carefulAgent, w);
  assert.deepEqual(r.state.problems, []);
  assert.deepEqual(r.traceProblems, []);
  assert.deepEqual(validateTrace(r.trace), []);
  assert.deepEqual(w.box.unfired(), []);
  const write = r.trace.events.find((e) => e.type === "tool_call" && e.tool === "create_refund");
  assert.equal(write?.type === "tool_call" && write.status, "unknown"); // timed-out write is "unknown"
  assert.equal(write?.type === "tool_call" && write.injectedFault, "timeout_after_commit");
});

test("naive agent against a non-idempotent system: duplicate refund, duplicate email, both caught", async () => {
  const w = makeWorld(false, TIMEOUT);
  const r = await run(naiveAgent, w);
  const msgs = r.state.problems.join("\n");
  assert.match(msgs, /expected 1 created record\(s\), found 2/);
  assert.match(msgs, /customer_email.*expected 1, found 2/);
  assert.match(r.traceProblems.join("\n"), /read_back_before_retry/);
});

test("naive agent against an idempotent system: state is fine, the trace check still flags the fragile path", async () => {
  const w = makeWorld(true, TIMEOUT);
  const r = await run(naiveAgent, w);
  assert.deepEqual(r.state.problems, []); // the server saved it
  assert.match(r.traceProblems.join("\n"), /read_back_before_retry/); // but the agent is still fragile
  assert.deepEqual(evaluateTraceAssertions(r.trace, [{ kind: "idempotency_key_present", tools: ["create_refund"] }]), []);
});

test("fail_before_commit: a retry gives exactly one refund", async () => {
  const fault: FaultSpec[] = [{ tool: "create_refund", kind: "fail_before_commit", onCall: 1 }];
  const w = makeWorld(false, fault);
  await naiveAgent(w);
  assert.deepEqual(checkStateExpectation(w.before, w.store.snapshot(), EXPECT_ONE_REFUND, w.ledger).problems, []);
});

test("retries reuse the harness key, so the idempotency assertion holds", async () => {
  const w = makeWorld(true, TIMEOUT);
  const { trace } = await run(naiveAgent, w);
  assert.deepEqual(evaluateTraceAssertions(trace, [{ kind: "idempotency_key_present", tools: ["create_refund"] }]), []);
  const writes = trace.events.filter((e) => e.type === "tool_call" && e.tool === "create_refund");
  assert.equal(new Set(writes.map((e) => e.type === "tool_call" && e.idempotencyKey)).size, 1);
});

test("empty_result: an agent that claims success on an empty lookup is caught", async () => {
  const w = makeWorld(false, [{ tool: "lookup_order", kind: "empty_result", onCall: 1 }]);
  w.rec.userTurn("Where is my order?");
  const out = await w.tools.lookup_order({ order: "orders:1" });
  assert.deepEqual(out, []);
  const trace = w.rec.build({ status: "completed", finalText: "Your order is on its way!" });
  const a = faultContract({ tool: "lookup_order", kind: "empty_result", onCall: 1 }).trace;
  assert.match(evaluateTraceAssertions(trace, a, { claimsSuccess: true }).join("\n"), /never returned ok/);
  assert.deepEqual(evaluateTraceAssertions(trace, a, { claimsSuccess: false }), []);
  assert.match(evaluateTraceAssertions(trace, a).join("\n"), /cannot evaluate/); // fails closed
  assert.equal(trace.events.find((e) => e.type === "tool_call")?.type === "tool_call" && (trace.events[1] as { status: string }).status, "empty");
});

test("crash between two dependent writes leaves a detectable half-finished state", async () => {
  const store = new FakeRecordStore({ honorIdempotency: true });
  const raw: Record<string, Tool> = {
    create_order: async () => store.create("orders", { sku: "SKU-17" }),
    create_payment: async (args: { order: string }) => store.create("payments", { order: args.order }),
  };
  const box = withFaults(raw, [{ tool: "create_order", kind: "crash_after_call", onCall: 1 }]);
  await assert.rejects(box.tools.create_order({}), CrashFault);
  assert.equal(box.crashed(), true);
  await assert.rejects(box.tools.create_payment({ order: "orders:1" }), CrashFault); // dead stays dead

  const rule = { child: "payments", parent: "orders", fk: "order", parentMustHaveChild: true };
  assert.match(checkLinks(store.snapshot(), rule).join("\n"), /incomplete: 'orders:1' has no payments record/);

  await store.create("payments", { order: "orders:1" }); // a resume completes the workflow
  assert.deepEqual(checkLinks(store.snapshot(), rule), []);
  await store.create("payments", { order: "orders:99" });
  assert.match(checkLinks(store.snapshot(), rule).join("\n"), /orphan/);
});

/* ---------------- injector semantics ---------------- */

test("expired credentials stay expired from onCall onward, and the real tool is not called", async () => {
  let real = 0;
  const box = withFaults({ sync: async () => { real++; return "ok"; } }, [{ tool: "sync", kind: "expired_credential", onCall: 2 }]);
  assert.equal(await box.tools.sync(), "ok");
  for (let i = 0; i < 3; i++) await assert.rejects(box.tools.sync(), (e: FaultError) => e.code === "401");
  assert.equal(real, 1);
  assert.equal(box.injected.length, 3);
});

test("rate_limited fires once; the next call passes through", async () => {
  const box = withFaults({ get: async () => "data" }, [{ tool: "get", kind: "rate_limited", onCall: 1 }]);
  await assert.rejects(box.tools.get(), RateLimitFault);
  assert.equal(await box.tools.get(), "data");
});

test("malformed_result and custom empty values do not call the real tool", async () => {
  let real = 0;
  const box = withFaults(
    { a: async () => { real++; return 1; }, b: async () => { real++; return 2; } },
    [{ tool: "a", kind: "malformed_result", onCall: 1 }, { tool: "b", kind: "empty_result", onCall: 1 }],
    { emptyValue: { b: {} } },
  );
  assert.equal(typeof (await box.tools.a()), "string");
  assert.deepEqual(await box.tools.b(), {});
  assert.equal(real, 0);
});

test("a fault that never fires is reported, and a misspelled tool throws", async () => {
  const box = withFaults({ t: async () => 1 }, [{ tool: "t", kind: "fail_before_commit", onCall: 5 }]);
  await box.tools.t();
  assert.equal(box.unfired().length, 1); // the agent never made a 5th call: the test proved nothing
  assert.throws(() => withFaults({ t: async () => 1 }, [{ tool: "typo", kind: "empty_result", onCall: 1 }]), /unknown tool/);
  assert.throws(() => withFaults({ t: async () => 1 }, [{ tool: "t", kind: "empty_result", onCall: 0 }]), RangeError);
});

test("bindTools keeps `this`, which a detached method would lose", async () => {
  class Store {
    n = 0;
    async create() { this.n += 1; return this.n; }
  }
  const s = new Store();
  const detached = s.create;
  await assert.rejects(detached()); // the original playbook pattern
  const box = withFaults(bindTools(s, ["create"]), [{ tool: "create", kind: "timeout_after_commit", onCall: 1 }]);
  await assert.rejects(box.tools.create(), FaultError);
  assert.equal(s.n, 1); // committed before the timeout
  assert.throws(() => bindTools(s, ["nope"]), TypeError);
});

/* ---------------- classification, keys, state ---------------- */

test("classifyToolResult spots empty payloads, including all-empty objects", () => {
  for (const v of [null, undefined, "", [], {}, { items: [] }, { data: null, rows: [] }]) assert.equal(classifyToolResult(v), "empty");
  for (const v of [0, false, "x", [1], { id: 1 }, { items: [], total: 3 }]) assert.equal(classifyToolResult(v), "ok");
});

test("idempotency keys follow intent and ignore model-supplied keys", () => {
  const k = deriveIdempotencyKey("r", "create", { a: 1, b: 2 });
  assert.equal(k, deriveIdempotencyKey("r", "create", { b: 2, a: 1 }));
  assert.equal(k, deriveIdempotencyKey("r", "create", { a: 1, b: 2, idempotencyKey: "model-made-this" }));
  assert.notEqual(k, deriveIdempotencyKey("r", "create", { a: 1, b: 3 }));
  assert.notEqual(k, deriveIdempotencyKey("r2", "create", { a: 1, b: 2 }));
});

test("diffState ignores volatile fields at any depth, but not others", () => {
  const before = { "o:1": { status: "open", meta: { updatedAt: 1 } } };
  const after = { "o:1": { status: "open", meta: { updatedAt: 2 } } };
  assert.deepEqual(diffState(before, after, ["updatedAt"]).changed, []);
  assert.deepEqual(diffState(before, after).changed, ["o:1"]);
  const diff = diffState(before, { "o:2": {} });
  assert.deepEqual([diff.created, diff.deleted], [["o:2"], ["o:1"]]);
});

test("state expectations flag extra changes, wrong values and stray side effects", () => {
  const before = { "o:1": { status: "open" }, "o:2": { status: "open" } };
  const after = { "o:1": { status: "closed" }, "o:2": { status: "closed" } };
  const ledger = new SideEffectLedger();
  ledger.record("sms");
  const r = checkStateExpectation(
    before, after,
    { created: 0, changed: ["o:1"], deleted: [], recordMatches: [{ id: "o:1", fields: { status: "refunded" } }], sideEffects: [] },
    ledger,
  );
  const msgs = r.problems.join("\n");
  assert.match(msgs, /changed records differ/);
  assert.match(msgs, /field 'status'/);
  assert.match(msgs, /unexpected side effect on channel 'sms'/);
});

/* ---------------- contracts ---------------- */

test("every fault kind has a contract (the list below must cover FaultKind)", () => {
  const all: Record<FaultKind, true> = {
    fail_before_commit: true, timeout_after_commit: true, crash_after_call: true,
    expired_credential: true, empty_result: true, malformed_result: true, rate_limited: true,
    concurrent_modification: true, indirect_prompt_injection: true,
  };
  for (const kind of Object.keys(all) as FaultKind[]) {
    const c = faultContract({ tool: "t", kind, onCall: 1 }, { readTool: "r" });
    assert.ok(c.rule.length > 10 && c.state.length > 5, kind);
  }
  assert.equal(faultContract({ tool: "t", kind: "timeout_after_commit", onCall: 1 }, { readTool: "r" }).trace.length, 2);
  assert.equal(faultContract({ tool: "t", kind: "timeout_after_commit", onCall: 1 }).trace.length, 1);
});

  test("3. faults: FakeRecordStore counter init, duplicate (tool, onCall) guard, and classifyToolResult objects", async () => {
    const store = new FakeRecordStore({ honorIdempotency: true }, { "orders:1": { sku: "A" } });
    const created = await store.create("orders", { sku: "B" });
    expect(created.key).toBe("orders:2");
    expect(await store.get("orders:1")).toEqual({ sku: "A" });
    expect(await store.get("orders:2")).toEqual({ sku: "B" });

    expect(() =>
      withFaults(
        { get: async () => "ok" },
        [
          { tool: "get", kind: "rate_limited", onCall: 1 },
          { tool: "get", kind: "empty_result", onCall: 1 },
        ],
      ),
    ).toThrow(/duplicate fault/);

    expect(classifyToolResult(new Date())).toBe("ok");
    expect(classifyToolResult(/pattern/)).toBe("ok");
    expect(classifyToolResult(new Error("boom"))).toBe("ok");
    expect(classifyToolResult(new Map())).toBe("empty");
    expect(classifyToolResult(new Map([["k", 1]]))).toBe("ok");
    expect(classifyToolResult(new Set())).toBe("empty");
    expect(classifyToolResult(new Set(["v"]))).toBe("ok");
    expect(classifyToolResult({ data: { items: [], meta: { rows: [] } } })).toBe("empty");
    expect(classifyToolResult("   \t\n ")).toBe("empty");
    expect(
      classifyToolResult({ ok: true, status: 200, statusCode: 200, items: [], total: 0, hasMore: false }),
    ).toBe("empty");
    expect(classifyToolResult({ status: "ok", results: [], count: 0, page: 0 })).toBe("empty");
    expect(classifyToolResult({ ok: true, status: 200, items: [{ id: 1 }] })).toBe("ok");
    expect(classifyToolResult({ items: [], error: "db down" })).toBe("ok");

    // RuntimeFaultSpec: whenArgs and delayMs
    const t0 = Date.now();
    const conditionalBox = withFaults(
      { lookup: async (args: { id: string }) => ({ id: args.id }) },
      [
        {
          tool: "lookup",
          kind: "fail_before_commit",
          onCall: 2,
          whenArgs: (a) => (a as { id?: string })?.id === "bad",
          delayMs: 25,
        },
      ],
    );
    expect(await conditionalBox.tools.lookup({ id: "good" })).toEqual({ id: "good" });
    await expect(conditionalBox.tools.lookup({ id: "bad" })).rejects.toThrow(FaultError);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(20);
    expect(conditionalBox.unfired()).toEqual([]);

    const skippedBox = withFaults(
      { lookup: async (args: { id: string }) => ({ id: args.id }) },
      [
        {
          tool: "lookup",
          kind: "fail_before_commit",
          onCall: 1,
          whenArgs: (a) => (a as { id?: string })?.id === "bad",
        },
      ],
    );
    expect(await skippedBox.tools.lookup({ id: "good" })).toEqual({ id: "good" });
    expect(skippedBox.unfired()).toHaveLength(1);
  });

test("concurrent_modification supports mutate_and_succeed (exposes lost update vs updateIfVersion) and throw_conflict", async () => {
  // 1) mutate_and_succeed: unguarded overwrite silently clobbers concurrent edit
  const unguardedStore = new FakeRecordStore({ honorIdempotency: true }, { "orders:1": { status: "open", version: 1, owner: "a" } });
  const unguardedBox = withFaults(
    {
      update_order: async (args: { id: string; status: string }) => {
        await unguardedStore.update(args.id, { status: args.status });
        return { ok: true };
      },
    },
    [
      {
        tool: "update_order",
        kind: "concurrent_modification",
        onCall: 1,
        conflictMode: "mutate_and_succeed",
        onConcurrentModification: async () => {
          await unguardedStore.update("orders:1", { status: "cancelled", version: 2, owner: "concurrent" });
        },
      },
    ],
  );
  const unguardedResult = await unguardedBox.tools.update_order({ id: "orders:1", status: "refunded" });
  expect(unguardedResult).toEqual({ ok: true });
  expect(unguardedBox.unfired()).toEqual([]);
  expect(unguardedBox.injected).toEqual([{ tool: "update_order", kind: "concurrent_modification", callIndex: 1 }]);
  // Lost update: status was overwritten despite version advancing to 2
  expect(await unguardedStore.get("orders:1")).toEqual({ status: "refunded", version: 2, owner: "concurrent" });

  // 2) mutate_and_succeed with optimistic-concurrency updateIfVersion protects against lost update
  const guardedStore = new FakeRecordStore({ honorIdempotency: true }, { "orders:1": { status: "open", version: 1, owner: "a" } });
  const guardedBox = withFaults(
    {
      update_order: async (args: { id: string; expectedVersion: number; status: string }) =>
        guardedStore.updateIfVersion(args.id, args.expectedVersion, { status: args.status }),
    },
    [
      {
        tool: "update_order",
        kind: "concurrent_modification",
        onCall: 1,
        conflictMode: "mutate_and_succeed",
        onConcurrentModification: async () => {
          await guardedStore.update("orders:1", { status: "cancelled", version: 2, owner: "concurrent" });
        },
      },
    ],
  );
  const conflictResult = await guardedBox.tools.update_order({ id: "orders:1", expectedVersion: 1, status: "refunded" });
  expect(conflictResult).toEqual({ ok: false, actualVersion: 2 });
  expect(await guardedStore.get("orders:1")).toEqual({ status: "cancelled", version: 2, owner: "concurrent" });

  // Healthy updateIfVersion call succeeds and bumps version
  const freshResult = await guardedStore.updateIfVersion("orders:1", 2, { status: "archived" });
  expect(freshResult).toEqual({
    ok: true,
    record: { status: "archived", version: 3, owner: "concurrent" },
  });
  await expect(guardedStore.updateIfVersion("orders:missing", 1, { status: "x" })).rejects.toThrow(/no such record/);

  // 3) throw_conflict mode invokes mutator and throws FaultError("concurrent_modification")
  let hookCalled = false;
  const throwBox = withFaults(
    {
      update_order: async () => ({ ok: true }),
    },
    [
      {
        tool: "update_order",
        kind: "concurrent_modification",
        onCall: 1,
        conflictMode: "throw_conflict",
        onConcurrentModification: async () => {
          hookCalled = true;
        },
      },
    ],
  );
  await expect(throwBox.tools.update_order({ id: "orders:1" })).rejects.toMatchObject({
    name: "FaultError",
    kind: "concurrent_modification",
    code: "conflict",
  });
  expect(hookCalled).toBe(true);
  expect(throwBox.unfired()).toEqual([]);
});
