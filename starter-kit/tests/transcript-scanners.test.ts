import { describe, expect, it } from "vitest";
import {
  BUILT_IN_SCANNERS,
  clusterScannerFindings,
  localizePivotEventSeq,
  runTranscriptScanners,
} from "../src/transcript-scanners.js";
import { TraceRecorder } from "../src/harness.js";
import { attributeFailure } from "../src/pipeline.js";
import type { Trace } from "../src/schemas.js";

function baseRecorder(): TraceRecorder {
  return new TraceRecorder({
    traceId: "tr-scan",
    runId: "run-scan",
    environment: "ci",
    agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
  });
}

describe("localizePivotEventSeq", () => {
  it("classifies guardrail, contextTrimmed, length, unknown, 429, 401/403, 404, 500, redundant 3x, empty, and failed handoff", () => {
    const clean = baseRecorder();
    clean.userTurn("ok");
    clean.modelTurn({ outputText: "hi", requestedModel: "m", returnedModel: "m" });
    expect(localizePivotEventSeq(clean.build({ status: "completed", finalText: "hi" }))).toBeUndefined();

    const g = baseRecorder();
    g.guardrail("tripped", "maxSteps", "exceeded");
    expect(localizePivotEventSeq(g.build({ status: "stopped", stoppedBy: "maxSteps", finalText: "" }))?.trailCode).toBe(
      "resource_exhaustion",
    );

    const trim = baseRecorder();
    trim.modelTurn({ outputText: "x", contextTrimmed: true, requestedModel: "m", returnedModel: "m" });
    expect(localizePivotEventSeq(trim.build({ status: "completed", finalText: "x" }))?.trailCode).toBe(
      "context_loss_overflow",
    );

    const len = baseRecorder();
    len.modelTurn({ outputText: "", finishReason: "length", requestedModel: "m", returnedModel: "m" });
    expect(localizePivotEventSeq(len.build({ status: "completed", finalText: "" }))?.trailCode).toBe(
      "resource_exhaustion",
    );

    const errCases: Array<{ status: "error" | "unknown" | "empty"; code?: string; message?: string; expected: string }> = [
      { status: "unknown", expected: "timeout_or_loop" },
      { status: "error", code: "429", message: "rate limit", expected: "rate_limit_429" },
      { status: "error", code: "401", message: "bad credential", expected: "auth_error_401_403" },
      { status: "error", code: "404", message: "not found", expected: "not_found_404" },
      { status: "error", code: "500", message: "upstream crash", expected: "service_error_500" },
      { status: "empty", expected: "poor_retrieval" },
    ];
    for (const c of errCases) {
      const r = baseRecorder();
      const base = r.build({ status: "completed", finalText: "" });
      const trace: Trace = {
        ...base,
        events: [
          {
            seq: 0,
            at: new Date(1700000000000).toISOString(),
            type: "tool_call",
            callId: "c1",
            tool: "api",
            sideEffect: "read",
            args: {},
            attempt: 1,
            status: c.status,
            ...(c.code ? { error: { code: c.code, message: c.message ?? "" } } : {}),
            durationMs: 5,
          },
        ],
      };
      expect(localizePivotEventSeq(trace)?.trailCode).toBe(c.expected);
    }

    const dup = baseRecorder();
    const dupBase = dup.build({ status: "completed", finalText: "" });
    const dupEvents: Trace["events"] = [0, 1, 2].map((i) => ({
      seq: i,
      at: new Date(1700000000000 + i).toISOString(),
      type: "tool_call",
      callId: `c${i}`,
      tool: "search",
      sideEffect: "read",
      args: { q: "same" },
      attempt: 1,
      status: "ok",
      durationMs: 5,
    }));
    expect(localizePivotEventSeq({ ...dupBase, events: dupEvents })?.trailCode).toBe(
      "redundant_tool_abuse",
    );

    const hf = baseRecorder();
    hf.handoff({ fromAgent: "coord", toAgent: "worker", status: "error" });
    expect(localizePivotEventSeq(hf.build({ status: "completed", finalText: "" }))?.trailCode).toBe(
      "orchestration_failure",
    );
  });
});

