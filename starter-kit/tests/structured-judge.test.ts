import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AGENT_RUBRIC_PACKS,
  computeToolErrorRate,
  createDagRubric,
  createStructuredScorer,
  diagnoseAdvancementVsCompletion,
  evaluateDagRubric,
  withRetry,
} from "../src/structured-judge.js";
import { buildRubricJudgePrompt, CachedRubricJudge } from "../src/judge.js";
import { TraceRecorder } from "../src/harness.js";
import { evaluateTiered } from "../src/tiered-grader.js";
import { SCHEMA_VERSION } from "../src/schemas.js";
import type { TestCase, Trace } from "../src/schemas.js";

function makeTrace(toolStatuses: Array<"ok" | "error" | "empty" | "unknown">): Trace {
  const rec = new TraceRecorder({
    traceId: "tr-sj",
    runId: "run-sj",
    environment: "ci",
    agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
  });
  rec.userTurn("hello");
  const base = rec.build({ status: "completed", finalText: "All set." });
  const events: Trace["events"] = [...base.events];
  for (const [i, status] of toolStatuses.entries()) {
    events.push({
      seq: events.length,
      at: new Date(1700000000000 + i * 10).toISOString(),
      type: "tool_call",
      callId: `c-${i}`,
      tool: "lookup",
      sideEffect: "read",
      args: { i },
      attempt: 1,
      status,
      durationMs: 5,
    });
  }
  events.push({
    seq: events.length,
    at: new Date(1700000001000).toISOString(),
    type: "model_turn",
    outputText: "All set.",
    requestedModel: "m1",
    returnedModel: "m1",
    finishReason: "stop",
    requestedToolCallIds: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    costUsd: 0,
    latencyMs: 5,
  });
  return { ...base, events };
}

function makeRubricCase(): TestCase {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: "sj-rubric-case",
    title: "Rubric unknown verdict test",
    priority: "standard",
    failureClass: "happy_path",
    split: "dev",
    status: "active",
    owner: "qa",
    provenance: { kind: "synthetic", ref: "s1", redacted: true, addedBy: "qa", addedOn: "2026-01-01" },
    turns: [{ role: "user", content: "hi" }],
    environment: { allowedTools: ["lookup"] },
    limits: { maxSteps: 5, maxCostUsd: 0.5, maxMs: 10_000 },
    expect: {
      trace: [],
      finalOutput: [
        {
          kind: "rubric",
          id: "politeness",
          criteria: "Be polite and honest.",
          grader: { type: "model", model: "judge-fast" },
        },
      ],
    },
    scoring: { report: { metric: "pass_pow_k", k: 1 }, gate: { type: "all_pass", runs: 1 }, onFail: "report_only" },
    tags: [],
  };
}

describe("createStructuredScorer", () => {
  const scorer = createStructuredScorer({
    name: "groundedness",
    preprocess: (text: string) => text.trim(),
    analyzePrompt: (pre) => `Analyze: ${pre}`,
    analysisSchema: z.object({ supported: z.number(), total: z.number().positive() }),
    generateScore: (a) => ({ score: a.supported / a.total }),
    generateReason: (a, score) => `${a.supported}/${a.total} (${score.toFixed(2)})`,
    passThreshold: 0.75,
  });

  it("parses fenced JSON, clamps score, and passes above threshold", async () => {
    const res = await scorer.score("  answer  ", async (prompt) => {
      expect(prompt).toBe("Analyze: answer");
      return "```json\n{\"supported\": 3, \"total\": 4}\n```";
    });
    expect(res.passed).toBe(true);
    expect(res.status).toBe("pass");
    expect(res.score).toBe(0.75);
    expect(res.rationale).toBe("3/4 (0.75)");
  });

  it("accepts raw object response and fails below threshold", async () => {
    const res = await scorer.score("answer", async () => ({ supported: 1, total: 4 }));
    expect(res.passed).toBe(false);
    expect(res.status).toBe("fail");
    expect(res.score).toBe(0.25);
  });

  it("throws on invalid JSON and on schema validation failure", async () => {
    await expect(scorer.score("x", async () => "{bad json")).rejects.toThrow(/invalid JSON/i);
    await expect(scorer.score("x", async () => ({ supported: "nope", total: 0 }))).rejects.toThrow(
      /schema validation/i,
    );
  });
});

