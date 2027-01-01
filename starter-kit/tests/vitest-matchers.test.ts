import { describe, expect, it } from "vitest";
import {
  agentEvalMatchers,
  createEvalHarness,
  registerAgentEvalMatchers,
} from "../src/vitest-matchers.js";
import type { AgentEvalMatchers } from "../src/vitest-matchers.js";
import { FaultInjector } from "../src/faults.js";
import { TraceRecorder } from "../src/harness.js";
import { CachedRubricJudge } from "../src/judge.js";
import { SCHEMA_VERSION } from "../src/schemas.js";
import type { TestCase, Trace } from "../src/schemas.js";

declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface Assertion<R extends void | Promise<void> = void, T = unknown>
    extends AgentEvalMatchers<R> {}
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface AsymmetricMatchersContaining extends AgentEvalMatchers {}
}

registerAgentEvalMatchers(expect);

function sampleTrace(opts: { errorCall?: boolean; placeholder?: boolean; tokens?: number } = {}): Trace {
  const rec = new TraceRecorder({
    traceId: "tr-m",
    runId: "run-m",
    environment: "ci",
    agent: { gitSha: "g", promptHash: "p", toolsetHash: "t" },
  });
  rec.userTurn("Check order");
  const base = rec.build({ status: "completed", finalText: "Order ORD-1 confirmed." });
  const events: Trace["events"] = [
    ...base.events,
    {
      seq: 1,
      at: new Date(1700000000000).toISOString(),
      type: "tool_call",
      callId: "c1",
      tool: "lookup_order",
      sideEffect: "read",
      args: { orderId: opts.placeholder ? "TBD" : "ORD-1" },
      attempt: 1,
      status: opts.errorCall ? "error" : "ok",
      result: opts.errorCall ? undefined : { orderId: "ORD-1" },
      durationMs: 25,
    },
    {
      seq: 2,
      at: new Date(1700000000050).toISOString(),
      type: "tool_call",
      callId: "c2",
      tool: "reply_order",
      sideEffect: "write",
      args: { orderId: "ORD-1" },
      attempt: 1,
      status: "ok",
      result: { sent: true },
      durationMs: 15,
    },
    {
      seq: 3,
      at: new Date(1700000000100).toISOString(),
      type: "model_turn",
      outputText: "Order ORD-1 confirmed.",
      requestedModel: "m1",
      returnedModel: "m1",
      finishReason: "stop",
      requestedToolCallIds: [],
      usage: { inputTokens: opts.tokens ?? 50, outputTokens: 25 },
      costUsd: 0.01,
      latencyMs: 30,
    },
  ];
  return { ...base, events };
}

