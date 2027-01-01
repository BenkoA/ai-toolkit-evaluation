import { describe, expect, it } from "vitest";
import {
  evaluateSpanAssertions,
  InMemoryOtelSpanProcessor,
  SpanTree,
} from "../src/otel-spantree.js";
import type { OtelReadableSpanLike } from "../src/otel-spantree.js";

function sampleOtelSpans(): OtelReadableSpanLike[] {
  return [
    {
      name: "agent.run",
      spanContext: () => ({ traceId: "t-123", spanId: "root-1" }),
      startTime: [1700000000, 0],
      endTime: [1700000001, 500_000_000],
      status: { code: 1 },
      attributes: { "gen_ai.agent.name": "coordinator" },
    },
    {
      name: "chat gpt-4o-mini",
      spanContext: () => ({ traceId: "t-123", spanId: "llm-1" }),
      parentSpanId: "root-1",
      startTime: [1700000000, 100_000_000],
      endTime: [1700000000, 600_000_000],
      status: { code: "OK" },
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.agent.name": "coordinator",
        "gen_ai.request.model": "gpt-4o-mini",
        "gen_ai.response.model": "gpt-4o-mini",
        "gen_ai.response.finish_reasons": "tool_use",
        "gen_ai.usage.input_tokens": 120,
        "gen_ai.usage.output_tokens": 30,
        "gen_ai.usage.cost_usd": 0.002,
        "gen_ai.completion": "",
      },
    },
    {
      name: "execute_tool lookup_order",
      spanContext: () => ({ traceId: "t-123", spanId: "tool-1" }),
      parentSpanId: "llm-1",
      startTime: [1700000000, 650_000_000],
      endTime: [1700000000, 950_000_000],
      status: { code: 2, message: "timeout" },
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": "worker",
        "gen_ai.tool.name": "lookup_order",
        "gen_ai.tool.call.id": "call-abc",
        "gen_ai.tool.call.arguments": { id: "ORD-1" },
      },
    },
    {
      name: "chat gpt-4o-mini",
      traceId: "t-123",
      spanId: "llm-2",
      parentSpanId: "root-1",
      startTimeMs: 1700000001000,
      durationMs: 400,
      attributes: {
        "gen_ai.operation.name": "generate_content",
        "gen_ai.request.model": "gpt-4o-mini",
        "gen_ai.response.text": "I hit a timeout looking up ORD-1.",
        "gen_ai.response.finish_reasons": "stop",
        "gen_ai.usage.input_tokens": 180,
        "gen_ai.usage.output_tokens": 20,
      },
    },
  ];
}

describe("InMemoryOtelSpanProcessor & SpanTree", () => {
  it("builds hierarchy, supports queries, descendants, percentiles, and errorSpans", async () => {
    const proc = new InMemoryOtelSpanProcessor();
    for (const s of sampleOtelSpans()) {
      proc.onStart(s);
      proc.onEnd(s);
    }
    await proc.forceFlush();
    await proc.shutdown();
    expect(proc.getSpans()).toHaveLength(4);

    const tree = proc.buildSpanTree();
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]?.spanId).toBe("root-1");
    expect(tree.all()).toHaveLength(4);

    expect(tree.findDescendants("root-1")).toHaveLength(3);
    expect(tree.findDescendants("missing")).toEqual([]);
    expect(tree.findDescendants("root-1", { status: "error" })).toHaveLength(1);

    expect(
      tree.first({
        nameEquals: "agent.run",
        someDescendant: { nameContains: "lookup_order", status: "error" },
      })?.spanId,
    ).toBe("root-1");
    expect(
      tree.any({
        nameEquals: "agent.run",
        noDescendantHas: { nameContains: "lookup_order" },
      }),
    ).toBe(false);
    expect(
      tree.any({
        nameEquals: "chat gpt-4o-mini",
        minDurationMs: 450,
        maxDurationMs: 550,
        attributes: { "gen_ai.operation.name": "chat" },
      }),
    ).toBe(true);

    expect(tree.errorSpans()).toHaveLength(1);
    expect(tree.errorSpans({ nameContains: "chat" })).toEqual([]);
    expect(tree.durationPercentile(50)).toBeGreaterThan(0);
    expect(tree.durationPercentile(95, { nameEquals: "nonexistent" })).toBe(0);

    proc.reset();
    expect(proc.getSpans()).toHaveLength(0);
  });

  it("converts OTel GenAI spans with HrTime into canonical Trace events", () => {
    const trace = new SpanTree(sampleOtelSpans()).toTrace({
      runId: "otel-run-1",
      environment: "staging",
    });
    expect(trace.traceId).toBe("t-123");
    expect(trace.runId).toBe("otel-run-1");
    expect(trace.environment).toBe("staging");
    expect(trace.events).toHaveLength(3);
    expect(trace.events[0]).toMatchObject({ type: "model_turn", finishReason: "tool_use", agentId: "coordinator" });
    expect(trace.events[1]).toMatchObject({
      type: "tool_call",
      tool: "lookup_order",
      callId: "call-abc",
      status: "error",
      agentId: "worker",
    });
    expect(trace.outcome.finalText).toBe("I hit a timeout looking up ORD-1.");
  });
});

describe("evaluateSpanAssertions", () => {
  it("evaluates all 5 assertion kinds (both passing and failing)", () => {
    const tree = new SpanTree(sampleOtelSpans());

    expect(
      evaluateSpanAssertions(tree, [
        { kind: "has_matching_span", query: { nameContains: "lookup_order" }, label: "lookup" },
        { kind: "span_count", min: 4, max: 4 },
        { kind: "span_duration_percentile", percentile: 50, maxMs: 600 },
        { kind: "max_error_spans", value: 1 },
        { kind: "max_model_requests", value: 2 },
      ]),
    ).toEqual([]);

    const problems = evaluateSpanAssertions(tree, [
      { kind: "has_matching_span", query: { nameEquals: "missing.span" }, label: "missing" },
      { kind: "span_count", query: { status: "error" }, min: 2 },
      { kind: "span_count", max: 2 },
      { kind: "span_duration_percentile", percentile: 99, maxMs: 100 },
      { kind: "max_error_spans", value: 0 },
      { kind: "max_model_requests", value: 1 },
    ]);
    expect(problems).toHaveLength(6);
    expect(problems[0]).toContain("has_matching_span (missing)");
    expect(problems[1]).toContain("expected >= 2");
    expect(problems[2]).toContain("expected <= 2");
    expect(problems[3]).toContain("span_duration_percentile(p99)");
    expect(problems[4]).toContain("max_error_spans");
    expect(problems[5]).toContain("max_model_requests");
  });
});