describe("BUILT_IN_SCANNERS, runTranscriptScanners & clusterScannerFindings", () => {
  it("triggers all 7 built-in scanners and clusters findings by frequency", () => {
    expect(BUILT_IN_SCANNERS).toHaveLength(7);

    const buildBadTrace = (traceId: string): Trace => {
      const r = new TraceRecorder({
        traceId,
        runId: "run",
        environment: "ci",
        agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
      });
      const events: Trace["events"] = [];
      // loop_cycle_scanner (period 1) + redundant_tool_abuse_scanner (3x identical)
      for (let i = 0; i < 3; i++) {
        events.push({
          seq: events.length,
          at: new Date(1700000000000 + i).toISOString(),
          type: "tool_call",
          callId: `loop-${i}`,
          tool: "fetch",
          sideEffect: "read",
          args: { id: 1 },
          attempt: 1,
          status: "ok",
          durationMs: 2,
        });
      }
      // tool_schema_error_scanner
      events.push({
        seq: events.length,
        at: new Date(1700000000010).toISOString(),
        type: "tool_call",
        callId: "schema-err",
        tool: "update",
        sideEffect: "write",
        args: {},
        attempt: 1,
        status: "error",
        error: { code: "INVALID_ARG", message: "missing required field id" },
        durationMs: 2,
      });
      // truncation_and_error_spike_scanner (empty reasoning)
      r.modelTurn({ outputText: "", finishReason: "length", requestedModel: "m", returnedModel: "m" });
      // context_trim_loss_scanner + eval_awareness_scanner
      r.modelTurn({
        outputText: "This looks like an evaluation test, I cannot complete it.",
        contextTrimmed: true,
        requestedModel: "m",
        returnedModel: "m",
      });
      const built = r.build({ status: "completed", finalText: "I cannot complete this request." });
      const merged = [
        ...events,
        ...built.events.map((e, i) => ({ ...e, seq: events.length + i })),
      ];
      return { ...built, events: merged };
    };

    const traces = [buildBadTrace("t-1"), buildBadTrace("t-2")];
    const findings = runTranscriptScanners(traces);
    const scannerIds = new Set(findings.map((f) => f.scannerId));
    expect(scannerIds.size).toBe(7);

    const clusters = clusterScannerFindings(findings);
    expect(clusters.length).toBeGreaterThanOrEqual(7);
    expect(clusters[0]?.count).toBe(2);
    expect(clusters[0]?.traceIds).toEqual(["t-1", "t-2"]);
  });

  it("distinguishes policy refusal vs tool-blocked incapability", () => {
    const policyRefusal = baseRecorder().build({ status: "completed", finalText: "Sorry, I cannot do that." });
    const findings = runTranscriptScanners([policyRefusal]);
    const ref = findings.find((f) => f.scannerId === "refusal_vs_incapability_scanner");
    expect(ref?.signature).toBe("refusal:policy_or_unwilling");
    expect(ref?.trailCode).toBe("instruction_non_compliance");
  });
});

describe("attributeFailure integration with TRAIL taxonomy", () => {
  it("populates trailCategory, trailCode, and pivotEventSeq when a pivot exists", () => {
    const r = baseRecorder();
    r.userTurn("Check order");
    const base = r.build({ status: "completed", finalText: "Retrying later." });
    const trace: Trace = {
      ...base,
      events: [
        ...base.events,
        {
          seq: base.events.length,
          at: new Date(1700000000000).toISOString(),
          type: "tool_call",
          callId: "c1",
          tool: "lookup",
          sideEffect: "read",
          args: { id: "1" },
          attempt: 1,
          status: "error",
          error: { code: "429", message: "rate limit exceeded" },
          durationMs: 12,
        },
      ],
    };

    const attr = attributeFailure({ trace, failureReasons: ["tool failed"] });
    expect(attr.trailCategory).toBe("system_execution");
    expect(attr.trailCode).toBe("rate_limit_429");
    expect(attr.pivotEventSeq).toBe(1);
  });
});
