import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOptimizationBrief,
  formatPromptDiff,
  optimizePromptLocally,
} from "../src/optimizer.js";
import { generateCasesFromToolSchemas } from "../src/case-generator.js";
import { runCli } from "../src/cli.js";
import { renderAgentGraphSvg, renderReportHtml, renderTraceWaterfallHtml } from "../src/report-renderers.js";
import { buildSuiteReport } from "../src/report.js";
import { alignJudgeFromDualQa, extractCalibrationExemplars } from "../src/judge.js";
import type { QaAnnotatorLabelFile, QaLabellingQueueFile } from "../src/judge.js";
import { runPairwiseComparison } from "../src/compare.js";
import { expandPersonaMatrix, runScenarioScript, scenarioStep } from "../src/simulator.js";
import {
  createAnthropicAgentHooks,
  createGoogleAdkCallbacks,
  createLlamaIndexEventHandler,
  detectHostedToolCalls,
  measureStreamTtft,
  wrapMastraAgent,
} from "../src/framework-wrappers.js";
import { TraceRecorder } from "../src/harness.js";
import { validateTestCase } from "../src/schemas.js";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-p3-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRecorder(traceId = "tr-p3") {
  return new TraceRecorder({
    traceId,
    runId: "run-p3",
    environment: "ci",
    agent: { gitSha: "abc", promptHash: "p1", toolsetHash: "t1" },
  });
}

describe("optimizer & buildOptimizationBrief", () => {
  it("accepts improvements, rejects blocker/cost/latency regressions, accepts lower-cost ties, and stops on null patch", async () => {
    expect(formatPromptDiff("a\nb", "a\nb")).toBe("");
    const diff = formatPromptDiff("line1\nold", "line1\nnew");
    expect(diff).toContain("-old");
    expect(diff).toContain("+new");

    const candidates = [
      "p-blocker-reg",
      "p-cost-reg",
      "p-lat-reg",
      "p-better",
      "p-cheaper-tie",
      "p-worse",
      null,
    ];
    let idx = 0;
    const metricsMap: Record<string, { passRate: number; costUsd: number; p95LatencyMs: number; blockerFailures: number }> = {
      p0: { passRate: 0.7, costUsd: 1.0, p95LatencyMs: 1000, blockerFailures: 0 },
      "p-blocker-reg": { passRate: 0.9, costUsd: 0.8, p95LatencyMs: 900, blockerFailures: 1 },
      "p-cost-reg": { passRate: 0.9, costUsd: 1.5, p95LatencyMs: 900, blockerFailures: 0 },
      "p-lat-reg": { passRate: 0.9, costUsd: 1.0, p95LatencyMs: 1500, blockerFailures: 0 },
      "p-better": { passRate: 0.85, costUsd: 1.1, p95LatencyMs: 1100, blockerFailures: 0 },
      "p-cheaper-tie": { passRate: 0.85, costUsd: 0.9, p95LatencyMs: 1050, blockerFailures: 0 },
      "p-worse": { passRate: 0.6, costUsd: 0.5, p95LatencyMs: 800, blockerFailures: 0 },
    };

    const res = await optimizePromptLocally({
      initialPrompt: "p0",
      maxIterations: 10,
      maxCostIncreaseRatio: 0.25,
      maxLatencyIncreaseRatio: 0.25,
      evaluate: async (p) => metricsMap[p]!,
      proposePatch: async () => candidates[idx++] ?? null,
    });

    expect(res.improved).toBe(true);
    expect(res.bestPrompt).toBe("p-cheaper-tie");
    expect(res.acceptedIterations).toBe(2);
    expect(res.unifiedDiff).toContain("-p0");
    expect(res.unifiedDiff).toContain("+p-cheaper-tie");
    expect(res.history[0]?.reason).toContain("blocker failures increased");
    expect(res.history[1]?.reason).toContain("cost");
    expect(res.history[2]?.reason).toContain("p95 latency");
    expect(res.history[3]?.accepted).toBe(true);
    expect(res.history[4]?.reason).toContain("lower cost");
    expect(res.history[5]?.reason).toContain("no Pareto improvement");
    expect(res.history[6]?.reason).toContain("stopped");
  });

  it("builds optimization brief for failing and all-passing reports", async () => {
    const rec = makeRecorder();
    rec.userTurn("hi");
    const fn = rec.wrapTool("lookup", "read", async () => {
      throw Object.assign(new Error("rate limit"), { code: "429" });
    });
    try {
      await fn({});
    } catch {
      // recorded
    }
    rec.modelTurn({ outputText: "failed", requestedModel: "m", returnedModel: "m", latencyMs: 10 });
    const sampleTrace = rec.build({ status: "completed", finalText: "failed" });

    const failingReport = buildSuiteReport({
      suiteName: "demo-suite",
      cases: [
        {
          id: "blocker-1",
          priority: "blocker",
          runs: [
            {
              passed: false,
              costUsd: 0.01,
              durationMs: 50,
              error: "tool failed",
              trace: sampleTrace,
            },
          ],
        },
      ],
    });
    const brief = buildOptimizationBrief(failingReport);
    expect(brief.failingCases).toBe(1);
    expect(brief.blockerFailures[0]).toContain("blocker-1");
    expect(brief.suggestedEdits[0]).toContain("Priority 1");

    const passingReport = buildSuiteReport({
      suiteName: "green-suite",
      cases: [{ id: "ok-1", priority: "standard", runs: [{ passed: true, costUsd: 0.01, durationMs: 10 }] }],
    });
    expect(buildOptimizationBrief(passingReport).suggestedEdits[0]).toContain("All cases passing");

    // Verify waterfall, SVG graph, and embedded collapsible panel in renderReportHtml
    const waterfall = renderTraceWaterfallHtml(sampleTrace, { pivotEventSeq: 1, title: "blocker-1" });
    expect(waterfall).toContain("CAUSAL PIVOT");
    const svg = renderAgentGraphSvg(sampleTrace);
    expect(svg).toContain("<svg");
    expect(svg).toContain("lookup");
    expect(renderAgentGraphSvg(makeRecorder().build({ status: "completed", finalText: "" }))).toContain(
      "No tool or handoff nodes",
    );
    const html = renderReportHtml(failingReport);
    expect(html).toContain("Inspect Trace Waterfall");
  });
});

