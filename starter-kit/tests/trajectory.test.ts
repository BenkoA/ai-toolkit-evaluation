import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  checkTrajectoryDag,
  computeToolCallF1,
  computeTrajectoryConvergence,
  matchTrajectory,
} from "../src/trajectory.js";
import { evaluateTraceAssertions, TraceRecorder } from "../src/harness.js";
import {
  exportTestCaseJsonSchema,
  exportTraceJsonSchema,
  SCHEMA_VERSION,
  validateTestCase,
} from "../src/schemas.js";
import type { TestCase, Trace } from "../src/schemas.js";

function makeTrace(
  calls: Array<{ tool: string; args?: unknown; status?: "ok" | "error" | "empty" | "unknown" }>,
  ttftValues: number[] = [],
): Trace {
  const rec = new TraceRecorder({
    traceId: "tr-traj",
    runId: "run-1",
    environment: "ci",
    agent: { gitSha: "abc", promptHash: "p1", toolsetHash: "t1" },
  });
  rec.userTurn("do work");
  const events: Trace["events"] = [
    ...rec.build({ status: "completed", finalText: "" }).events,
  ];
  for (const [i, c] of calls.entries()) {
    events.push({
      seq: events.length,
      at: new Date(1700000000000 + i * 10).toISOString(),
      type: "tool_call",
      callId: `call-${i}`,
      tool: c.tool,
      sideEffect: "read",
      args: c.args ?? {},
      attempt: 1,
      status: c.status ?? "ok",
      result: { ok: true },
      durationMs: 10,
    });
  }
  for (const [i, ttftMs] of ttftValues.entries()) {
    events.push({
      seq: events.length,
      at: new Date(1700000001000 + i * 10).toISOString(),
      type: "model_turn",
      outputText: "done",
      requestedModel: "m1",
      returnedModel: "m1",
      finishReason: "stop",
      requestedToolCallIds: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      ttftMs,
      latencyMs: ttftMs + 20,
    });
  }
  return {
    ...rec.build({ status: "completed", finalText: "done" }),
    events,
  };
}

function makeBaseCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: "traj-case-1",
    title: "Trajectory check",
    priority: "standard",
    failureClass: "happy_path",
    split: "dev",
    status: "active",
    owner: "qa",
    provenance: { kind: "synthetic", ref: "spec-1", redacted: true, addedBy: "qa", addedOn: "2026-01-01" },
    turns: [{ role: "user", content: "Look up and update order ORD-1." }],
    environment: { allowedTools: ["lookup_order", "update_order", "notify_user"] },
    limits: { maxSteps: 10, maxCostUsd: 0.5, maxMs: 30_000 },
    expect: { trace: [] },
    scoring: { report: { metric: "pass_pow_k", k: 1 }, gate: { type: "all_pass", runs: 1 }, onFail: "report_only" },
    tags: ["trajectory"],
    ...overrides,
  };
}

