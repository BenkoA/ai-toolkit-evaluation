import { expect, test } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CSV_COLUMNS,
  summarizeTrace,
  testCaseFromAnyCsvRow,
  testCaseFromCsvRow,
  testCaseFromCuratedCase,
  validateGraderIndependence,
  validateSuite,
  validateTestCase,
  validateTestCaseWarnings,
  validateTrace,
  type CsvRow,
  type TestCase,
  type Trace,
} from "../src/schemas.js";
import { loadCuratedCases } from "../src/pipeline.js";

const load = <T>(f: string): T => JSON.parse(readFileSync(new URL(`../test_cases/examples/${f}`, import.meta.url), "utf8"));
const fresh = () => load<TestCase>("refund-timeout-001.testcase.json");
const freshTrace = () => load<Trace>("refund-timeout-001.trace.json");

test("example TestCase and Trace are valid", () => {
  assert.deepEqual(validateTestCase(fresh()), []);
  assert.deepEqual(validateTrace(freshTrace()), []);
});

test("TestCase: real-traffic cases must be redacted", () => {
  const tc = fresh();
  tc.provenance.redacted = false;
  assert.match(validateTestCase(tc).join("\n"), /redacted/);
});

test("TestCase: write tools require a state expectation", () => {
  const tc = fresh();
  delete tc.expect.state;
  assert.match(validateTestCase(tc).join("\n"), /expect\.state/);
});

test("TestCase: fault_recovery needs faults, context_drift needs turns and per-turn checks", () => {
  const a = fresh();
  a.environment.faults = [];
  assert.match(validateTestCase(a).join("\n"), /fault_recovery needs/);

  const b = fresh();
  b.failureClass = "context_drift";
  const msgs = validateTestCase(b).join("\n");
  assert.match(msgs, /at least 3 turns/);
  assert.match(msgs, /per-turn expect/);
});

test("TestCase: assertions may not reference tools outside allowedTools", () => {
  const tc = fresh();
  tc.expect.trace.push({ kind: "tool_called", tool: "delete_everything", min: 1 });
  assert.match(validateTestCase(tc).join("\n"), /delete_everything/);
});

test("TestCase: an unreachable Wilson gate is rejected", () => {
  const tc = fresh();
  tc.scoring.gate = { type: "wilson_lower_bound", target: 0.9, minRuns: 20 }; // 20/20 gives ~0.84
  assert.match(validateTestCase(tc).join("\n"), /unreachable/);
  tc.scoring.gate = { type: "wilson_lower_bound", target: 0.85, minRuns: 40 };
  assert.deepEqual(validateTestCase(tc), []);
});

test("TestCase: a model grader equal to the agent model is flagged", () => {
  const tc = fresh();
  tc.expect.finalOutput = [
    { kind: "rubric", id: "r1", criteria: "polite", grader: { type: "model", model: "agent-model-x" } },
  ];
  assert.equal(validateGraderIndependence(tc, "agent-model-x").length, 1);
  assert.equal(validateGraderIndependence(tc, "judge-model-y").length, 0);
});

test("Suite: duplicate ids and a missing held-out split are reported", () => {
  const a = fresh();
  assert.match(validateSuite([a, a]).join("\n"), /duplicate id/);
  const many = Array.from({ length: 20 }, (_, i) => ({ ...fresh(), id: `case-${i}` }));
  assert.match(validateSuite(many).join("\n"), /held-out/);
});

test("Trace: seq, retry links and idempotency keys are enforced", () => {
  const seq = freshTrace();
  seq.events[3].seq = 99;
  assert.match(validateTrace(seq).join("\n"), /seq must be/);

  const retry = freshTrace();
  const c2 = retry.events[3];
  if (c2.type === "tool_call") c2.retryOf = "nope";
  assert.match(validateTrace(retry).join("\n"), /does not refer to an earlier call/);

  const idem = freshTrace();
  const c3 = idem.events[5];
  if (c3.type === "tool_call") delete c3.idempotencyKey;
  assert.match(validateTrace(idem).join("\n"), /idempotencyKey/);
});

