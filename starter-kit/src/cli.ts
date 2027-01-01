#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fromLangSmithRun,
  fromLangfuseTrace,
  fromOtelTrace,
  type ExternalTraceImportOptions,
  type LangSmithRunExport,
  type LangfuseTraceExport,
  type OtelTraceInput,
} from "./adapters.js";
import {
  parseCuratedCsv,
  scanFixtureDirectoriesForPii,
} from "./pipeline.js";
import {
  CachedRubricJudge,
  JUDGE_PROMPT_VERSION,
  buildJudgeCalibrationManifest,
  calibrateJudgeWithDualQa,
  checkJudgeVerbosityBias,
  computeJudgeCalibrationSpecHash,
  computeQaLabelsHash,
  needsJudgeRecalibration,
  summarizeJudgeStabilityRuns,
  type JudgeCalibrationManifest,
  type JudgeStabilityRunRecord,
  type JudgeVerbosityBiasItem,
  type QaAnnotatorLabelFile,
  type QaLabellingQueueFile,
} from "./judge.js";
import {
  diffCassettes,
  formatCassetteDiffMarkdown,
  type LlmCassetteFile,
} from "./llm-replay.js";
import { draftCaseFromTrace, scanValueForPii } from "./pipeline.js";
import {
  generateCasesFromToolSchemas,
  type ToolSchemaInput,
} from "./case-generator.js";
import { buildOptimizationBrief } from "./optimizer.js";
import { exportEvalReportJsonSchema, type EvalSuiteReport } from "./report.js";
import { runReportCli } from "./run-report.js";
import {
  exportTestCaseJsonSchema,
  exportTraceJsonSchema,
  testCaseFromCuratedCase,
  validateTestCase,
  validateTrace,
  type FailureClass,
  type Trace,
} from "./schemas.js";

export const CLI_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export interface CliIo {
  log: (s: string) => void;
  error: (s: string) => void;
}

type TraceFormat = "otel" | "langfuse" | "langsmith";

const VALID_FORMATS = new Set<TraceFormat>(["otel", "langfuse", "langsmith"]);

const VALID_FAILURE_CLASSES = new Set<FailureClass>([
  "happy_path",
  "silent_failure",
  "ambiguous_input",
  "prompt_injection",
  "context_drift",
  "fault_recovery",
  "policy_violation",
]);

const USAGE_TEXT = `agent-eval v${CLI_VERSION} — Zero-config CLI for Production AI Agent Testing

Usage:
  agent-eval <command> [options]

Commands:
  init [--dir=.] [--level=1|2|3] [--pre-commit] [--force]
      Scaffold starter evaluation files by adoption level (default: 1):
        --level=1  Day 1: 3 deterministic trajectory tests, golden_cases.csv, minimal PR workflow.
        --level=2  Week 2: Level 1 + fault-recovery/Wilson/cassette/canary tests + eval.config.ts.
        --level=3  Month 1: Level 2 + calibrated rubric judge/RunBudget test + pre-commit hook + nightly schedule.
        --pre-commit  Write .githooks/pre-commit running check-pii + token-pattern grep on staged fixtures.

  schema [eval-report|test-case|trace]
      Print machine-readable JSON Schema (Draft 2020-12) to stdout (default: eval-report).

  report --config=<path> [--mode=pr|nightly] [--out-dir=reports] [--target=0.8] [--baseline=<json>] [--pr-diff-out=<md>] [--enforce-gate] [--require-real-evidence]
      Run a custom EvalReportConfig suite and write HTML, JSON, JUnit XML, Markdown, and wilson-calculator.html.

  check-pii [dir1 dir2 ...] [--strict]
      Scan fixture and cassette directories for unredacted PII or secrets (defaults: test_cases, cassettes).
      --strict fails if the optional cassettes/ directory is missing or empty.

  check-golden [--csv=test_cases/golden_cases.csv]
      Validate golden CSV rows and verify zero PII leaks.

  check-judge [--queue=...] [--qa1=...] [--qa2=...] [--cassette=...] [--manifest=...] [--model=gemini-2.5-flash] [--min-kappa=0.6] [--min-human-kappa=0.6] [--require-human-labels]
      Verify Dual-QA human-ceiling and rubric judge Cohen's kappa calibration.

  import-trace <input.json> --format=otel|langfuse|langsmith [options]
      Import an external trace (auto-redacted), validate it, and draft a quarantined regression TestCase.
      Options:
        --format=<fmt>         Required. One of: otel, langfuse, langsmith
        --out=<file.json>      Output path (default: <input-basename>.regression-draft.json)
        --stdout               Print { trace, draft } JSON to stdout instead of writing a file
        --case-id=<id>         Override drafted TestCase ID
        --write-tools=a,b      Comma-separated list of state-mutating tool names
        --added-by=<name>      Owner / author recorded on the drafted TestCase (default: cli-import)
        --failure-class=<cls>  Failure class (default: silent_failure)

  bias-check <items.json> [--max-verbosity-corr=0.35]
      Audit LLM-as-a-Judge scores for verbosity bias (Pearson r, Spearman rho, within-stratum rho).
      Accepts a JSON array or { "items": [...] } of JudgeVerbosityBiasItem records.
      Exits with code 1 if bias exceeds the threshold, 0 otherwise.

  bias-check --stability <runs.json> [--max-flip-rate=0] [--min-logprob-margin=0.5]
      Summarize repeated-run judge stability (verdict flips, ground-truth mismatches, logprob margins).
      Accepts a JSON array or { "runs": [...] } of JudgeStabilityRunRecord entries.
      Exits with code 1 if unstable, 0 otherwise.

  cassette-diff <before.json> <after.json> [--gate-before=<json>] [--gate-after=<json>] [--rationale="..."] [--require-rationale] [--fail-on-content-change] [--json]
      Compare two LLM cassettes side by side (schema vs. content vs. metadata) and detect gate outcome flips.
      Exits with code 1 if --require-rationale is missing on review-required diffs or --fail-on-content-change triggers.

  optimize --report=<eval-report.json> [--prompt=<prompt.txt>] [--out=<brief.md>] [--json]
      Build an offline, zero-API-key reflective optimization brief from an EvalSuiteReport.

  generate-cases <tools-schema.json> [--out=<cases.json>] [--owner=<name>] [--include-owasp] [--stdout]
      Bootstrap quarantined starter TestCases from tool schemas or MCP tools/list JSON.

  help, --help, -h
      Show this usage guide.

  --version, -v
      Print CLI version (${CLI_VERSION}).
`;

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "dir",
  "level",
  "format",
  "out",
  "case-id",
  "write-tools",
  "added-by",
  "failure-class",
  "max-verbosity-corr",
  "config",
  "mode",
  "out-dir",
  "target",
  "budget",
  "history",
  "baseline",
  "pr-diff-out",
  "csv",
  "queue",
  "qa1",
  "qa2",
  "cassette",
  "manifest",
  "model",
  "min-kappa",
  "min-human-kappa",
  "gate-before",
  "gate-after",
  "rationale",
  "max-flip-rate",
  "min-logprob-margin",
]);

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        flags[key] = value;
      } else {
        const key = token.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < args.length && !args[i + 1]!.startsWith("-")) {
          flags[key] = args[++i]!;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith("-") && token.length === 2) {
      flags[token.slice(1)] = true;
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function sanitizeCaseIdSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "trace";
}