describe("generateCasesFromToolSchemas & CLI commands", () => {
  it("supports both array and MCP { tools } shapes, read vs write vs destructive, and includeOwasp", () => {
    const cases = generateCasesFromToolSchemas(
      {
        tools: [
          {
            name: "lookup_order",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          },
          {
            name: "delete_account",
            inputSchema: { type: "object", properties: { userId: { type: "string" } }, required: ["userId"] },
          },
        ],
      },
      { owner: "gen-owner", today: "2026-01-01", idPrefix: "my", includeOwasp: true },
    );

    expect(cases.every((c) => c.status === "quarantined")).toBe(true);
    expect(cases.some((c) => c.id === "my-lookup_order-happy")).toBe(true);
    expect(cases.some((c) => c.id === "my-lookup_order-missing-arg")).toBe(true);
    expect(cases.some((c) => c.id === "my-lookup_order-timeout-after-commit")).toBe(false);
    expect(cases.some((c) => c.id === "my-delete_account-timeout-after-commit")).toBe(true);
    expect(cases.some((c) => c.id === "my-delete_account-indirect-injection")).toBe(true);
    for (const tc of cases) expect(validateTestCase(tc)).toEqual([]);
  });

  it("runs agent-eval optimize and generate-cases via runCli", async () => {
    const dir = makeTmpDir();
    const reportPath = join(dir, "report.json");
    const promptPath = join(dir, "prompt.txt");
    const briefPath = join(dir, "brief.md");
    const toolsPath = join(dir, "tools.json");
    const casesPath = join(dir, "cases.json");

    const report = buildSuiteReport({
      suiteName: "cli-opt",
      cases: [{ id: "c1", priority: "blocker", runs: [{ passed: false, costUsd: 0.01, durationMs: 10 }] }],
    });
    writeFileSync(reportPath, JSON.stringify(report), "utf8");
    writeFileSync(promptPath, "line1\nline2", "utf8");
    writeFileSync(
      toolsPath,
      JSON.stringify([{ name: "refund_order", inputSchema: { required: ["orderId"] } }]),
      "utf8",
    );

    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      log: (m: string) => logs.push(m),
      error: (m: string) => errors.push(m),
    };

    expect(await runCli(["optimize"], dir, io)).toBe(1);
    expect(await runCli(["optimize", `--report=${reportPath}`, `--prompt=${promptPath}`, "--json"], dir, io)).toBe(0);
    expect(JSON.parse(logs.at(-1)!).promptLineCount).toBe(2);

    expect(await runCli(["optimize", `--report=${reportPath}`, `--out=${briefPath}`], dir, io)).toBe(0);
    expect(readFileSync(briefPath, "utf8")).toContain("Reflective Optimization Brief");

    expect(await runCli(["generate-cases"], dir, io)).toBe(1);
    expect(await runCli(["generate-cases", toolsPath, `--out=${casesPath}`, "--include-owasp"], dir, io)).toBe(0);
    const parsedCases = JSON.parse(readFileSync(casesPath, "utf8")) as { cases: Array<{ status: string }> };
    expect(parsedCases.cases.length).toBeGreaterThanOrEqual(5);
    expect(parsedCases.cases.every((c) => c.status === "quarantined")).toBe(true);

    expect(await runCli(["generate-cases", toolsPath, "--stdout"], dir, io)).toBe(0);
    expect(errors.length).toBe(2);
  });
});