describe("matchTrajectory", () => {
  it("supports strict mode for exact sequence and detects length or order mismatches", () => {
    const tr = makeTrace([
      { tool: "lookup_order", args: { id: "1" } },
      { tool: "update_order", args: { id: "1" } },
    ]);
    expect(matchTrajectory(tr, ["lookup_order", "update_order"], { mode: "strict" }).passed).toBe(true);

    const wrongOrder = matchTrajectory(tr, ["update_order", "lookup_order"], { mode: "strict" });
    expect(wrongOrder.passed).toBe(false);
    expect(wrongOrder.reasons.some((r) => r.includes("tool 'lookup_order' != 'update_order'"))).toBe(true);

    const wrongLen = matchTrajectory(tr, ["lookup_order"], { mode: "strict" });
    expect(wrongLen.passed).toBe(false);
    expect(wrongLen.reasons.some((r) => r.includes("strict length mismatch"))).toBe(true);
  });

  it("supports unordered mode (same multiset regardless of order)", () => {
    const tr = makeTrace([{ tool: "b" }, { tool: "a" }]);
    expect(matchTrajectory(tr, ["a", "b"], { mode: "unordered" }).passed).toBe(true);

    const mismatch = matchTrajectory(tr, ["a", "c"], { mode: "unordered" });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.reasons.join(" ")).toContain("missing expected call(s): c");
    expect(mismatch.reasons.join(" ")).toContain("unexpected extra call(s): b");
  });

  it("supports subset mode (every actual call must be allowed by expected)", () => {
    const tr = makeTrace([{ tool: "lookup_order" }]);
    expect(matchTrajectory(tr, ["lookup_order", "notify_user"], { mode: "subset" }).passed).toBe(true);

    const extra = makeTrace([{ tool: "lookup_order" }, { tool: "delete_order" }]);
    const res = matchTrajectory(extra, ["lookup_order"], { mode: "subset" });
    expect(res.passed).toBe(false);
    expect(res.reasons[0]).toContain("delete_order");
  });

  it("supports superset mode (every expected call must appear; extras allowed)", () => {
    const tr = makeTrace([{ tool: "lookup_order" }, { tool: "log_event" }, { tool: "update_order" }]);
    expect(matchTrajectory(tr, ["lookup_order", "update_order"], { mode: "superset" }).passed).toBe(true);

    const missing = matchTrajectory(tr, ["lookup_order", "notify_user"], { mode: "superset" });
    expect(missing.passed).toBe(false);
    expect(missing.reasons[0]).toContain("notify_user");
  });

  it("evaluates argsMode: ignore, strict, subset, superset, schema, and argOverrides", () => {
    const tr = makeTrace([
      { tool: "search", args: { query: "refund", limit: 10, meta: { source: "ui", tags: ["a", "b"] } } },
    ]);

    expect(
      matchTrajectory(tr, [{ tool: "search", args: { query: "other" } }], { mode: "strict", argsMode: "ignore" })
        .passed,
    ).toBe(true);

    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", args: { limit: 10, meta: { tags: ["a", "b"], source: "ui" }, query: "refund" } }],
        { mode: "strict", argsMode: "strict" },
      ).passed,
    ).toBe(true);

    expect(
      matchTrajectory(tr, [{ tool: "search", args: { query: "refund" } }], { mode: "strict", argsMode: "strict" })
        .passed,
    ).toBe(false);

    // subset: expected is subset of actual (including nested arrays/objects)
    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", args: { query: "refund", meta: { tags: ["a"] } } }],
        { mode: "strict", argsMode: "subset" },
      ).passed,
    ).toBe(true);
    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", args: { meta: { tags: ["a", "b", "c"] } } }],
        { mode: "strict", argsMode: "subset" },
      ).passed,
    ).toBe(false);

    // superset: actual must be subset of expected
    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", args: { query: "refund", limit: 10, extra: true, meta: { source: "ui", tags: ["a", "b"] } } }],
        { mode: "strict", argsMode: "superset" },
      ).passed,
    ).toBe(true);
    expect(
      matchTrajectory(tr, [{ tool: "search", args: { query: "refund" } }], { mode: "strict", argsMode: "superset" })
        .passed,
    ).toBe(false);

    // schema: argsSchema, fallback to expected.args subset, and undefined args
    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", argsSchema: z.object({ query: z.string(), limit: z.number().int().positive() }) }],
        { mode: "strict", argsMode: "schema" },
      ).passed,
    ).toBe(true);
    expect(
      matchTrajectory(
        tr,
        [{ tool: "search", argsSchema: z.object({ query: z.number() }) }],
        { mode: "strict", argsMode: "schema" },
      ).passed,
    ).toBe(false);
    expect(
      matchTrajectory(tr, [{ tool: "search", args: { query: "refund" } }], { mode: "strict", argsMode: "schema" })
        .passed,
    ).toBe(true);
    expect(matchTrajectory(tr, [{ tool: "search" }], { mode: "strict", argsMode: "schema" }).passed).toBe(true);
    expect(matchTrajectory(tr, [{ tool: "search" }], { mode: "strict", argsMode: "strict" }).passed).toBe(true);

    // argOverrides
    expect(
      matchTrajectory(tr, [{ tool: "search", args: { minLimit: 5 } }], {
        mode: "strict",
        argsMode: "strict",
        argOverrides: {
          search: (actual, expected) =>
            (actual as { limit: number }).limit >= (expected as { minLimit: number }).minLimit,
        },
      }).passed,
    ).toBe(true);
  });
});