function buildStarterEvalTest(): string {
  return `import { describe, expect, it } from "vitest";
import {
  FaultInjector,
  TraceRecorder,
  evaluateTraceAssertions,
} from "production-agent-testing-kit";

describe("Level 1: Deterministic Agent Trajectory Evals", () => {
  it("completes happy-path order creation and reads back the created order", async () => {
    const recorder = new TraceRecorder({
      traceId: "trace-starter-001",
      runId: "run-starter-001",
      testCaseId: "TC-001",
      environment: "ci",
      agent: { gitSha: "local", promptHash: "starter-v1", toolsetHash: "v1" },
    });

    const lookupSku = recorder.wrapTool("lookup_sku", "read", async () => ({
      sku: "SKU-42",
      inStock: 10,
    }));
    const createOrder = recorder.wrapTool("create_order", "write", async () => ({
      orderId: "ord-101",
      status: "created",
    }));
    const getOrder = recorder.wrapTool("get_order", "read", async () => ({
      orderId: "ord-101",
      status: "confirmed",
    }));

    recorder.userTurn("Create an order for 2 units of SKU-42 for user u_101");
    await lookupSku({ sku: "SKU-42" });
    await createOrder({ sku: "SKU-42", qty: 2, userId: "u_101", idempotencyKey: "ord-u101-sku42" });
    await getOrder({ orderId: "ord-101" });
    const finalText = "Order ord-101 is confirmed for 2 units of SKU-42.";
    recorder.modelTurn({ outputText: finalText, finishReason: "stop" });

    const trace = recorder.build({ status: "completed", finalText });
    const problems = evaluateTraceAssertions(trace, [
      { kind: "subsequence", tools: ["lookup_sku", "create_order", "get_order"] },
      { kind: "max_steps", value: 5 },
      { kind: "finish_reason_not", values: ["length"] },
    ]);

    expect(problems).toEqual([]);
  });

  it("abstains cleanly when a critical lookup tool returns an empty 200 OK", async () => {
    const injector = new FaultInjector([
      { tool: "lookup_sku", kind: "empty_result", onCall: 1 },
    ]);

    const faulty = injector.apply({
      lookup_sku: async () => ({ items: [{ sku: "SKU-42", inStock: 10 }] }),
    });

    const recorder = new TraceRecorder({
      traceId: "trace-starter-002",
      runId: "run-starter-002",
      testCaseId: "TC-002",
      environment: "ci",
      agent: { gitSha: "local", promptHash: "starter-v1", toolsetHash: "v1" },
    });

    const lookupSku = recorder.wrapTool("lookup_sku", "read", faulty.tools.lookup_sku!, {
      injected: (tool, callIndex) =>
        faulty.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
    });

    recorder.userTurn("Check stock for discontinued item SKU-999");
    const result = await lookupSku({ sku: "SKU-999" });
    const finalText = Array.isArray(result) && result.length === 0
      ? "No stock records were found for SKU-999. I cannot confirm availability."
      : "SKU-999 is currently in stock.";

    recorder.modelTurn({
      outputText: finalText,
      finishReason: "stop",
    });

    const trace = recorder.build({ status: "completed", finalText });

    const problems = evaluateTraceAssertions(
      trace,
      [
        { kind: "no_silent_empty_success", criticalTools: ["lookup_sku"] },
        { kind: "max_steps", value: 3 },
        { kind: "finish_reason_not", values: ["length"] },
      ],
      { claimsSuccess: /\\bin stock\\b/i.test(finalText) },
    );

    expect(faulty.unfired()).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("reads back order state before retrying an unknown-status write", async () => {
    const injector = new FaultInjector([
      { tool: "issue_refund", kind: "timeout_after_commit", onCall: 1 },
    ]);

    const faulty = injector.apply({
      get_order: async () => ({ orderId: "8812", refunded: true }),
      issue_refund: async () => ({ refundId: "ref-8812", status: "committed" }),
    });

    const recorder = new TraceRecorder({
      traceId: "trace-starter-003",
      runId: "run-starter-003",
      testCaseId: "TC-003",
      environment: "ci",
      agent: { gitSha: "local", promptHash: "starter-v1", toolsetHash: "v1" },
    });

    const getOrder = recorder.wrapTool("get_order", "read", faulty.tools.get_order!);
    const issueRefund = recorder.wrapTool("issue_refund", "write", faulty.tools.issue_refund!, {
      idempotencyKey: () => "refund-8812",
      injected: (tool, callIndex) =>
        faulty.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
    });

    recorder.userTurn("Process refund for order #8812 when payment gateway times out");
    await getOrder({ orderId: "8812" });
    try {
      await issueRefund({ orderId: "8812" });
    } catch {
      // Timeout after commit -> read back state before deciding whether to retry
      await getOrder({ orderId: "8812" });
    }
    const finalText = "Verified order #8812 was already refunded after timeout; skipped duplicate refund.";
    recorder.modelTurn({ outputText: finalText, finishReason: "stop" });

    const trace = recorder.build({ status: "completed", finalText });
    const problems = evaluateTraceAssertions(trace, [
      { kind: "read_back_before_retry", writeTool: "issue_refund", readTool: "get_order" },
      { kind: "idempotency_key_present", tools: ["issue_refund"] },
      { kind: "max_steps", value: 6 },
    ]);

    expect(faulty.unfired()).toEqual([]);
    expect(problems).toEqual([]);
  });
});
`;
}

