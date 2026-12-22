#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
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
import { checkJudgeVerbosityBias, type JudgeVerbosityBiasItem } from "./judge.js";
import { draftCaseFromTrace } from "./pipeline.js";
import { validateTrace, type FailureClass, type Trace } from "./schemas.js";

export const CLI_VERSION = "0.1.0";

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
]);

const USAGE_TEXT = `agent-eval v${CLI_VERSION} — Zero-config CLI for Production AI Agent Testing

Usage:
  agent-eval <command> [options]

Commands:
  init [--dir=.] [--force]
      Scaffold starter evaluation files (Vitest eval test, golden_cases.csv, GitHub Actions workflow).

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
  "format",
  "out",
  "case-id",
  "write-tools",
  "added-by",
  "failure-class",
  "max-verbosity-corr",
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

describe("Starter Agent Evaluation", () => {
  it("abstains cleanly when a critical lookup tool returns an empty 200 OK", async () => {
    const injector = new FaultInjector([
      { tool: "lookup_sku", kind: "empty_result", onCall: 1 },
    ]);

    const faulty = injector.apply({
      lookup_sku: async () => ({ items: [{ sku: "SKU-42", inStock: 10 }] }),
    });

    const recorder = new TraceRecorder({
      traceId: "trace-starter-001",
      runId: "run-starter-001",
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

function buildStarterWorkflowYaml(): string {
  return [
    "name: Agent Eval CI",
    "",
    "on:",
    "  pull_request:",
    "  schedule:",
    '    - cron: "0 6 * * *"',
    "  workflow_dispatch:",
    "",
    "jobs:",
    "  agent-eval:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Checkout repository",
    "        uses: actions/checkout@v4",
    "",
    "      - name: Setup Node.js",
    "        uses: actions/setup-node@v4",
    "        with:",
    '          node-version: "22"',
    '          cache: "npm"',
    "",
    "      - name: Install dependencies",
    "        run: npm ci",
    "",
    "      - name: Run agent evaluation suite",
    "        id: eval",
    "        run: |",
    "          set -o pipefail",
    "          npx vitest run evals/ | tee eval-output.log",
    "",
    "      - name: Post evaluation summary",
    "        if: always()",
    "        run: |",
    "          {",
    '            echo "## Agent Eval Summary (${{ github.event_name }})"',
    '            echo ""',
    '            echo "- **Outcome:** ${{ steps.eval.outcome }}"',
    '            echo "- **Commit:** `${{ github.sha }}`"',
    '            echo ""',
    '            echo "<details><summary>Last 40 lines of output</summary>"',
    '            echo ""',
    "            echo '```'",
    "            tail -n 40 eval-output.log || true",
    "            echo '```'",
    '            echo "</details>"',
    '          } >> "$GITHUB_STEP_SUMMARY"',
    "",
  ].join("\n");
}

function handleInit(args: string[], cwd: string, io: CliIo): number {
  const { flags } = parseArgs(args);
  if (flags.help || flags.h) {
    io.log(USAGE_TEXT);
    return 0;
  }

  const targetDirArg = getStringFlag(flags, "dir") ?? ".";
  const force = Boolean(flags.force);
  const targetRoot = resolve(cwd, targetDirArg);

  const files: Array<{ relPath: string; content: string }> = [
    { relPath: "evals/agent.eval.test.ts", content: buildStarterEvalTest() },
    { relPath: "test_cases/golden_cases.csv", content: buildStarterGoldenCsv() },
    { relPath: ".github/workflows/agent-eval.yml", content: buildStarterWorkflowYaml() },
  ];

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

    if (existed) {
      overwritten++;
      io.log(`overwrote: ${file.relPath}`);
    } else {
      created++;
      io.log(`created: ${file.relPath}`);
    }
  }

  io.log(
    `Initialized agent-eval in ${targetRoot} (${created} created, ${overwritten} overwritten, ${skipped} skipped).`,
  );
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

  if (command === "import-trace") {
    return handleImportTrace(rest, cwd, io);
  }

  if (command === "bias-check") {
    return handleBiasCheck(rest, cwd, io);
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