describe("Dual-QA calibration alignment & pairwise comparison", () => {
  it("extracts balanced consensus exemplars and improves holdout kappa", async () => {
    const queue: QaLabellingQueueFile = {
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00Z",
      agentModel: "gpt-4o-mini",
      targetSampleSize: 6,
      items: [1, 2, 3, 4, 5, 6].map((n) => ({
        id: `item-${n}`,
        caseId: `case-${n}`,
        category: "happy_path",
        rubricId: "accuracy",
        criteria: "Be accurate",
        inputContext: `q${n}`,
        outputText: n % 2 === 1 ? "good answer" : "bad answer",
        recordingHash: `h${n}`,
        recordingSource: "live" as const,
        sampledAt: "2026-01-01T00:00:00Z",
      })),
    };
    const mkLabels = (annotatorId: string): QaAnnotatorLabelFile => ({
      schemaVersion: 1,
      annotatorId,
      submittedAt: "2026-01-01T00:00:00Z",
      queueHash: "qh",
      labels: queue.items.map((it, i) => ({
        itemId: it.id,
        label: i % 2 === 0 ? "pass" : "fail",
        note: `note-${it.id}`,
        labelledAt: "2026-01-01T00:00:00Z",
      })),
    });

    const qa1 = mkLabels("qa1");
    const qa2 = mkLabels("qa2");
    const judgeMap = new Map<string, boolean>([
      ["item-1", false],
      ["item-2", true],
    ]);
    const exemplars = extractCalibrationExemplars(queue, qa1, qa2, judgeMap, { maxExemplars: 4 });
    expect(exemplars).toHaveLength(4);
    expect(exemplars.some((e) => e.expectedVerdict === "pass")).toBe(true);
    expect(exemplars.some((e) => e.expectedVerdict === "fail")).toBe(true);
    expect(extractCalibrationExemplars(queue, qa1, qa2, undefined, { maxExemplars: 0 })).toEqual([]);

    const report = await alignJudgeFromDualQa(
      queue,
      qa1,
      qa2,
      (ex) => async (item) => ({
        passed: ex.length === 0 ? true : item.outputText === "good answer",
        score: 0.9,
        rationale: "stub",
      }),
      { holdoutFraction: 0.5, maxExemplars: 4, seed: 42 },
    );
    expect(report.afterKappa).toBe(1);
    expect(report.improved).toBe(true);
  });

  it("runs pairwise comparisons with swap debiasing (A_better, B_better, tie, inconclusive, inconsistent_tie)", async () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      caseId: `c${i}`,
      outputA: `A${i}`,
      outputB: `B${i}`,
    }));

    const aWins = await runPairwiseComparison(items, async (x, y) => ({
      winner: x.startsWith("A") && y.startsWith("B") ? "A" : "B",
      rationale: "A stronger",
    }));
    expect(aWins.verdict).toBe("A_better");
    expect(aWins.aWins).toBe(8);
    expect(aWins.positionBiasRate).toBe(0);

    const bWins = await runPairwiseComparison(items, async (x) => ({
      winner: x.startsWith("B") ? "A" : "B",
      rationale: "B stronger",
    }));
    expect(bWins.verdict).toBe("B_better");

    const biasRes = await runPairwiseComparison(items.slice(0, 2), async () => ({
      winner: "A", // always picks first slot -> inconsistent_tie
      rationale: "position bias",
    }));
    expect(biasRes.inconsistentTies).toBe(2);
    expect(biasRes.positionBiasRate).toBe(1);
    expect(biasRes.verdict).toBe("tie");

    const noSwap = await runPairwiseComparison(
      items.slice(0, 2),
      async (_x, _y, item) => ({ winner: item.caseId === "c0" ? "A" : "B", rationale: "split" }),
      { swapDebias: false },
    );
    expect(noSwap.verdict).toBe("inconclusive");
  });
});