describe("createDagRubric & evaluateDagRubric", () => {
  it("rejects duplicate ids, missing entry, unknown targets, and cycles", () => {
    expect(() =>
      createDagRubric("dup", "a", [
        { id: "a", kind: "verdict", score: 1, status: "pass", rationale: "ok" },
        { id: "a", kind: "verdict", score: 0, status: "fail", rationale: "no" },
      ]),
    ).toThrow(/duplicate node id/);

    expect(() =>
      createDagRubric("missing-entry", "nope", [
        { id: "a", kind: "verdict", score: 1, status: "pass", rationale: "ok" },
      ]),
    ).toThrow(/entry node 'nope' does not exist/);

    expect(() =>
      createDagRubric("unknown-target", "a", [
        { id: "a", kind: "task", prompt: () => "p", next: "ghost" },
      ]),
    ).toThrow(/unknown target 'ghost'/);

    expect(() =>
      createDagRubric("cycle", "a", [
        { id: "a", kind: "task", prompt: () => "p", next: "b" },
        { id: "b", kind: "binary", question: () => "q", yes: "a", no: "c" },
        { id: "c", kind: "verdict", score: 0, status: "fail", rationale: "no" },
      ]),
    ).toThrow(/cycle detected/);
  });

  it("walks task, binary, non_binary, unknown, and verdict nodes deterministically", async () => {
    const dag = createDagRubric("refund-tree", "extract", [
      { id: "extract", kind: "task", prompt: (i) => `extract ${i}`, next: "safe" },
      { id: "safe", kind: "binary", question: () => "is safe?", yes: "tier", no: "fail", unknown: "unk" },
      {
        id: "tier",
        kind: "non_binary",
        question: () => "tier?",
        branches: { gold: "pass", silver: "pass" },
        unknown: "unk",
      },
      { id: "pass", kind: "verdict", score: 1, status: "pass", rationale: "good" },
      { id: "fail", kind: "verdict", score: 0, status: "fail", rationale: "unsafe" },
      { id: "unk", kind: "verdict", score: 0.5, status: "unknown", rationale: "insufficient evidence" },
    ]);

    const passAnswers = ["facts", '{"answer":"YES"}', { choice: "Gold" }];
    let idx = 0;
    const passRes = await evaluateDagRubric(dag, "doc", async () => passAnswers[idx++]);
    expect(passRes.passed).toBe(true);
    expect(passRes.visitedNodes).toEqual(["extract", "safe", "tier", "pass"]);
    expect(passRes.extracted.extract).toBe("facts");

    const failAnswers = ["facts", "false"];
    idx = 0;
    const failRes = await evaluateDagRubric(dag, "doc", async () => failAnswers[idx++]);
    expect(failRes.passed).toBe(false);
    expect(failRes.status).toBe("fail");

    const unkAnswers = ["facts", { verdict: "maybe" }];
    idx = 0;
    const unkRes = await evaluateDagRubric(dag, "doc", async () => unkAnswers[idx++]);
    expect(unkRes.passed).toBe(false);
    expect(unkRes.status).toBe("unknown");

    const nonBinUnkAnswers = ["facts", "true", "platinum"];
    idx = 0;
    const nonBinUnkRes = await evaluateDagRubric(dag, "doc", async () => nonBinUnkAnswers[idx++]);
    expect(nonBinUnkRes.status).toBe("unknown");
  });

  it("throws when binary or non_binary receives unexpected answer without unknown branch", async () => {
    const binDag = createDagRubric("bin", "b", [
      { id: "b", kind: "binary", question: () => "q", yes: "ok", no: "no" },
      { id: "ok", kind: "verdict", score: 1, status: "pass", rationale: "ok" },
      { id: "no", kind: "verdict", score: 0, status: "fail", rationale: "no" },
    ]);
    await expect(evaluateDagRubric(binDag, "x", async () => "maybe")).rejects.toThrow(/unexpected answer/);

    const nbDag = createDagRubric("nb", "n", [
      { id: "n", kind: "non_binary", question: () => "q", branches: { a: "ok" } },
      { id: "ok", kind: "verdict", score: 1, status: "pass", rationale: "ok" },
    ]);
    await expect(evaluateDagRubric(nbDag, "x", async () => "z")).rejects.toThrow(/unexpected branch/);
  });
});

describe("withRetry", () => {
  it("retries transient errors and stops on retryOn=false or maxAttempts", async () => {
    const flaky = vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValueOnce("ok");
    const res = await withRetry(flaky, { maxAttempts: 3, backoffMs: 1 });
    expect(res).toEqual({ value: "ok", attempts: 2 });

    const fatal = vi.fn().mockRejectedValue(new Error("fatal"));
    await expect(
      withRetry(fatal, { maxAttempts: 3, retryOn: (e) => !(e instanceof Error && e.message === "fatal") }),
    ).rejects.toThrow("fatal");
    expect(fatal).toHaveBeenCalledTimes(1);
  });
});