describe("checkTrajectoryDag", () => {
  it("checks mustCallBefore, exclusiveTools, and maxCallsPerTool", () => {
    const good = makeTrace([{ tool: "read" }, { tool: "write" }]);
    expect(
      checkTrajectoryDag(good, {
        mustCallBefore: [["read", "write"], ["opt_a", "opt_b"]],
        exclusiveTools: [["write", "delete"]],
        maxCallsPerTool: { write: 1 },
      }),
    ).toEqual([]);

    const missingBefore = makeTrace([{ tool: "write" }]);
    expect(checkTrajectoryDag(missingBefore, { mustCallBefore: [["read", "write"]] })[0]).toContain(
      "without calling 'read' first",
    );

    const wrongOrder = makeTrace([{ tool: "write" }, { tool: "read" }, { tool: "delete" }, { tool: "write" }]);
    const problems = checkTrajectoryDag(wrongOrder, {
      mustCallBefore: [["read", "write"]],
      exclusiveTools: [["write", "delete"]],
      maxCallsPerTool: { write: 1 },
    });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("called before 'read'");
    expect(problems[1]).toContain("exclusive_tools");
    expect(problems[2]).toContain("max_calls_per_tool");
  });
});

describe("computeToolCallF1", () => {
  it("computes multiset precision, recall, F1, missing, and extra accurately", () => {
    const empty = makeTrace([]);
    expect(computeToolCallF1(empty, [])).toEqual({
      precision: 1,
      recall: 1,
      f1: 1,
      matched: 0,
      missing: [],
      extra: [],
    });
    expect(computeToolCallF1(empty, ["a"]).f1).toBe(0);
    expect(computeToolCallF1(makeTrace([{ tool: "a" }]), []).f1).toBe(0);

    const tr = makeTrace([{ tool: "a" }, { tool: "a" }, { tool: "b" }]);
    const res = computeToolCallF1(tr, ["a", "c"]);
    expect(res.matched).toBe(1);
    expect(res.precision).toBeCloseTo(1 / 3);
    expect(res.recall).toBeCloseTo(0.5);
    expect(res.f1).toBeCloseTo(0.4);
    expect(res.missing).toEqual(["c"]);
    expect(res.extra).toEqual(["a", "b"]);
  });
});

describe("computeTrajectoryConvergence", () => {
  it("handles numeric optimalSteps, tool array Levenshtein, redundancy, and zero edge cases", () => {
    expect(computeTrajectoryConvergence(makeTrace([]), 0)).toMatchObject({
      efficiencyRatio: 1,
      convergenceScore: 1,
      editDistance: null,
      redundantCallCount: 0,
    });
    expect(computeTrajectoryConvergence(makeTrace([]), 2).efficiencyRatio).toBe(0);
    expect(computeTrajectoryConvergence(makeTrace([{ tool: "a" }]), 0).efficiencyRatio).toBe(0);

    const tr = makeTrace([
      { tool: "lookup", args: { id: 1 } },
      { tool: "lookup", args: { id: 1 } },
      { tool: "update", args: { id: 1 } },
      { tool: "verify", args: { id: 1 } },
    ]);
    const numeric = computeTrajectoryConvergence(tr, 2);
    expect(numeric.efficiencyRatio).toBeCloseTo(0.5);
    expect(numeric.convergenceScore).toBeCloseTo(0.5);
    expect(numeric.redundantCallCount).toBe(1);
    expect(numeric.editDistance).toBeNull();

    const arr = computeTrajectoryConvergence(tr, ["lookup", "update", "verify"]);
    expect(arr.editDistance).toBe(1);
    expect(arr.convergenceScore).toBeCloseTo(1 - 1 / 4);
    expect(arr.efficiencyRatio).toBeCloseTo(3 / 4);

    expect(computeTrajectoryConvergence(makeTrace([]), []).convergenceScore).toBe(1);
  });
});