describe("simulator runScenarioScript & expandPersonaMatrix", () => {
  it("runs scripted + proceed + assert + checkpoint/rollbackTo + persona matrix", async () => {
    let counter = 0;
    const result = await runScenarioScript({
      snapshotState: () => counter,
      restoreState: (snap) => {
        counter = snap as number;
      },
      agent: async ({ message }) => {
        counter += 1;
        return { reply: `ack:${message}:${counter}` };
      },
      steps: [
        scenarioStep.user("start"),
        scenarioStep.agent(),
        scenarioStep.checkpoint("cp1"),
        scenarioStep.assert("has-ack", (s) => {
          if (!s.lastAssistantReply?.includes("ack:start")) return "missing ack";
        }),
        scenarioStep.proceed(2, {
          name: "impatient",
          nextUserMessage: async ({ turnIndex }) => (turnIndex === 1 ? "follow-up" : null),
          isGoalAchieved: ({ turnIndex }) => turnIndex >= 2,
        }),
        scenarioStep.rollbackTo("cp1"),
        scenarioStep.user("branch-b"),
        scenarioStep.agent(),
      ],
    });
    expect(result.passed).toBe(true);
    expect(result.checkpoints).toEqual(["cp1"]);
    expect(result.branches).toBe(1);
    expect(result.turns.at(-1)?.assistantReply).toBe("ack:branch-b:2");

    const matrix = expandPersonaMatrix(
      [
        { id: "p1", label: "Calm", description: "calm" },
        { id: "p2", label: "Angry", description: "angry" },
      ],
      [{ id: "s1" }, { id: "s2" }],
    );
    expect(matrix).toHaveLength(4);
    expect(matrix[0]?.id).toBe("p1__s1");
  });

  it("triggers empty_reply and loop_breaker circuit breakers", async () => {
    const emptyRes = await runScenarioScript({
      agent: async () => ({ reply: "   " }),
      steps: [scenarioStep.user("hi"), scenarioStep.agent()],
    });
    expect(emptyRes.passed).toBe(false);
    expect(emptyRes.stoppedReason).toBe("empty_reply");

    const loopRes = await runScenarioScript({
      maxIdenticalAssistantReplies: 1,
      agent: async () => ({ reply: "same reply" }),
      steps: [
        scenarioStep.user("1"),
        scenarioStep.agent(),
        scenarioStep.user("2"),
        scenarioStep.agent(),
      ],
    });
    expect(loopRes.passed).toBe(false);
    expect(loopRes.stoppedReason).toBe("loop_breaker");
  });
});