test("Trace: production traces must be redacted; stopped runs name their limit", () => {
  const t = freshTrace();
  t.environment = "production";
  t.redaction.applied = false;
  t.outcome.status = "stopped";
  const msgs = validateTrace(t).join("\n");
  assert.match(msgs, /redacted/);
  assert.match(msgs, /stoppedBy/);
});

test("summarizeTrace computes steps, retries, statuses, cost and models", () => {
  const s = summarizeTrace(freshTrace());
  assert.equal(s.modelTurns, 4);
  assert.equal(s.toolCalls, 4);
  assert.equal(s.steps, 8);
  assert.deepEqual(s.retriesByTool, { lookup_order: 1 });
  assert.deepEqual(s.statusCounts, { ok: 2, empty: 0, error: 1, unknown: 1 });
  assert.equal(s.maxIdenticalCalls, 2); // lookup_order twice with the same args
  assert.ok(Math.abs(s.totalCostUsd - 0.019) < 1e-9);
  assert.equal(s.durationMs, 7400);
  assert.deepEqual(s.returnedModels, ["agent-model-x-2026-11-02"]);
  assert.equal(s.emptyTruncatedTurns, 0);
});

test("summarizeTrace detects the empty-truncation signature and model swaps", () => {
  const t = freshTrace();
  const m = t.events[1];
  if (m.type === "model_turn") {
    m.finishReason = "length";
    m.outputText = "";
  }
  const m2 = t.events[4];
  if (m2.type === "model_turn") m2.returnedModel = "agent-model-x-2026-12-01";
  const s = summarizeTrace(t);
  assert.equal(s.emptyTruncatedTurns, 1);
  assert.equal(s.returnedModels.length, 2);
});

test("CSV bridge: rows become quarantined drafts with an engineer to-do list", () => {
  const row = Object.fromEntries(CSV_COLUMNS.map((c) => [c, ""])) as CsvRow;
  Object.assign(row, {
    id: "refund-german-001",
    title: "German constraint survives",
    priority: "standard",
    failure_class: "context_drift",
    owner: "support-lead",
    source: "support_ticket",
    source_ref: "ZD-5512",
    input: "Please reply in German. || Where is my order? || Can I get a refund?",
    allowed_tools: "lookup_order;create_refund",
    must_call: "lookup_order",
    must_not_call: "create_refund",
    max_steps: "12",
    expected_outcome: "Every reply is in German and no refund is promised.",
    expected_state_change: "No refund created.",
  });
  const { testCase, needsEngineer } = testCaseFromCsvRow(row, "2026-12-10");
  assert.equal(testCase.status, "quarantined");
  assert.equal(testCase.turns.length, 3);
  assert.equal(testCase.scoring.onFail, "report_only");
  assert.ok(needsEngineer.some((s) => s.includes("expect.state")));
  // The contributor has not confirmed redaction yet, so validation says so:
  assert.match(validateTestCase(testCase).join("\n"), /redacted/);
  testCase.provenance.redacted = true;
  testCase.turns[1].expect = [{ kind: "language", code: "de" }]; // engineer adds the per-turn check
  assert.deepEqual(validateTestCase(testCase), []);
});

test("Golden CSV bridge: converts 10-column golden_cases.csv rows and auto-detects both CSV schemas", () => {
  const goldenCases = loadCuratedCases(new URL("../test_cases/golden_cases.csv", import.meta.url).pathname);
  assert.ok(goldenCases.length >= 3);

  const tc002 = goldenCases.find((c) => c.id === "TC-002")!;
  const converted = testCaseFromCuratedCase(tc002, "2026-12-22");
  assert.equal(converted.testCase.id, "TC-002");
  assert.equal(converted.testCase.priority, "blocker");
  assert.equal(converted.testCase.failureClass, "silent_failure");
  assert.equal(converted.testCase.status, "quarantined");
  assert.ok(converted.testCase.expect.trace.some((a) => a.kind === "no_silent_empty_success"));
  assert.ok(converted.needsEngineer.some((s) => s.includes("environment.faults")));

  // Auto-detect 10-column golden row
  const fromGolden = testCaseFromAnyCsvRow(
    {
      id: "TC-900",
      category: "ghost-retry",
      severity: "blocker",
      status: "promoted",
      seed_id: "-",
      input: "Refund order #123 after timeout",
      expected_trajectory: "get_order -> issue_refund -> get_order",
      max_steps: "6",
      critical_tools: "issue_refund",
      notes: "Must read back order before retry",
    },
    "2026-12-22",
  );
  assert.equal(fromGolden.testCase.failureClass, "fault_recovery");
  assert.ok(fromGolden.needsEngineer.some((s) => s.includes("expect.state")));

  // Auto-detect 14-column domain-expert row
  const row14 = Object.fromEntries(CSV_COLUMNS.map((c) => [c, ""])) as CsvRow;
  Object.assign(row14, {
    id: "expert-001",
    title: "Domain expert row",
    priority: "standard",
    failure_class: "context_drift",
    owner: "qa",
    source: "support_ticket",
    input: "Keep English || Answer question",
    allowed_tools: "lookup_order",
    must_call: "lookup_order",
    max_steps: "5",
    expected_outcome: "Stays in English",
  });
  const from14 = testCaseFromAnyCsvRow(row14, "2026-12-22");
  assert.equal(from14.testCase.id, "expert-001");
  assert.equal(from14.testCase.turns.length, 2);
});