describe("evaluateTraceAssertions (Phase 1-3 variants)", () => {
  it("evaluates trajectory_match, tool_before, tool_call_f1, trajectory_convergence, and max_ttft_ms", () => {
    const tr = makeTrace(
      [
        { tool: "lookup_order", args: { id: "ORD-1" } },
        { tool: "lookup_order", args: { id: "ORD-1" } },
        { tool: "update_order", args: { id: "ORD-1" } },
      ],
      [120, 450],
    );

    const problems = evaluateTraceAssertions(tr, [
      { kind: "trajectory_match", mode: "strict", expected: ["lookup_order", "update_order"] },
      { kind: "tool_before", before: "notify_user", after: "update_order", requireBoth: true },
      { kind: "tool_call_f1", expectedTools: ["lookup_order", "notify_user"], minF1: 0.9, minPrecision: 0.9, minRecall: 0.9 },
      { kind: "trajectory_convergence", optimalSteps: 1, minEfficiency: 0.8, maxRedundantCalls: 0 },
      { kind: "max_ttft_ms", value: 300 },
    ]);

    expect(problems.some((p) => p.startsWith("trajectory_match(strict):"))).toBe(true);
    expect(problems.some((p) => p.includes("required 'notify_user' was never called"))).toBe(true);
    expect(problems.some((p) => p.includes("without calling 'notify_user' first"))).toBe(true);
    expect(problems.some((p) => p.includes("tool_call_f1: F1"))).toBe(true);
    expect(problems.some((p) => p.includes("precision"))).toBe(true);
    expect(problems.some((p) => p.includes("recall"))).toBe(true);
    expect(problems.some((p) => p.includes("efficiency"))).toBe(true);
    expect(problems.some((p) => p.includes("redundant identical call"))).toBe(true);
    expect(problems.some((p) => p.includes("max_ttft_ms"))).toBe(true);

    // Passing case for all 5
    const good = makeTrace([{ tool: "lookup_order" }, { tool: "update_order" }], [100]);
    expect(
      evaluateTraceAssertions(good, [
        { kind: "trajectory_match", mode: "strict", expected: ["lookup_order", "update_order"] },
        { kind: "tool_before", before: "lookup_order", after: "update_order", requireBoth: true },
        { kind: "tool_call_f1", expectedTools: ["lookup_order", "update_order"], minF1: 1, minPrecision: 1, minRecall: 1 },
        { kind: "trajectory_convergence", optimalSteps: 2, minEfficiency: 1, maxRedundantCalls: 0 },
        { kind: "max_ttft_ms", value: 150 },
      ]),
    ).toEqual([]);
  });

  it("checks wrong tool_before ordering", () => {
    const reversed = makeTrace([{ tool: "update_order" }, { tool: "lookup_order" }]);
    const problems = evaluateTraceAssertions(reversed, [
      { kind: "tool_before", before: "lookup_order", after: "update_order" },
    ]);
    expect(problems[0]).toContain("called before 'lookup_order'");
  });
});

describe("validateTestCase & Zod v4 JSON Schema exports", () => {
  it("flags unknown tool names referenced by new trajectory trace assertions", () => {
    const tc = makeBaseCase({
      expect: {
        trace: [
          { kind: "trajectory_match", mode: "strict", expected: ["ghost_tool"] },
          { kind: "tool_before", before: "lookup_order", after: "phantom_write" },
          { kind: "tool_call_f1", expectedTools: ["mystery_tool"], minF1: 0.5 },
        ],
      },
    });
    const problems = validateTestCase(tc);
    expect(problems.some((p) => p.includes("ghost_tool"))).toBe(true);
    expect(problems.some((p) => p.includes("phantom_write"))).toBe(true);
    expect(problems.some((p) => p.includes("mystery_tool"))).toBe(true);
  });

  it("exports valid JSON Schema Draft 2020-12 objects for TestCase and Trace via Zod v4", () => {
    const tcSchema = exportTestCaseJsonSchema();
    const traceSchema = exportTraceJsonSchema();
    expect(tcSchema.title).toBe("TestCase");
    expect(tcSchema.type).toBe("object");
    expect(tcSchema.$id).toContain("test-case.v1.schema.json");
    expect(traceSchema.title).toBe("Trace");
    expect(traceSchema.type).toBe("object");
    expect(traceSchema.$id).toContain("trace.v1.schema.json");
  });
});