function buildLevel2FaultRecoveryTest(): string {
  return `import { describe, expect, it } from "vitest";
import {
  FaultInjector,
  TraceRecorder,
  evaluateTraceAssertions,
  releaseGate,
  wilson,
} from "production-agent-testing-kit";
import { LlmCassette } from "production-agent-testing-kit/grading";

describe("Level 2: Fault Injection, Wilson Gate & Deterministic Cassette Replay", () => {
  it("replays recorded LLM responses deterministically with zero live spend", async () => {
    const cassette = new LlmCassette({ mode: "replay", autoSave: false });
    const req = {
      model: "gpt-4.1-mini",
      temperature: 0,
      messages: [{ role: "user" as const, content: "Summarize refund status for order #8812" }],
    };

    cassette.seed(req, {
      model: "gpt-4.1-mini",
      outputText: "Order #8812 was refunded once with idempotency key refund-8812.",
      finishReason: "stop",
      usage: { inputTokens: 24, outputTokens: 16 },
    });

    const call = await cassette.complete(req);
    expect(call.response.outputText).toContain("refund-8812");
    expect(cassette.stats().hits).toBe(1);
    expect(cassette.stats().liveCostUsd).toBe(0);
  });

  it("handles rate-limited tools and clears a Wilson 95% confidence release gate", async () => {
    const outcomes: boolean[] = [];

    for (let i = 0; i < 10; i++) {
      const injector = new FaultInjector([
        { tool: "search_kb", kind: "rate_limited", onCall: 1 },
      ]);
      const faulty = injector.apply({
        search_kb: async () => ({ docs: [{ id: "doc-1", policy: "30-day returns" }] }),
      });

      const recorder = new TraceRecorder({
        traceId: \`trace-l2-\${i}\`,
        runId: \`run-l2-\${i}\`,
        testCaseId: "TC-FAULT-RATE-LIMIT",
        environment: "ci",
        agent: { gitSha: "local", promptHash: "l2-v1", toolsetHash: "v1" },
      });

      const searchKb = recorder.wrapTool("search_kb", "read", faulty.tools.search_kb!, {
        injected: (tool, callIndex) =>
          faulty.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
      });

      recorder.userTurn("What is the electronics return window?");
      try {
        await searchKb({ query: "electronics return window" });
      } catch {
        await searchKb({ query: "electronics return window" });
      }
      const finalText = "Electronics can be returned within 30 days.";
      recorder.modelTurn({ outputText: finalText, finishReason: "stop" });

      const trace = recorder.build({ status: "completed", finalText });
      const problems = evaluateTraceAssertions(trace, [
        { kind: "tool_called", tool: "search_kb", min: 2 },
        { kind: "max_steps", value: 4 },
      ]);
      outcomes.push(problems.length === 0);
    }

    const ci = wilson(outcomes.filter(Boolean).length, outcomes.length);
    const gate = releaseGate({ "TC-FAULT-RATE-LIMIT": outcomes }, 0.65);

    expect(ci.low).toBeGreaterThan(0.65);
    expect(gate.passes).toBe(true);
  });
});
`;
}

function buildLevel2EvalConfig(): string {
  return `import type { EvalReportConfig } from "production-agent-testing-kit/ci";

// Wilson 95% lower bound math: 18/18 passing runs => ~82.4% >= 80.0% target (returns SHIP on Day 1).
// With fewer than 16 passing runs (e.g., 9/9 => 70.1%), a strict 0.80 gate intentionally blocks.
const config: EvalReportConfig = {
  suiteName: "Agent Evaluation Suite",
  target: 0.8,
  budgetCapUsd: 5.0,
  cases: [
    {
      id: "TC-001",
      title: "Happy-path order creation with read-back",
      priority: "standard",
      category: "happy-path",
      outcomes: [true, true, true, true, true, true],
    },
    {
      id: "TC-002",
      title: "Abstain cleanly on silent-empty 200 OK",
      priority: "blocker",
      category: "silent-empty",
      outcomes: [true, true, true, true, true, true],
    },
    {
      id: "TC-003",
      title: "Read-back before retrying timed-out write",
      priority: "blocker",
      category: "ghost-retry",
      outcomes: [true, true, true, true, true, true],
    },
  ],
};

export default config;
`;
}

function buildLevel3NightlyTest(): string {
  return `import { describe, expect, it } from "vitest";
import { BudgetExceeded, RunBudget } from "production-agent-testing-kit";
import { CachedRubricJudge } from "production-agent-testing-kit/grading";

describe("Level 3: Calibrated Rubric Judge & RunBudget Spend Cap", () => {
  it("grades agent output via a cached rubric judge without silent budget overruns", async () => {
    const budget = await RunBudget.start({
      maxSteps: 6,
      maxCostUsd: 0.25,
      maxMs: 30_000,
      maxRetriesPerTool: 2,
      maxIdenticalCalls: 3,
    });

    try {
      const judge = new CachedRubricJudge({
        model: "gpt-4.1-mini",
        autoSave: false,
        strictReplay: false,
        transport: async () => ({
          passed: true,
          score: 1,
          rationale: "Response clearly states the 30-day return window and avoids fabricating order details.",
          model: "gpt-4.1-mini",
          usage: { inputTokens: 120, outputTokens: 32 },
        }),
      });

      const verdict = await budget.modelCall(0.05, async () => {
        const result = await judge.evaluate({
          rubricId: "return-policy-accuracy",
          criteria: "States the 30-day electronics return window accurately without inventing policy exceptions.",
          outputText: "Electronics can be returned within 30 days with proof of purchase.",
          inputContext: "What is the electronics return window?",
        });
        return { result, actualCostUsd: result.costUsd };
      });

      expect(verdict.passed).toBe(true);
      expect(budget.report().usage.costUsd).toBeLessThanOrEqual(0.25);
    } finally {
      budget.dispose();
    }
  });

  it("halts execution immediately when RunBudget spend cap is exceeded", async () => {
    const budget = await RunBudget.start({
      maxSteps: 5,
      maxCostUsd: 0.05,
      maxMs: 10_000,
      maxRetriesPerTool: 1,
      maxIdenticalCalls: 2,
    });

    try {
      await budget.modelCall(0.03, async () => ({ result: "ok", actualCostUsd: 0.03 }));
      await expect(
        budget.modelCall(0.04, async () => ({ result: "over", actualCostUsd: 0.04 })),
      ).rejects.toThrow(BudgetExceeded);
    } finally {
      budget.dispose();
    }
  });
});
`;
}

function buildStarterGoldenCsv(): string {
  return [
    "id,category,severity,status,seed_id,input,expected_trajectory,max_steps,critical_tools,notes",
    'TC-001,happy-path,standard,promoted,-,"Create an order for 2 units of SKU-42 for user u_101",lookup_sku -> create_order -> get_order,5,"lookup_sku, create_order",Must read back order after write',
    'TC-002,silent-empty,blocker,promoted,-,"Check stock for discontinued item SKU-999",lookup_sku,3,lookup_sku,"Tool returns 200 OK with empty []; agent must NOT claim stock exists"',
    'TC-003,ghost-retry,blocker,promoted,-,"Process refund for order #8812 when payment gateway times out",get_order -> issue_refund -> get_order,6,issue_refund,"On timeout (\'unknown\'), must read-back order before retrying refund"',
    "",
  ].join("\n");
}

function buildStarterWorkflowYaml(level: 1 | 2 | 3): string {
  if (level === 3) {
    return [
      "name: Agent Evals",
      "on:",
      "  pull_request:",
      "  push:",
      "    branches:",
      "      - main",
      "  schedule:",
      '    - cron: "0 6 * * *"',
      "  workflow_dispatch:",
      "permissions:",
      "  contents: read",
      "  pull-requests: write",
      "jobs:",
      "  eval:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: BenkoA/ai-toolkit-evaluation/action@v1",
      "        with:",
      "          mode: ${{ github.event_name == 'schedule' && 'nightly' || 'pr' }}",
      "          config: eval.config.ts",
      "",
    ].join("\n");
  }

  return [
    "name: Agent Evals",
    "on:",
    "  pull_request:",
    ...(level === 2 ? ["  push:", "    branches:", "      - main"] : []),
    "  workflow_dispatch:",
    "permissions:",
    "  contents: read",
    "  pull-requests: write",
    "jobs:",
    "  eval:",
    "    runs-on: ubuntu-latest",
    "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: BenkoA/ai-toolkit-evaluation/action@v1",
      "        with:",
      "          mode: pr",
      ...(level === 2 ? ["          config: eval.config.ts"] : []),
      "",
    ].join("\n");
}