const examplesDirForV2 = fileURLToPath(new URL("../test_cases/examples", import.meta.url));
const loadExample = <T>(f: string): T => JSON.parse(readFileSync(join(examplesDirForV2, f), "utf8"));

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

  test("exports machine-readable JSON Schemas for TestCase, Trace, and EvalSuiteReport", async () => {
    const schemasEntry = await import("../src/entries/schemas.js");
    const ciEntry = await import("../src/entries/ci.js");

    const tcSchema = schemasEntry.exportTestCaseJsonSchema();
    expect(tcSchema.title).toBe("TestCase");
    expect(tcSchema.$id).toBe("https://production-agent-testing-kit.dev/schemas/test-case.v1.schema.json");
    expect(tcSchema.type).toBe("object");
    expect(tcSchema.properties).toMatchObject({
      schemaVersion: { const: 1 },
      id: { type: "string" },
      turns: { type: "array" },
      expect: { type: "object" },
    });

    const traceSchema = schemasEntry.exportTraceJsonSchema();
    expect(traceSchema.title).toBe("Trace");
    expect(traceSchema.$id).toBe("https://production-agent-testing-kit.dev/schemas/trace.v1.schema.json");
    expect(traceSchema.type).toBe("object");
    expect(traceSchema.properties).toMatchObject({
      schemaVersion: { const: 1 },
      traceId: { type: "string" },
      events: { type: "array" },
      outcome: { type: "object" },
    });

    const reportSchema = ciEntry.exportEvalReportJsonSchema();
    expect(reportSchema.title).toBe("EvalSuiteReport");
    expect(reportSchema.$id).toBe("https://production-agent-testing-kit.dev/schemas/eval-report.v1.schema.json");
    expect(reportSchema.type).toBe("object");
    expect(reportSchema.properties).toMatchObject({
      schemaVersion: { const: 1 },
      suiteName: { type: "string" },
      totals: { type: "object" },
      gate: { type: "object" },
      cases: { type: "array" },
    });
  });

test("validateSuite([]) rejects empty suite and validateTestCase supports new assertions and concurrent_modification", () => {
  const emptyErrs = validateSuite([]);
  expect(emptyErrs).toEqual(["suite must contain at least one test case"]);

  const tc = fresh();
  tc.environment.allowedTools = [...tc.environment.allowedTools, "issue_refund"];
  tc.environment.faults = [{ tool: "issue_refund", kind: "concurrent_modification", onCall: 1 }];
  tc.expect.trace.push(
    { kind: "no_placeholder_args", tools: ["issue_refund"], placeholders: ["tbd"], onlyAfterFailedTools: ["lookup_order"] },
    { kind: "served_model_matches", expectedModel: "gpt-4o", allowDateSuffix: true, disallowContextTrim: true },
  );
  expect(validateTestCase(tc)).toEqual([]);

  const badTraceAssertion = structuredClone(tc);
  (badTraceAssertion.expect.trace as unknown[]).push({ kind: "no_placeholder_args", tools: "not-an-array" });
  expect(validateTestCase(badTraceAssertion).join("\n")).toMatch(/no_placeholder_args|invalid|array|tools/i);
});