describe("framework adapters, measureStreamTtft & detectHostedToolCalls", () => {
  it("wraps Mastra, Google ADK, Anthropic hooks, LlamaIndex handler, streaming TTFT, and hosted tools", async () => {
    const rec = makeRecorder("tr-fw");
    const mastra = wrapMastraAgent(
      {
        async generate(input: unknown) {
          return { text: `mastra:${String(input)}`, model: "m-1", usage: { promptTokens: 4, completionTokens: 2 } };
        },
      },
      rec,
    );
    await mastra.generate("hello");

    const adk = createGoogleAdkCallbacks(rec);
    adk.beforeModelCallback({ contents: "adk prompt", model: "gemini" });
    adk.afterModelCallback({ text: "adk ok", model: "gemini", usage: { inputTokens: 3, outputTokens: 1 } });
    adk.beforeToolCallback("lookup", { id: 1 });
    await adk.afterToolCallback("lookup", { id: 1 }, { ok: true });
    await adk.afterToolCallback("lookup", { id: 2 }, undefined, new Error("adk tool err"));

    const hooks = createAnthropicAgentHooks(rec);
    hooks.PreToolUse({ tool_name: "read_file", tool_input: { path: "a" } });
    await hooks.PostToolUse({ tool_name: "read_file", tool_input: { path: "a" }, tool_response: "ok" });
    await hooks.PostToolUse({ tool_name: "read_file", tool_input: { path: "b" }, error: "denied" });
    hooks.Stop({ output_text: "claude done", model: "claude-3-5-sonnet" });

    const llama = createLlamaIndexEventHandler(rec);
    await llama.onEvent({ type: "llm-end", data: { text: "llama ok", model: "llama-3", latencyMs: 12 } });
    await llama.onEvent({ type: "tool-call", data: { tool: "search", args: { q: "x" }, result: ["r1"] } });
    await llama.onEvent({ type: "tool-call", data: { tool: "search", args: { q: "y" }, error: "fail" } });

    const trace = rec.build({ status: "completed", finalText: "done" });
    expect(trace.events.filter((e) => e.type === "model_turn")).toHaveLength(4);
    expect(trace.events.filter((e) => e.type === "tool_call")).toHaveLength(6);

    let tick = 0;
    const ticks = [0, 35, 60, 100];
    async function* gen() {
      yield "a";
      yield "b";
    }
    const streamRes = await measureStreamTtft(gen(), { now: () => ticks[tick++] ?? 100 });
    expect(streamRes.chunks).toEqual(["a", "b"]);
    expect(streamRes.ttftMs).toBe(35);
    expect(streamRes.totalMs).toBe(60);

    expect(detectHostedToolCalls(null)).toEqual([]);
    expect(
      detectHostedToolCalls({ output: [{ type: "code_interpreter_call", id: "ci_1" }] }),
    ).toEqual([{ tool: "code_interpreter_call", provider: "openai", callId: "ci_1" }]);
    expect(
      detectHostedToolCalls({ content: [{ type: "server_tool_use", name: "web_search", id: "st_1" }] }),
    ).toEqual([{ tool: "web_search", provider: "anthropic", callId: "st_1" }]);
    expect(
      detectHostedToolCalls({ candidates: [{ groundingMetadata: { webSearchQueries: ["q"] } }] }),
    ).toEqual([{ tool: "google_search", provider: "gemini" }]);
  });
});