describe("agentEvalMatchers & registerAgentEvalMatchers", () => {
  it("supports toMatchTrajectory, toCallToolBefore, and toCallTool (pass & fail messages)", () => {
    const tr = sampleTrace();
    expect(tr).toMatchTrajectory(["lookup_order", "reply_order"], { mode: "strict" });
    expect(tr).toCallToolBefore("lookup_order", "reply_order", true);
    expect(tr).toCallTool("lookup_order", { min: 1, max: 1 });

    const trajPass = agentEvalMatchers.toMatchTrajectory(tr, ["lookup_order", "reply_order"], { mode: "strict" });
    expect(trajPass.pass).toBe(true);
    expect(trajPass.message()).toContain("NOT to match trajectory");

    const trajFail = agentEvalMatchers.toMatchTrajectory(tr, ["reply_order"], { mode: "strict" });
    expect(trajFail.pass).toBe(false);
    expect(trajFail.message()).toContain("Trajectory match (strict) failed");

    expect(agentEvalMatchers.toCallToolBefore(tr, "reply_order", "lookup_order").pass).toBe(false);
    expect(agentEvalMatchers.toCallTool(tr, "missing_tool").pass).toBe(false);
  });

  it("supports toHaveNoSilentFailures and toHaveNoPlaceholderArgs", () => {
    const clean = sampleTrace();
    expect(clean).toHaveNoSilentFailures(["lookup_order"], { claimsSuccess: true });
    expect(clean).toHaveNoPlaceholderArgs();

    const bad = sampleTrace({ placeholder: true });
    const res = agentEvalMatchers.toHaveNoPlaceholderArgs(bad, { tools: ["lookup_order"] });
    expect(res.pass).toBe(false);
    expect(res.message()).toContain("no_placeholder_args failed");
  });

  it("supports toStayWithinBudget for steps, cost, tokens, latency, toolCalls, and errorCalls", () => {
    const tr = sampleTrace({ errorCall: true, tokens: 200 });
    expect(
      agentEvalMatchers.toStayWithinBudget(tr, {
        maxSteps: 10,
        maxCostUsd: 1,
        maxTokens: 500,
        maxLatencyMs: 10_000,
        maxToolCalls: 5,
        maxErrorCalls: 1,
      }).pass,
    ).toBe(true);

    const fail = agentEvalMatchers.toStayWithinBudget(tr, {
      maxSteps: 0,
      maxCostUsd: 0.001,
      maxTokens: 10,
      maxLatencyMs: -1,
      maxToolCalls: 1,
      maxErrorCalls: 0,
    });
    expect(fail.pass).toBe(false);
    const msg = fail.message();
    expect(msg).toContain("maxSteps");
    expect(msg).toContain("maxCostUsd");
    expect(msg).toContain("maxTokens");
    expect(msg).toContain("maxToolCalls");
    expect(msg).toContain("maxErrorCalls");
  });

  it("supports toMatchStateExpectation", () => {
    const before = { "1": { status: "open" } };
    const after = { "1": { status: "refunded" } };
    expect(after).toMatchStateExpectation({ created: 0, changed: ["1"], deleted: [] }, before);
    expect(
      agentEvalMatchers.toMatchStateExpectation(after, { created: 1, changed: [], deleted: [] }, before).pass,
    ).toBe(false);
  });

  it("supports toSatisfyRubric with both function judges and CachedRubricJudge", async () => {
    const tr = sampleTrace();
    const fnPass = await agentEvalMatchers.toSatisfyRubric(
      tr,
      { id: "r-fn", criteria: "Clear reply" },
      async (out) => ({ passed: out.includes("ORD-1"), score: 0.95, rationale: "mentioned id" }),
    );
    expect(fnPass.pass).toBe(true);
    expect(fnPass.message()).toContain("NOT to satisfy rubric");

    const fnFail = await agentEvalMatchers.toSatisfyRubric(
      "bad output",
      { id: "r-fn", criteria: "Clear reply" },
      async () => ({ passed: false, score: 0.2, rationale: "missing details" }),
    );
    expect(fnFail.pass).toBe(false);
    expect(fnFail.message()).toContain("missing details");

    const cachedJudge = new CachedRubricJudge({
      transport: async () => ({ passed: true, score: 0.9, rationale: "good", model: "j1" }),
    });
    await expect(tr).toSatisfyRubric({ id: "r-cached", criteria: "Accurate", threshold: 0.7 }, cachedJudge);
  });
});

describe("createEvalHarness", () => {
  it("binds recorder, optional budgetLimits, faultInjector, and testCase evaluation", async () => {
    const injector = new FaultInjector([{ tool: "lookup", kind: "empty_result", onCall: 1 }]);
    const tc: TestCase = {
      schemaVersion: SCHEMA_VERSION,
      id: "h-case",
      title: "Harness test",
      priority: "standard",
      failureClass: "happy_path",
      split: "dev",
      status: "active",
      owner: "qa",
      provenance: { kind: "synthetic", ref: "s", redacted: true, addedBy: "qa", addedOn: "2026-01-01" },
      turns: [{ role: "user", content: "go" }],
      environment: { allowedTools: ["lookup"] },
      limits: { maxSteps: 5, maxCostUsd: 0.5, maxMs: 10_000 },
      expect: { trace: [{ kind: "tool_called", tool: "lookup", min: 1 }] },
      scoring: { report: { metric: "pass_pow_k", k: 1 }, gate: { type: "all_pass", runs: 1 }, onFail: "report_only" },
      tags: [],
    };

    const harness = createEvalHarness<{ id: string }>({
      budgetLimits: {
        maxSteps: 5,
        maxCostUsd: 0.5,
        maxMs: 10_000,
        maxRetriesPerTool: 2,
        maxIdenticalCalls: 3,
      },
      faultInjector: injector,
      async runAgent({ input, recorder, faults, budget }) {
        expect(faults).toBe(injector);
        expect(budget).toBeDefined();
        recorder.userTurn(input.id);
        const fn = recorder.wrapTool("lookup", "read", async () => ({ id: input.id }));
        await fn({ id: input.id });
        recorder.modelTurn({ outputText: "ok", requestedModel: "m", returnedModel: "m" });
        return { outputText: "ok" };
      },
    });

    const result = await harness.run({ id: "ORD-1" }, { testCase: tc });
    expect(result.passed).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.trace.outcome.finalText).toBe("ok");

    // Also supports returning a prebuilt Trace directly with no testCase
    const rawHarness = createEvalHarness<string>({
      async runAgent({ recorder }) {
        recorder.userTurn("hi");
        return recorder.build({ status: "completed", finalText: "raw" });
      },
    });
    const rawRes = await rawHarness.run("hi");
    expect(rawRes.passed).toBe(true);
    expect(rawRes.trace.outcome.finalText).toBe("raw");
  });
});
