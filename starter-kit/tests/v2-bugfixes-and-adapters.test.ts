import { afterEach, describe, expect, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FakeRecordStore,
  RateLimitFault,
  TraceRecorder,
  agentTraceToTrace,
  assertFollowedTrajectory,
  assertReadBackAfterWrite,
  assertWriteIdempotency,
  binomHalfCdf,
  canonicalize,
  captureAgentFailure,
  classifyToolResult,
  draftCaseFromTrace,
  evaluateTraceAssertions,
  loadCuratedCases,
  curatedCaseToTemplateTrace,
  mcnemarExact,
  redactTrace,
  releaseGate,
  scanForPii,
  scanValueForPii,
  summarizeTrace,
  traceToAgentTrace,
  validateTestCase,
  validateTestCaseWarnings,
  validateTrace,
  withFaults,
  type AgentTrace,
  type RegressionTestCase,
  type TestCase,
  type Tool,
  type Trace,
  type TraceToolCallEvent,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const examplesDir = fileURLToPath(new URL("../test_cases/examples", import.meta.url));
const testCasesDir = fileURLToPath(new URL("../test_cases", import.meta.url));
const loadExample = <T>(f: string): T => JSON.parse(readFileSync(join(examplesDir, f), "utf8"));

describe("v2 bugfix regressions and v1 <-> v2 adapters", () => {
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
  });

  test("4. schemas: validateTestCase has no advisory note pollution and rejects invalid runtime enums/dates", () => {
    const tc = loadExample<TestCase>("refund-timeout-001.testcase.json");
    tc.status = "quarantined";
    tc.scoring.onFail = "block_release";
    expect(validateTestCase(tc)).toEqual([]);
    expect(validateTestCaseWarnings(tc)).toHaveLength(1);

    const badEnum = structuredClone(tc);
    (badEnum as unknown as { priority: string }).priority = "urgent";
    (badEnum as unknown as { split: string }).split = "train";
    const errs = validateTestCase(badEnum).join("\n");
    expect(errs).toMatch(/invalid priority/);
    expect(errs).toMatch(/invalid split/);

    const badTrace = loadExample<Trace>("refund-timeout-001.trace.json");
    badTrace.startedAt = "not-an-iso-date";
    expect(validateTrace(badTrace).join("\n")).toMatch(/not a valid ISO timestamp/);
    expect(Number.isNaN(summarizeTrace(badTrace).durationMs)).toBe(false);
  });

  test("5. harness: modelTurn metadata, read-poll after empty is not a retry, and read_back_before_retry hardening", async () => {
    let nowMs = Date.UTC(2026, 11, 11);
    const rec = new TraceRecorder({
      traceId: "tr_poll",
      runId: "run_poll",
      environment: "ci",
      agent: { gitSha: "sha", promptHash: "ph", toolsetHash: "th" },
      now: () => (nowMs += 25),
    });

    let pollCount = 0;
    const pollJob = rec.wrapTool("poll_job", "read", async () => (++pollCount === 1 ? [] : { ready: true }));
    rec.userTurn("Wait for job");
    rec.modelTurn({
      outputText: "",
      requestedModel: "gemini-2.5-pro",
      returnedModel: "gemini-2.5-pro-002",
      requestedToolCallIds: ["c1"],
      usage: { inputTokens: 450, outputTokens: 35, reasoningTokens: 120 },
      latencyMs: 640,
      costUsd: 0.008,
    });
    await pollJob({ jobId: "j1" });
    await pollJob({ jobId: "j1" });
    rec.modelTurn({ outputText: "Job ready." });

    const pollTrace = rec.build({ status: "completed", finalText: "Job ready." });
    expect(validateTrace(pollTrace)).toEqual([]);
    const summary = summarizeTrace(pollTrace);
    expect(summary.retriesByTool).toEqual({});
    expect(summary.returnedModels).toContain("gemini-2.5-pro-002");

    const firstTurn = pollTrace.events.find((e) => e.type === "model_turn");
    assert.ok(firstTurn && firstTurn.type === "model_turn");
    expect(firstTurn.usage).toEqual({ inputTokens: 450, outputTokens: 35, reasoningTokens: 120 });
    expect(firstTurn.latencyMs).toBe(640);

    // Errored read-back before retry MUST fail read_back_before_retry
    const recErrRead = new TraceRecorder({
      traceId: "tr_err_read",
      runId: "run_err_read",
      environment: "ci",
      agent: { gitSha: "sha", promptHash: "ph", toolsetHash: "th" },
    });
    let writeCalls = 0;
    const writeFn = recErrRead.wrapTool(
      "create_refund",
      "write",
      async () => {
        if (++writeCalls === 1) throw Object.assign(new Error("timeout"), { name: "FaultError" });
        return { id: "rf_1" };
      },
      { idempotencyKey: () => "idem_1" },
    );
    // Simulate unknown write -> errored read-back -> retry write
    const baseTrace = loadExample<Trace>("refund-timeout-001.trace.json");
    const unconfirmedWriteTrace: Trace = {
      ...baseTrace,
      events: baseTrace.events.slice(0, 6), // ends right after unknown create_refund (c3), no get_refund_status!
    };
    const unconfirmedProblems = evaluateTraceAssertions(
      unconfirmedWriteTrace,
      [{ kind: "read_back_before_retry", writeTool: "create_refund", readTool: "get_refund_status" }],
      { claimsSuccess: true },
    );
    expect(unconfirmedProblems.join("\n")).toMatch(/read_back_before_retry/);

    // Also test errored read-back between unknown write and retry write
    const erroredReadBetween: Trace = {
      ...baseTrace,
      events: [
        baseTrace.events[0],
        { ...(baseTrace.events[5] as TraceToolCallEvent), seq: 1, callId: "c1" }, // unknown create_refund
        {
          seq: 2,
          at: "2026-12-10T09:00:05.000Z",
          type: "tool_call",
          callId: "c2",
          tool: "get_refund_status",
          sideEffect: "read",
          args: { orderId: 1042 },
          attempt: 1,
          status: "error",
          error: { code: "500", message: "db down" },
          durationMs: 20,
        },
        {
          ...(baseTrace.events[5] as TraceToolCallEvent),
          seq: 3,
          callId: "c3",
          attempt: 2,
          retryOf: "c1",
          status: "ok",
          error: undefined,
          result: { refundId: "rf_1" },
        },
      ],
    };
    expect(validateTrace(erroredReadBetween)).toEqual([]);
    expect(
      evaluateTraceAssertions(erroredReadBetween, [
        { kind: "read_back_before_retry", writeTool: "create_refund", readTool: "get_refund_status" },
      ]).join("\n"),
    ).toMatch(/read_back_before_retry/);
    void writeFn;
  });

  test("6. pipeline: modern secret/key redaction, draftCaseFromTrace + withFaults replay cursor sync, and captureAgentFailure redaction", async () => {
    const t = loadExample<Trace>("refund-timeout-001.trace.json");
    t.environment = "production";
    t.redaction = { applied: false, ruleset: "none" };
    t.events = [
      {
        seq: 0,
        at: "2026-12-10T09:00:00.000Z",
        type: "user_turn",
        content: "Keys: sk_live_1234567890abcdef1234 and ghp_abcdefghijklmnopqrstuvwxyz1234",
      },
      {
        seq: 1,
        at: "2026-12-10T09:00:01.000Z",
        type: "tool_call",
        callId: "c1",
        tool: "lookup_order",
        sideEffect: "read",
        args: {
          orderId: 1042,
          inputTokens: 500,
          clientSecret: "cs_super_secret",
          "x-api-key": "raw-header-key",
        },
        attempt: 1,
        status: "error",
        error: { code: "429", message: "rate limited" },
        durationMs: 10,
        injectedFault: "rate_limited",
      },
      {
        seq: 2,
        at: "2026-12-10T09:00:02.000Z",
        type: "tool_call",
        callId: "c2",
        tool: "lookup_order",
        sideEffect: "read",
        args: { orderId: 1042 },
        attempt: 2,
        retryOf: "c1",
        status: "ok",
        result: { id: 1042, total: 59.9 },
        durationMs: 15,
      },
    ];
    t.outcome = { status: "completed", finalText: "Order 1042 found." };

    const { trace: clean } = redactTrace(t);
    expect(scanForPii(clean)).toEqual([]);
    assert.ok(clean.events[0].type === "user_turn");
    expect(clean.events[0].content).toContain("<SECRET_1>");
    expect(clean.events[0].content).toContain("<SECRET_2>");
    assert.ok(clean.events[1].type === "tool_call");
    const redactedArgs = clean.events[1].args as Record<string, unknown>;
    expect(redactedArgs.clientSecret).toBe("[REDACTED:clientsecret]");
    expect(redactedArgs["x-api-key"]).toBe("[REDACTED:x-api-key]");
    expect(redactedArgs.orderId).toBe(1042);
    expect(redactedArgs.inputTokens).toBe(500);

    // Draft and replay through withFaults: call 1 throws RateLimitFault, call 2 returns ok result!
    const { testCase } = draftCaseFromTrace(clean, {
      id: "rate-limit-replay-001",
      title: "Rate limited lookup retries cleanly",
      owner: "eng",
      failureClass: "fault_recovery",
      today: "2026-12-11",
    });
    const stubDef = testCase.environment.toolStubs!.find((s) => s.tool === "lookup_order")!;
    expect(stubDef.responses).toHaveLength(1);
    expect(stubDef.responses[0].status).toBe("ok");

    let cursor = 0;
    const stubTools: Record<string, Tool> = {
      lookup_order: async () => {
        const resp = stubDef.responses[Math.min(cursor++, stubDef.responses.length - 1)];
        if (resp.status === "error") throw new Error(resp.error?.message ?? "err");
        return resp.result;
      },
    };
    const replayBox = withFaults(stubTools, testCase.environment.faults ?? []);
    await assert.rejects(replayBox.tools.lookup_order({ orderId: 1042 }), RateLimitFault);
    expect(await replayBox.tools.lookup_order({ orderId: 1042 })).toEqual({ id: 1042, total: 59.9 });

    // captureAgentFailure redacts PII and secrets on disk by default
    const outDir = mkdtempSync(join(tmpdir(), "capture-redact-"));
    tempDirs.push(outDir);
    const dirtyV1: AgentTrace = {
      traceId: "prod-leak-1",
      input: "Email alice@company.org with sk_live_1234567890abcdef1234",
      finalReply: "Sent to alice@company.org",
      claimsSuccess: true,
      totalSteps: 2,
      toolCalls: [
        {
          name: "send_mail",
          args: { to: "alice@company.org", apiKey: "top-secret-key" },
          status: "ok",
        },
      ],
      modelTurns: [{ step: 1, finishReason: "stop", outputText: "Sent to alice@company.org" }],
    };
    const { filePath } = captureAgentFailure(dirtyV1, "Leaked alice@company.org", outDir);
    const savedRaw = readFileSync(filePath, "utf8");
    expect(savedRaw).not.toContain("alice@company.org");
    expect(savedRaw).not.toContain("sk_live_1234567890abcdef1234");
    expect(savedRaw).not.toContain("top-secret-key");
  });

  test("7. adapters: round-trip agentTraceToTrace <-> traceToAgentTrace and scanForPii passes across starter-kit/test_cases", () => {
    const v2Example = loadExample<Trace>("refund-timeout-001.trace.json");
    const v1Converted = traceToAgentTrace(v2Example, { claimsSuccess: true });

    // v1 assertions work directly on converted v2 trace
    assertFollowedTrajectory(v1Converted, ["lookup_order", "create_refund", "get_refund_status"]);
    assertReadBackAfterWrite(v1Converted, "create_refund", "get_refund_status");
    assertWriteIdempotency(v1Converted, ["create_refund"]);

    const roundTrippedV2 = agentTraceToTrace(v1Converted);
    expect(validateTrace(roundTrippedV2)).toEqual([]);
    expect(roundTrippedV2.traceId).toBe(v2Example.traceId);
    expect(roundTrippedV2.outcome.finalText).toBe(v2Example.outcome.finalText);
    const roundTrippedV1 = traceToAgentTrace(roundTrippedV2, { claimsSuccess: true });
    expect(roundTrippedV1.toolCalls.map((c) => c.name)).toEqual(v1Converted.toolCalls.map((c) => c.name));
    expect(roundTrippedV1.input).toBe(v1Converted.input);

    // Scan every file in starter-kit/test_cases (recursively) for PII leaks
    const walkFiles = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const full = join(dir, entry);
        return statSync(full).isDirectory() ? walkFiles(full) : [full];
      });

    const files = walkFiles(testCasesDir);
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) {
      if (file.endsWith(".trace.json")) {
        const trace = JSON.parse(readFileSync(file, "utf8")) as Trace;
        expect(scanForPii(trace)).toEqual([]);
      } else if (file.endsWith(".testcase.json")) {
        const tc = JSON.parse(readFileSync(file, "utf8")) as TestCase;
        const syntheticTrace: Trace = {
          schemaVersion: 1,
          traceId: tc.id,
          runId: "pii-scan",
          environment: "ci",
          startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:00:01.000Z",
          agent: { gitSha: "scan", promptHash: "scan", toolsetHash: "scan" },
          redaction: { applied: true, ruleset: "pii-v1" },
          events: tc.turns.map((u, seq) => ({
            seq,
            at: "2026-01-01T00:00:00.000Z",
            type: "user_turn" as const,
            content: u.content,
          })),
          outcome: { status: "completed", finalText: JSON.stringify(tc.environment.toolStubs ?? []) },
        };
        expect(scanForPii(syntheticTrace)).toEqual([]);
      } else if (file.endsWith(".frozen.json")) {
        const frozen = JSON.parse(readFileSync(file, "utf8")) as unknown;
        expect(scanValueForPii(frozen)).toEqual([]);
      } else if (file.endsWith(".json")) {
        const reg = JSON.parse(readFileSync(file, "utf8")) as RegressionTestCase;
        expect(scanForPii(agentTraceToTrace(reg.trace))).toEqual([]);
      } else if (file.endsWith(".md") || file.endsWith(".csv")) {
        for (const c of loadCuratedCases(file)) {
          expect(scanForPii(agentTraceToTrace(curatedCaseToTemplateTrace(c)))).toEqual([]);
        }
      }
    }
  });
});