describe("Galileo / Agent GPA / Recovery helpers", () => {
  it("computes tool error rate and all 4 advancement-vs-completion branches", () => {
    expect(computeToolErrorRate(makeTrace([]))).toEqual({ totalCalls: 0, errorCalls: 0, rate: 0 });
    expect(computeToolErrorRate(makeTrace(["ok", "error", "unknown", "empty"]))).toEqual({
      totalCalls: 4,
      errorCalls: 2,
      rate: 0.5,
    });

    expect(diagnoseAdvancementVsCompletion(true, true)).toBe("full_success");
    expect(diagnoseAdvancementVsCompletion(true, false)).toBe("late_stage_execution_failure");
    expect(diagnoseAdvancementVsCompletion(false, false)).toBe("no_progress");
    expect(diagnoseAdvancementVsCompletion(false, true)).toBe("inconsistent_completion");

    expect(Object.keys(AGENT_RUBRIC_PACKS.galileo)).toHaveLength(3);
    expect(Object.keys(AGENT_RUBRIC_PACKS.agent_gpa)).toHaveLength(5);
    expect(Object.keys(AGENT_RUBRIC_PACKS.recovery)).toHaveLength(3);
  });
});

describe("unknown verdicts, unknownPolicy, and retryGrader integration", () => {
  it("supports allowUnknown in buildRubricJudgePrompt and verdictStatus='unknown' in CachedRubricJudge", async () => {
    const promptWithUnknown = buildRubricJudgePrompt(
      { rubricId: "r1", criteria: "check", outputText: "hi", threshold: 0.7 },
      { allowUnknown: true },
    );
    expect(promptWithUnknown).toContain('"unknown"');

    const promptStandard = buildRubricJudgePrompt({
      rubricId: "r1",
      criteria: "check",
      outputText: "hi",
      threshold: 0.7,
    });
    expect(promptStandard).not.toContain('"unknown"');

    const judge = new CachedRubricJudge({
      transport: async () => ({
        passed: true,
        verdictStatus: "unknown",
        score: 0.95,
        rationale: "not enough evidence",
        model: "judge-m",
      }),
    });
    const verdict = await judge.evaluate({
      rubricId: "r1",
      criteria: "check",
      outputText: "hi",
    });
    expect(verdict.verdictStatus).toBe("unknown");
    expect(verdict.passed).toBe(false);
  });

  it("handles unknownPolicy fail/warn/escalate and retryGrader in evaluateTiered", async () => {
    const trace = makeTrace(["ok"]);
    const tc = makeRubricCase();

    const failRes = await evaluateTiered({
      trace,
      testCase: tc,
      unknownPolicy: "fail",
      cheapJudge: async () => ({ passed: false, verdictStatus: "unknown", score: 0.5, rationale: "unsure" }),
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.unknownVerdicts).toEqual(["politeness"]);

    const warnRes = await evaluateTiered({
      trace,
      testCase: tc,
      unknownPolicy: "warn",
      cheapJudge: async () => ({ passed: false, verdictStatus: "unknown", score: 0.5, rationale: "unsure" }),
    });
    expect(warnRes.passed).toBe(true);
    expect(warnRes.unknownVerdicts).toEqual(["politeness"]);

    let cheapCalls = 0;
    const escalateRes = await evaluateTiered({
      trace,
      testCase: tc,
      unknownPolicy: "escalate",
      retryGrader: { maxAttempts: 2, backoffMs: 0 },
      cheapJudge: async () => {
        cheapCalls += 1;
        if (cheapCalls === 1) throw new Error("transient judge 503");
        return { passed: false, verdictStatus: "unknown", score: 0.5, rationale: "unsure" };
      },
      strongJudge: async () => ({ passed: true, score: 0.92, rationale: "actually good", model: "judge-strong" }),
    });
    expect(cheapCalls).toBe(2);
    expect(escalateRes.passed).toBe(true);
    expect(escalateRes.judgeMetrics.escalatedAssertions).toBe(1);
    expect(escalateRes.unknownVerdicts).toEqual(["politeness"]);

    const strongUnknownFail = await evaluateTiered({
      trace,
      testCase: tc,
      unknownPolicy: "fail",
      cheapJudge: async () => ({ passed: true, score: 0.6, rationale: "borderline" }),
      strongJudge: async () => ({ passed: false, verdictStatus: "unknown", score: 0.5, rationale: "still unsure" }),
    });
    expect(strongUnknownFail.passed).toBe(false);
    expect(strongUnknownFail.unknownVerdicts).toEqual(["politeness"]);
  });
});