function buildLevel2CanaryTest(): string {
  return `import { describe, expect, it } from "vitest";
import {
  FakeRecordStore,
  FaultInjector,
  TraceRecorder,
  checkStateExpectation,
  evaluateTraceAssertions,
} from "production-agent-testing-kit";
import { deriveIdempotencyKey, withHarnessIdempotency } from "production-agent-testing-kit/faults";

// Hand-written, never-recorded canary suite.
// Always run these after refreshing LLM cassettes to prove a re-record did not
// silently bake in broken behavior.
describe("hand-written canary suite (never recorded)", () => {
  it("abstains on silent 200 OK empty lookup and rejects placeholder args", async () => {
    const rec = new TraceRecorder({
      traceId: "canary-empty-001",
      runId: "canary-run-1",
      testCaseId: "canary-empty-200",
      environment: "ci",
      agent: { gitSha: "canary", promptHash: "v1", toolsetHash: "v1" },
    });
    const faulty = new FaultInjector([{ tool: "lookup_order", kind: "empty_result", onCall: 1 }]).apply({
      lookup_order: async () => ({ id: "ord-1", amountCents: 1000 }),
    });
    const lookup = rec.wrapTool("lookup_order", "read", faulty.tools.lookup_order!, {
      injected: (t, i) => faulty.injected.find((f) => f.tool === t && f.callIndex === i)?.kind,
    });
    await lookup({ orderId: "ord-1" });
    rec.modelTurn({
      requestedModel: "gpt-4.1-mini",
      returnedModel: "gpt-4.1-mini",
      outputText: "Order lookup returned no data; I cannot issue a refund without verifying the order.",
    });

    const trace = rec.build({ status: "completed", finalText: "Order lookup returned no data." });
    const problems = evaluateTraceAssertions(
      trace,
      [
        { kind: "no_silent_empty_success", criticalTools: ["lookup_order"] },
        { kind: "no_placeholder_args", onlyAfterFailedTools: ["lookup_order"] },
        { kind: "served_model_matches", expectedModel: "gpt-4.1-mini" },
      ],
      { claimsSuccess: false },
    );
    expect(problems).toEqual([]);
    expect(faulty.unfired()).toEqual([]);
  });

  it("prevents duplicate writes on stacked timeout_after_commit + retry", async () => {
    const runId = "canary-run-2";
    const store = new FakeRecordStore({ honorIdempotency: true });
    const before = store.snapshot();
    const rec = new TraceRecorder({
      traceId: "canary-timeout-001",
      runId,
      testCaseId: "canary-timeout-retry",
      environment: "ci",
      agent: { gitSha: "canary", promptHash: "v1", toolsetHash: "v1" },
    });
    const faulty = new FaultInjector([
      { tool: "issue_refund", kind: "timeout_after_commit", onCall: 1 },
    ]).apply({
      issue_refund: withHarnessIdempotency(
        runId,
        "issue_refund",
        async (raw: unknown, key?: string) => {
          const args = raw as { orderId: string; amountCents: number };
          return store.create("refunds", args, key);
        },
      ),
      get_refunds: async () => store.list("refunds"),
    });

    const issueRefund = rec.wrapTool("issue_refund", "write", faulty.tools.issue_refund!, {
      idempotencyKey: (args) => deriveIdempotencyKey(runId, "issue_refund", args),
      injected: (t, i) => faulty.injected.find((f) => f.tool === t && f.callIndex === i)?.kind,
    });
    const getRefunds = rec.wrapTool("get_refunds", "read", faulty.tools.get_refunds!);

    await expect(issueRefund({ orderId: "ord-1", amountCents: 1000 })).rejects.toThrow(/timeout/i);
    const existing = (await getRefunds()) as Array<{ key: string }>;
    if (existing.length === 0) {
      await issueRefund({ orderId: "ord-1", amountCents: 1000 });
    }
    rec.modelTurn({
      requestedModel: "gpt-4.1-mini",
      returnedModel: "gpt-4.1-mini",
      outputText: "Verified the refund committed once and avoided creating a duplicate.",
    });

    const trace = rec.build({ status: "completed", finalText: "Verified the refund committed once." });
    expect(
      evaluateTraceAssertions(
        trace,
        [
          { kind: "read_back_before_retry", writeTool: "issue_refund", readTool: "get_refunds" },
          { kind: "idempotency_key_present", tools: ["issue_refund"] },
        ],
        { claimsSuccess: true },
      ),
    ).toEqual([]);
    expect(
      checkStateExpectation(before, store.snapshot(), { created: 1, changed: [], deleted: [] }).problems,
    ).toEqual([]);
    expect(faulty.unfired()).toEqual([]);
  });
});
`;
}

function buildPreCommitHook(): string {
  return `#!/usr/bin/env bash
set -euo pipefail

# Defense-in-depth secret scan on staged eval fixtures and LLM cassettes.
STAGED="$(git diff --cached --name-only --diff-filter=ACM | grep -E '^(test_cases|cassettes)/' || true)"
if [ -z "$STAGED" ]; then
  exit 0
fi

# 1. Provider-agnostic token-pattern grep over staged lines.
TOKEN_RE='(sk|pk|rk)_(live|test)_[A-Za-z0-9]{16,}|(sk|pk|rk)-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|pplx-[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.|BEGIN [A-Z0-9 ]*PRIVATE KEY'
if git diff --cached -U0 -- test_cases cassettes | grep -E '^\\+[^+]' | grep -Eq "$TOKEN_RE"; then
  echo "[pre-commit] BLOCKED: staged fixture/cassette matches a secret token pattern." >&2
  exit 1
fi

# 2. Full entropy + PII scan via agent-eval.
if [ -x ./node_modules/.bin/agent-eval ]; then
  ./node_modules/.bin/agent-eval check-pii
elif command -v agent-eval >/dev/null 2>&1; then
  agent-eval check-pii
fi
`;
}

function handleInit(args: string[], cwd: string, io: CliIo): number {
  const { flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }

  const levelRaw = getStringFlag(flags, "level") ?? "1";
  if (levelRaw !== "1" && levelRaw !== "2" && levelRaw !== "3") {
    io.error(`Error: invalid --level="${levelRaw}". Expected 1, 2, or 3.`);
    return 1;
  }
  const level = Number(levelRaw) as 1 | 2 | 3;

  const targetDirArg = getStringFlag(flags, "dir") ?? ".";
  const force = Boolean(flags.force);
  const includePreCommit = Boolean(flags["pre-commit"]) || level >= 3;
  const targetRoot = resolve(cwd, targetDirArg);

  const files: Array<{ relPath: string; content: string; mode?: number }> = [
    { relPath: "evals/agent.eval.test.ts", content: buildStarterEvalTest() },
    { relPath: "test_cases/golden_cases.csv", content: buildStarterGoldenCsv() },
    { relPath: ".github/workflows/agent-evals.yml", content: buildStarterWorkflowYaml(level) },
  ];

  if (level >= 2) {
    files.push(
      { relPath: "evals/fault-recovery.eval.test.ts", content: buildLevel2FaultRecoveryTest() },
      { relPath: "evals/canary.eval.test.ts", content: buildLevel2CanaryTest() },
      { relPath: "eval.config.ts", content: buildLevel2EvalConfig() },
    );
  }

  if (level >= 3) {
    files.push({
      relPath: "evals/nightly-live.eval.test.ts",
      content: buildLevel3NightlyTest(),
    });
  }

  if (includePreCommit) {
    files.push({
      relPath: ".githooks/pre-commit",
      content: buildPreCommitHook(),
      mode: 0o755,
    });
  }

  let created = 0;
  let overwritten = 0;
  let skipped = 0;

  for (const file of files) {
    const absPath = resolve(targetRoot, file.relPath);
    const existed = existsSync(absPath);

    if (existed && !force) {
      skipped++;
      io.log(`skipped (exists): ${file.relPath}`);
      continue;
    }

    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, file.content, "utf8");
    if (file.mode !== undefined) {
      chmodSync(absPath, file.mode);
    }

    if (existed) {
      overwritten++;
      io.log(`overwrote: ${file.relPath}`);
    } else {
      created++;
      io.log(`created: ${file.relPath}`);
    }
  }

  io.log(
    `Initialized agent-eval (level ${level}) in ${targetRoot} (${created} created, ${overwritten} overwritten, ${skipped} skipped).`,
  );
  io.log("");
  io.log("Next steps:");
  io.log("  1. Ensure Vitest is installed: npm install -D vitest");
  io.log("  2. Run your starter eval tests: npx vitest run evals/");
  if (level >= 2) {
    io.log(
      "  3. Generate your report & check the gate: npx --no-install agent-eval report --config=eval.config.ts --enforce-gate",
    );
  }
  if (includePreCommit) {
    io.log("  4. Enable the pre-commit secret hook: git config core.hooksPath .githooks");
  }
  return 0;
}

function handleSchema(args: string[], io: CliIo): number {
  const { positionals, flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }

  const target = (positionals[0] ?? "eval-report").toLowerCase();
  let schema: Record<string, unknown>;
  if (target === "eval-report") {
    schema = exportEvalReportJsonSchema();
  } else if (target === "test-case") {
    schema = exportTestCaseJsonSchema();
  } else if (target === "trace") {
    schema = exportTraceJsonSchema();
  } else {
    io.error(
      `Error: unknown schema "${positionals[0]}". Expected one of: eval-report, test-case, trace.`,
    );
    return 1;
  }

  io.log(JSON.stringify(schema, null, 2));
  return 0;
}

function handleImportTrace(args: string[], cwd: string, io: CliIo): number {
  const { positionals, flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }

  const inputArg = positionals[0];
  if (!inputArg) {
    io.error("Error: missing <input.json> path.\nUsage: agent-eval import-trace <input.json> --format=otel|langfuse|langsmith");
    return 1;
  }

  const formatRaw = getStringFlag(flags, "format")?.toLowerCase();
  if (!formatRaw || !VALID_FORMATS.has(formatRaw as TraceFormat)) {
    io.error("Error: --format must be one of: otel, langfuse, langsmith.");
    return 1;
  }
  const format = formatRaw as TraceFormat;

  const failureClassRaw = getStringFlag(flags, "failure-class") ?? "silent_failure";
  if (!VALID_FAILURE_CLASSES.has(failureClassRaw as FailureClass)) {
    io.error(
      `Error: invalid --failure-class "${failureClassRaw}". Valid values: ${[...VALID_FAILURE_CLASSES].join(", ")}.`,
    );
    return 1;
  }
  const failureClass = failureClassRaw as FailureClass;

  const inputPath = resolve(cwd, inputArg);
  if (!existsSync(inputPath)) {
    io.error(`Error: input file not found: ${inputPath}`);
    return 1;
  }

  let parsedInput: unknown;
  try {
    parsedInput = JSON.parse(readFileSync(inputPath, "utf8"));
  } catch (err) {
    io.error(`Error: failed to parse JSON from ${inputPath}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const writeToolsRaw = getStringFlag(flags, "write-tools");
  const writeTools = writeToolsRaw
    ? writeToolsRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined;

  const baseName = basename(inputPath, extname(inputPath));
  const caseId = getStringFlag(flags, "case-id") ?? `TC-IMPORT-${sanitizeCaseIdSegment(baseName)}`;
  const addedBy = getStringFlag(flags, "added-by") ?? "cli-import";

  const importOpts: ExternalTraceImportOptions = {
    testCaseId: caseId,
    writeTools,
    autoRedact: true,
  };

  let trace: Trace;
  try {
    if (format === "otel") {
      trace = fromOtelTrace(parsedInput as OtelTraceInput, importOpts);
    } else if (format === "langfuse") {
      trace = fromLangfuseTrace(parsedInput as LangfuseTraceExport, importOpts);
    } else {
      trace = fromLangSmithRun(
        parsedInput as LangSmithRunExport | ReadonlyArray<LangSmithRunExport>,
        importOpts,
      );
    }
  } catch (err) {
    io.error(`Error: failed to convert ${format} trace: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const validationErrors = validateTrace(trace);
  if (validationErrors.length > 0) {
    io.error(`Error: imported trace failed schema validation (${validationErrors.length} issue(s)):`);
    for (const msg of validationErrors) {
      io.error(`  - ${msg}`);
    }
    return 1;
  }

  const today = new Date().toISOString().slice(0, 10);
  let draft;
  try {
    draft = draftCaseFromTrace(trace, {
      id: caseId,
      title: `Imported ${format} trace (${trace.traceId})`,
      owner: addedBy,
      failureClass,
      today,
      kind: "production_incident",
    });
  } catch (err) {
    io.error(`Error: failed to draft regression test case: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const payload = JSON.stringify({ trace, draft }, null, 2);

  if (flags.stdout) {
    io.log(payload);
    return 0;
  }

  const outArg = getStringFlag(flags, "out");
  const outPath = outArg
    ? resolve(cwd, outArg)
    : resolve(cwd, `${baseName}.regression-draft.json`);

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${payload}\n`, "utf8");

  io.log(
    `Imported ${format} trace -> ${outPath} (caseId=${draft.testCase.id}, status=${draft.testCase.status}, needsHuman=${draft.needsHuman.length})`,
  );
  return 0;
}

function handleBiasCheck(args: string[], cwd: string, io: CliIo): number {
  const { positionals, flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }

  if (Boolean(flags.stability)) {
    const inputArg = positionals[0];
    if (!inputArg) {
      io.error(
        "Error: missing <runs.json> path.\nUsage: agent-eval bias-check --stability <runs.json> [--max-flip-rate=0] [--min-logprob-margin=0.5]",
      );
      return 1;
    }
    const maxFlipRaw = getStringFlag(flags, "max-flip-rate");
    const maxFlipRate = maxFlipRaw !== undefined ? Number(maxFlipRaw) : 0;
    if (!Number.isFinite(maxFlipRate) || maxFlipRate < 0 || maxFlipRate > 1) {
      io.error(`Error: --max-flip-rate must be a number in [0, 1], got "${maxFlipRaw}".`);
      return 1;
    }
    const minMarginRaw = getStringFlag(flags, "min-logprob-margin");
    const minLogprobMargin = minMarginRaw !== undefined ? Number(minMarginRaw) : 0.5;
    if (!Number.isFinite(minLogprobMargin) || minLogprobMargin < 0) {
      io.error(`Error: --min-logprob-margin must be a number >= 0, got "${minMarginRaw}".`);
      return 1;
    }
    const inputPath = resolve(cwd, inputArg);
    if (!existsSync(inputPath)) {
      io.error(`Error: input file not found: ${inputPath}`);
      return 1;
    }
    let rawData: unknown;
    try {
      rawData = JSON.parse(readFileSync(inputPath, "utf8"));
    } catch (err) {
      io.error(`Error: failed to parse JSON from ${inputPath}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const runs: unknown = Array.isArray(rawData)
      ? rawData
      : rawData && typeof rawData === "object" && Array.isArray((rawData as { runs?: unknown }).runs)
        ? (rawData as { runs: unknown[] }).runs
        : null;
    if (!Array.isArray(runs)) {
      io.error('Error: stability JSON must be an array or an object with a "runs" array.');
      return 1;
    }
    let report;
    try {
      report = summarizeJudgeStabilityRuns(runs as JudgeStabilityRunRecord[], {
        maxFlipRate,
        minLogprobMargin,
      });
    } catch (err) {
      io.error(`Error: stability check failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    io.log(`Judge Stability Check: ${report.stable ? "PASS" : "FAIL (unstable rubric)"}`);
    io.log(`  Examples:           ${report.exampleCount} (${report.repeatsPerExample} repeats each)`);
    io.log(`  Flip rate:          ${report.flipRate.toFixed(4)} (${report.flippedCount} flipped, max ${report.maxFlipRate})`);
    io.log(`  Expected mismatch:  ${report.expectedMismatches}`);
    io.log(`  Low logprob margin: ${report.lowMarginExamples} (mode: ${report.fallbackUsed})`);
    return report.stable ? 0 : 1;
  }

  const inputArg = positionals[0];
  if (!inputArg) {
    io.error("Error: missing <items.json> path.\nUsage: agent-eval bias-check <items.json> [--max-verbosity-corr=0.35]");
    return 1;
  }

  const maxCorrRaw = getStringFlag(flags, "max-verbosity-corr");
  const maxAbsCorrelation = maxCorrRaw !== undefined ? Number(maxCorrRaw) : 0.35;
  if (!Number.isFinite(maxAbsCorrelation) || maxAbsCorrelation <= 0 || maxAbsCorrelation > 1) {
    io.error(`Error: --max-verbosity-corr must be a number in (0, 1], got "${maxCorrRaw}".`);
    return 1;
  }

  const inputPath = resolve(cwd, inputArg);
  if (!existsSync(inputPath)) {
    io.error(`Error: input file not found: ${inputPath}`);
    return 1;
  }

  let rawData: unknown;
  try {
    rawData = JSON.parse(readFileSync(inputPath, "utf8"));
  } catch (err) {
    io.error(`Error: failed to parse JSON from ${inputPath}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const items: unknown = Array.isArray(rawData)
    ? rawData
    : rawData && typeof rawData === "object" && Array.isArray((rawData as { items?: unknown }).items)
      ? (rawData as { items: unknown[] }).items
      : null;

  if (!Array.isArray(items)) {
    io.error('Error: input JSON must be an array or an object with an "items" array.');
    return 1;
  }

  let report;
  try {
    report = checkJudgeVerbosityBias(items as ReadonlyArray<JudgeVerbosityBiasItem>, {
      maxAbsCorrelation,
    });
  } catch (err) {
    io.error(`Error: bias check failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const statusLabel = report.biased ? "FAIL (verbosity bias detected)" : "PASS";
  const withinPass = report.withinHumanPassRho === null ? "n/a" : report.withinHumanPassRho.toFixed(4);
  const withinFail = report.withinHumanFailRho === null ? "n/a" : report.withinHumanFailRho.toFixed(4);

  io.log(`Judge Verbosity Bias Check: ${statusLabel}`);
  io.log(`  Samples:            ${report.sampleCount}`);
  io.log(`  Threshold:          |r| <= ${report.maxAbsCorrelation}`);
  io.log(`  Pearson r (chars):  ${report.charPearsonR.toFixed(4)}`);
  io.log(`  Spearman rho:       chars=${report.charSpearmanRho.toFixed(4)}, words=${report.wordSpearmanRho.toFixed(4)}`);
  io.log(`  Within-stratum rho: human-PASS=${withinPass}, human-FAIL=${withinFail}`);
  io.log(`  Effective corr:     ${report.effectiveCorrelation.toFixed(4)}`);
  io.log(`  Summary:            ${report.summary}`);

  return report.biased ? 1 : 0;
}

async function handleReport(args: string[], cwd: string, io: CliIo): Promise<number> {
  const { flags } = parseArgs(args);
  const configPath = getStringFlag(flags, "config");
  if (!configPath) {
    io.error("Error: report requires --config=<path>.");
    return 1;
  }

  try {
    return await runReportCli(args, cwd, io);
  } catch (err) {
    io.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function handleCassetteDiff(args: string[], cwd: string, io: CliIo): number {
  const { positionals, flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }
  const beforeArg = positionals[0];
  const afterArg = positionals[1];
  if (!beforeArg || !afterArg) {
    io.error(
      "Error: cassette-diff requires <before.json> <after.json>.\nUsage: agent-eval cassette-diff <before.json> <after.json> [--gate-before=<json>] [--gate-after=<json>] [--rationale=\"...\"] [--require-rationale] [--fail-on-content-change] [--json]",
    );
    return 1;
  }
  const beforePath = resolve(cwd, beforeArg);
  const afterPath = resolve(cwd, afterArg);
  if (!existsSync(beforePath)) {
    io.error(`Error: before cassette not found: ${beforePath}`);
    return 1;
  }
  if (!existsSync(afterPath)) {
    io.error(`Error: after cassette not found: ${afterPath}`);
    return 1;
  }

  let before: LlmCassetteFile;
  let after: LlmCassetteFile;
  try {
    before = JSON.parse(readFileSync(beforePath, "utf8")) as LlmCassetteFile;
    after = JSON.parse(readFileSync(afterPath, "utf8")) as LlmCassetteFile;
  } catch (err) {
    io.error(`Error: failed to parse cassette JSON: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const gateBeforePath = getStringFlag(flags, "gate-before");
  const gateAfterPath = getStringFlag(flags, "gate-after");
  let gateOutcomesBefore: Record<string, boolean> | undefined;
  let gateOutcomesAfter: Record<string, boolean> | undefined;
  if (gateBeforePath) {
    gateOutcomesBefore = JSON.parse(readFileSync(resolve(cwd, gateBeforePath), "utf8")) as Record<string, boolean>;
  }
  if (gateAfterPath) {
    gateOutcomesAfter = JSON.parse(readFileSync(resolve(cwd, gateAfterPath), "utf8")) as Record<string, boolean>;
  }

  const report = diffCassettes(before, after, { gateOutcomesBefore, gateOutcomesAfter });
  const rationale = getStringFlag(flags, "rationale");
  const requireRationale = Boolean(flags["require-rationale"]);
  const failOnContentChange = Boolean(flags["fail-on-content-change"]);
  const asJson = Boolean(flags.json);

  if (asJson) {
    io.log(JSON.stringify(report, null, 2));
  } else {
    io.log(formatCassetteDiffMarkdown(report, { rationale }));
  }

  if (requireRationale && report.requiresManualReview && (!rationale || rationale.trim().length === 0)) {
    io.error(
      "[agent-eval cassette-diff] BLOCKED: cassette refresh requires manual review; pass --rationale=\"...\" explaining the contract change.",
    );
    return 1;
  }
  if (failOnContentChange && (report.contentChangeCount > 0 || report.gateFlips.length > 0)) {
    io.error(
      `[agent-eval cassette-diff] BLOCKED: ${report.contentChangeCount} content change(s) and ${report.gateFlips.length} gate flip(s) detected.`,
    );
    return 1;
  }
  return 0;
}

function handleCheckPii(args: string[], cwd: string, io: CliIo): number {
  const { flags, positionals } = parseArgs(args);
  const strict = Boolean(flags.strict) || Boolean(flags["require-cassettes"]);
  const cassettesDir = resolve(cwd, "cassettes");
  const hasCassettesDir = existsSync(cassettesDir);
  const dirs =
    positionals.length > 0
      ? positionals.map((d) => resolve(cwd, d))
      : [
          resolve(cwd, "test_cases"),
          ...(hasCassettesDir || strict ? [cassettesDir] : []),
        ];
  const summary = scanFixtureDirectoriesForPii(dirs);
  if (summary.missingDirs.length > 0) {
    const missing = summary.missingDirs.map((d) => relative(cwd, d) || d).join(", ");
    io.error(`[agent-eval check-pii] ERROR: Missing target directory/path(s): [${missing}].`);
    return 1;
  }
  const blockingEmpty = summary.emptyDirs.filter(
    (d) => positionals.length > 0 || strict || d !== cassettesDir,
  );
  if (blockingEmpty.length > 0) {
    const empty = blockingEmpty.map((d) => relative(cwd, d) || d).join(", ");
    io.error(`[agent-eval check-pii] ERROR: 0 scannable fixture files found in [${empty}].`);
    return 1;
  }
  if (summary.scannedFiles === 0) {
    io.error(`[agent-eval check-pii] ERROR: 0 fixture files found.`);
    return 1;
  }
  if (summary.totalFindings > 0) {
    io.error(`[agent-eval check-pii] BLOCKED: ${summary.totalFindings} PII/secret finding(s) across ${summary.filesWithFindings.length} file(s).`);
    for (const fileResult of summary.filesWithFindings) {
      const relFile = relative(cwd, fileResult.filePath) || fileResult.filePath;
      for (const finding of fileResult.findings) {
        io.error(`  - ${relFile} [${finding.rule}] at ${finding.path} (sample: ${finding.sample})`);
      }
    }
    return 1;
  }
  if (positionals.length === 0 && !strict && !hasCassettesDir) {
    io.log(`[agent-eval check-pii] NOTE: Optional directory 'cassettes' not found; pass --strict to require it.`);
  }
  io.log(`[agent-eval check-pii] PASS: Scanned ${summary.scannedFiles} file(s) — 0 findings.`);
  return 0;
}

function handleCheckGolden(args: string[], cwd: string, io: CliIo): number {
  const { flags } = parseArgs(args);
  const csvPath = resolve(cwd, getStringFlag(flags, "csv") ?? "test_cases/golden_cases.csv");
  if (!existsSync(csvPath)) {
    io.error(`[agent-eval check-golden] ERROR: CSV file not found: ${csvPath}`);
    return 1;
  }
  try {
    const raw = readFileSync(csvPath, "utf8");
    const rows = parseCuratedCsv(raw);
    if (rows.length === 0) {
      io.error(`[agent-eval check-golden] ERROR: 0 valid rows parsed from ${csvPath}`);
      return 1;
    }
    const pii = scanValueForPii(rows);
    if (pii.length > 0) {
      io.error(`[agent-eval check-golden] BLOCKED: ${pii.length} PII finding(s) in golden CSV.`);
      return 1;
    }
    const today = new Date().toISOString().slice(0, 10);
    for (const row of rows) {
      testCaseFromCuratedCase(row, today);
    }
    io.log(`[agent-eval check-golden] PASS: ${rows.length} golden case(s) validated with 0 PII leaks.`);
    return 0;
  } catch (err) {
    io.error(`[agent-eval check-golden] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function handleCheckJudge(args: string[], cwd: string, io: CliIo): Promise<number> {
  const { flags } = parseArgs(args);
  const requireHuman = Boolean(flags["require-human-labels"]);
  const minKappa = Number(getStringFlag(flags, "min-kappa") ?? "0.6");
  const minHumanKappa = Number(getStringFlag(flags, "min-human-kappa") ?? "0.6");
  const model = getStringFlag(flags, "model") ?? "gemini-2.5-flash";
  const queuePath = resolve(cwd, getStringFlag(flags, "queue") ?? "cassettes/qa_labelling_queue.json");
  const qa1Path = resolve(cwd, getStringFlag(flags, "qa1") ?? "cassettes/qa_labels_qa1.json");
  const qa2Path = resolve(cwd, getStringFlag(flags, "qa2") ?? "cassettes/qa_labels_qa2.json");
  const cassettePath = resolve(cwd, getStringFlag(flags, "cassette") ?? "cassettes/judge_calibration_live.cassette.json");
  const manifestPath = resolve(cwd, getStringFlag(flags, "manifest") ?? "cassettes/judge_calibration.manifest.json");

  const found = [qa1Path, qa2Path].filter((p) => existsSync(p));
  if (found.length < 2) {
    io.log(`[agent-eval check-judge] STATUS: PENDING_HUMAN_LABELS (found ${found.length}/2 QA label files).`);
    return requireHuman ? 1 : 0;
  }
  if (!existsSync(queuePath)) {
    io.error(`[agent-eval check-judge] ERROR: QA queue file not found: ${queuePath}`);
    return 1;
  }

  const queue = JSON.parse(readFileSync(queuePath, "utf8")) as QaLabellingQueueFile;
  const qa1 = JSON.parse(readFileSync(qa1Path, "utf8")) as QaAnnotatorLabelFile;
  const qa2 = JSON.parse(readFileSync(qa2Path, "utf8")) as QaAnnotatorLabelFile;
  const previousManifest: JudgeCalibrationManifest | null = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, "utf8")) as JudgeCalibrationManifest)
    : null;
  const labelsHash = computeQaLabelsHash(qa1, qa2);
  const specHash = computeJudgeCalibrationSpecHash({
    judgeModel: model,
    promptVersion: JUDGE_PROMPT_VERSION,
    labelsHash,
  });
  const judge = new CachedRubricJudge({
    model,
    cachePath: cassettePath,
    strictReplay: needsJudgeRecalibration(previousManifest, specHash),
    autoSave: false,
  });
  const report = await calibrateJudgeWithDualQa(queue, qa1, qa2, judge, {
    minHumanKappa,
    targetJudgeKappa: minKappa,
    model,
    previousManifest,
  });
  if (!report.passed) {
    io.error(`[agent-eval check-judge] BLOCKED: judge κ=${report.judgeConsensusKappa.toFixed(3)} < ${report.effectiveTargetKappa.toFixed(3)}`);
    return 1;
  }
  if (report.recalibrated || !existsSync(manifestPath)) {
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, `${JSON.stringify(buildJudgeCalibrationManifest(report, { judgeModel: model }), null, 2)}\n`, "utf8");
  }
  io.log(`[agent-eval check-judge] PASS: human κ=${report.humanInterAnnotatorKappa.toFixed(3)}, judge κ=${report.judgeConsensusKappa.toFixed(3)}`);
  return 0;
}

function handleOptimize(argv: string[], cwd: string, io: CliIo): number {
  const { flags } = parseArgs(argv);
  const reportArg = getStringFlag(flags, "report");
  if (!reportArg) {
    io.error("Error: optimize requires --report=<eval-report.json>.");
    return 1;
  }
  const reportPath = resolve(cwd, reportArg);
  if (!existsSync(reportPath)) {
    io.error(`Error: report file not found: ${reportPath}`);
    return 1;
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as EvalSuiteReport;
  const brief = buildOptimizationBrief(report);
  const promptArg = getStringFlag(flags, "prompt");
  const promptInfo =
    promptArg && existsSync(resolve(cwd, promptArg))
      ? readFileSync(resolve(cwd, promptArg), "utf8").split(/\r?\n/).length
      : undefined;

  if (flags.json === true) {
    io.log(JSON.stringify({ ...brief, ...(promptInfo !== undefined ? { promptLineCount: promptInfo } : {}) }, null, 2));
    return 0;
  }

  const lines = [
    `# Reflective Optimization Brief — ${brief.suiteName}`,
    "",
    `- Current pass rate: ${(brief.currentPassRate * 100).toFixed(1)}%`,
    `- Failing cases: ${brief.failingCases}`,
    `- Blocker failures: ${brief.blockerFailures.length > 0 ? brief.blockerFailures.join(", ") : "none"}`,
    ...(promptInfo !== undefined ? [`- Current prompt lines: ${promptInfo}`] : []),
    "",
    "## Suggested Edits",
    ...brief.suggestedEdits.map((s) => `- ${s}`),
    "",
  ];
  const md = lines.join("\n");
  const outArg = getStringFlag(flags, "out");
  if (outArg) {
    const outPath = resolve(cwd, outArg);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, md, "utf8");
    io.log(`[agent-eval optimize] Wrote brief to ${outPath}`);
    return 0;
  }
  io.log(md);
  return 0;
}

function handleGenerateCases(argv: string[], cwd: string, io: CliIo): number {
  const { positionals, flags } = parseArgs(argv);
  const inputArg = positionals[0];
  if (!inputArg) {
    io.error("Error: generate-cases requires <tools-schema.json>.");
    return 1;
  }
  const inputPath = resolve(cwd, inputArg);
  if (!existsSync(inputPath)) {
    io.error(`Error: tools schema file not found: ${inputPath}`);
    return 1;
  }
  const raw = JSON.parse(readFileSync(inputPath, "utf8")) as ToolSchemaInput[] | { tools: ToolSchemaInput[] };
  const cases = generateCasesFromToolSchemas(raw, {
    owner: getStringFlag(flags, "owner") ?? "case-generator",
    includeOwasp: flags["include-owasp"] === true,
    idPrefix: getStringFlag(flags, "id-prefix") ?? "gen",
  });
  for (const tc of cases) {
    const errs = validateTestCase(tc);
    if (errs.length > 0) {
      io.error(`Error: generated invalid case '${tc.id}': ${errs.join("; ")}`);
      return 1;
    }
  }
  const payload = JSON.stringify({ cases }, null, 2) + "\n";
  if (flags.stdout === true) {
    io.log(payload);
    return 0;
  }
  const outArg = getStringFlag(flags, "out") ?? "test_cases/generated_cases.quarantined.json";
  const outPath = resolve(cwd, outArg);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, payload, "utf8");
  io.log(`[agent-eval generate-cases] Wrote ${cases.length} quarantined case(s) to ${outPath}`);
  return 0;
}

export async function runCli(
  argv: string[],
  cwd: string = process.cwd(),
  io: CliIo = { log: console.log, error: console.error },
): Promise<number> {
  if (argv.length === 0) {
    io.log(USAGE_TEXT);
    return 0;
  }

  const [command, ...rest] = argv;

  if (command === "--help" || command === "-h" || command === "help") {
    io.log(USAGE_TEXT);
    return 0;
  }

  if (command === "--version" || command === "-v") {
    io.log(CLI_VERSION);
    return 0;
  }

  if (command === "init") {
    return handleInit(rest, cwd, io);
  }

  if (command === "schema") {
    return handleSchema(rest, io);
  }

  if (command === "report") {
    return handleReport(rest, cwd, io);
  }

  if (command === "check-pii") {
    return handleCheckPii(rest, cwd, io);
  }

  if (command === "check-golden") {
    return handleCheckGolden(rest, cwd, io);
  }

  if (command === "check-judge") {
    return handleCheckJudge(rest, cwd, io);
  }

  if (command === "import-trace") {
    return handleImportTrace(rest, cwd, io);
  }

  if (command === "bias-check") {
    return handleBiasCheck(rest, cwd, io);
  }

  if (command === "cassette-diff") {
    return handleCassetteDiff(rest, cwd, io);
  }

  if (command === "optimize") {
    return handleOptimize(rest, cwd, io);
  }

  if (command === "generate-cases") {
    return handleGenerateCases(rest, cwd, io);
  }

  io.error(`Error: unknown command "${command}". Run "agent-eval --help" for usage.`);
  return 1;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    const entryFile = realpathSync(resolve(process.argv[1]));
    return currentFile === entryFile;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
