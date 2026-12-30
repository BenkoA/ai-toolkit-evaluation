import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_VERSION, runCli } from "../src/cli.js";

const KIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MODULES_DIR = existsSync(resolve(KIT_ROOT, "node_modules/typescript"))
  ? resolve(KIT_ROOT, "node_modules")
  : resolve(KIT_ROOT, "../node_modules");

function createTestIo() {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    io: {
      log: (s: string) => logs.push(s),
      error: (s: string) => errors.push(s),
    },
    logs,
    errors,
    stdout: () => logs.join("\n"),
    stderr: () => errors.join("\n"),
  };
}

describe("agent-eval CLI", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "agent-eval-cli-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("help & version", () => {
    it.each([
      { argv: ["--help"] },
      { argv: ["-h"] },
      { argv: ["help"] },
      { argv: [] },
    ])("prints usage guide for $argv and returns 0", async ({ argv }) => {
      const t = createTestIo();
      const code = await runCli(argv, makeTempDir(), t.io);
      expect(code).toBe(0);
      expect(t.stdout()).toContain("agent-eval");
      expect(t.stdout()).toContain("init");
      expect(t.stdout()).toContain("import-trace");
      expect(t.stdout()).toContain("bias-check");
      expect(t.stderr()).toBe("");
    });

    it.each([
      { argv: ["--version"] },
      { argv: ["-v"] },
    ])("prints version for $argv and returns 0", async ({ argv }) => {
      const t = createTestIo();
      const code = await runCli(argv, makeTempDir(), t.io);
      expect(code).toBe(0);
      expect(t.stdout().trim()).toBe(CLI_VERSION);
      expect(t.stdout().trim()).toBe("0.1.0");
    });

    it("returns exit code 1 on unknown command", async () => {
      const t = createTestIo();
      const code = await runCli(["unknown-cmd"], makeTempDir(), t.io);
      expect(code).toBe(1);
      expect(t.stderr()).toContain('unknown command "unknown-cmd"');
    });
  });

  describe("init", () => {
    it("scaffolds all 3 starter files, is idempotent without --force, and overwrites with --force", async () => {
      const cwd = makeTempDir();
      const t1 = createTestIo();

      const code1 = await runCli(["init", "--dir=."], cwd, t1.io);
      expect(code1).toBe(0);

      const evalTestPath = join(cwd, "evals/agent.eval.test.ts");
      const csvPath = join(cwd, "test_cases/golden_cases.csv");
      const workflowPath = join(cwd, ".github/workflows/agent-evals.yml");

      expect(existsSync(evalTestPath)).toBe(true);
      expect(existsSync(csvPath)).toBe(true);
      expect(existsSync(workflowPath)).toBe(true);

      const evalTestContent = readFileSync(evalTestPath, "utf8");
      expect(evalTestContent).toContain("TraceRecorder");
      expect(evalTestContent).toContain("FaultInjector");
      expect(evalTestContent).toContain("evaluateTraceAssertions");
      expect(evalTestContent).toContain("read_back_before_retry");

      const csvLines = readFileSync(csvPath, "utf8").trim().split("\n");
      expect(csvLines[0]).toBe(
        "id,category,severity,status,seed_id,input,expected_trajectory,max_steps,critical_tools,notes",
      );
      expect(csvLines).toHaveLength(4); // header + 3 starter rows

      const workflowContent = readFileSync(workflowPath, "utf8");
      expect(workflowContent).toContain("pull_request:");
      expect(workflowContent).toContain("BenkoA/ai-toolkit-evaluation/action@v1");
      expect(workflowContent).toContain("mode: pr");
      expect(workflowContent).not.toContain("schedule:");

      // Modify one file and verify init without --force skips it
      writeFileSync(evalTestPath, "// custom user edit\n", "utf8");
      const t2 = createTestIo();
      const code2 = await runCli(["init"], cwd, t2.io);
      expect(code2).toBe(0);
      expect(t2.stdout()).toContain("skipped (exists): evals/agent.eval.test.ts");
      expect(readFileSync(evalTestPath, "utf8")).toBe("// custom user edit\n");

      // Re-run with --force and verify overwrite
      const t3 = createTestIo();
      const code3 = await runCli(["init", "--force"], cwd, t3.io);
      expect(code3).toBe(0);
      expect(t3.stdout()).toContain("overwrote: evals/agent.eval.test.ts");
      expect(readFileSync(evalTestPath, "utf8")).toContain("TraceRecorder");
    });

    it("supports scaffolding into a custom --dir subdirectory", async () => {
      const cwd = makeTempDir();
      const t = createTestIo();
      const code = await runCli(["init", "--dir=my-evals"], cwd, t.io);
      expect(code).toBe(0);
      expect(existsSync(join(cwd, "my-evals/evals/agent.eval.test.ts"))).toBe(true);
      expect(existsSync(join(cwd, "my-evals/test_cases/golden_cases.csv"))).toBe(true);
      expect(existsSync(join(cwd, "my-evals/.github/workflows/agent-evals.yml"))).toBe(true);
    });

    it("supports --level=1, --level=2, --level=3 and rejects invalid --level=9", async () => {
      const dir1 = makeTempDir();
      const t1 = createTestIo();
      expect(await runCli(["init", "--level=1"], dir1, t1.io)).toBe(0);
      expect(existsSync(join(dir1, "evals/agent.eval.test.ts"))).toBe(true);
      expect(existsSync(join(dir1, "evals/fault-recovery.eval.test.ts"))).toBe(false);
      expect(existsSync(join(dir1, "eval.config.ts"))).toBe(false);

      const dir2 = makeTempDir();
      const t2 = createTestIo();
      expect(await runCli(["init", "--level=2"], dir2, t2.io)).toBe(0);
      expect(existsSync(join(dir2, "evals/agent.eval.test.ts"))).toBe(true);
      expect(existsSync(join(dir2, "evals/fault-recovery.eval.test.ts"))).toBe(true);
      expect(existsSync(join(dir2, "eval.config.ts"))).toBe(true);
      expect(existsSync(join(dir2, "evals/nightly-live.eval.test.ts"))).toBe(false);
      const wf2 = readFileSync(join(dir2, ".github/workflows/agent-evals.yml"), "utf8");
      expect(wf2).toContain("config: eval.config.ts");
      expect(wf2).toContain("branches:\n      - main");
      expect(wf2).not.toContain("schedule:");
      expect(t2.stdout()).toContain("Next steps:");

      const dir3 = makeTempDir();
      const t3 = createTestIo();
      expect(await runCli(["init", "--level=3"], dir3, t3.io)).toBe(0);
      expect(existsSync(join(dir3, "evals/agent.eval.test.ts"))).toBe(true);
      expect(existsSync(join(dir3, "evals/fault-recovery.eval.test.ts"))).toBe(true);
      expect(existsSync(join(dir3, "eval.config.ts"))).toBe(true);
      expect(existsSync(join(dir3, "evals/nightly-live.eval.test.ts"))).toBe(true);
      const wf3 = readFileSync(join(dir3, ".github/workflows/agent-evals.yml"), "utf8");
      expect(wf3).toContain("push:");
      expect(wf3).toContain("schedule:");
      expect(wf3).toContain("nightly");
      expect(wf3).toContain("BenkoA/ai-toolkit-evaluation/action@v1");

      const badIo = createTestIo();
      const badCode = await runCli(["init", "--level=9"], makeTempDir(), badIo.io);
      expect(badCode).toBe(1);
      expect(badIo.stderr()).toContain('invalid --level="9"');
    });

    it("scaffolds level-3 eval tests that typecheck cleanly and pass under Vitest", async () => {
      const cwd = makeTempDir();
      const t = createTestIo();
      const code = await runCli(["init", "--dir=.", "--level=3"], cwd, t.io);
      expect(code).toBe(0);

      symlinkSync(NODE_MODULES_DIR, join(cwd, "node_modules"));
      writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }), "utf8");
      writeFileSync(
        join(cwd, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            paths: {
              "production-agent-testing-kit": [resolve(KIT_ROOT, "src/index.ts")],
              "production-agent-testing-kit/faults": [resolve(KIT_ROOT, "src/entries/faults.ts")],
              "production-agent-testing-kit/grading": [resolve(KIT_ROOT, "src/entries/grading.ts")],
              "production-agent-testing-kit/ci": [resolve(KIT_ROOT, "src/entries/ci.ts")],
            },
          },
          include: ["evals/**/*.ts", "eval.config.ts"],
        }),
        "utf8",
      );
      const vitestConfigPath = join(cwd, "vitest.config.mjs");
      writeFileSync(
        vitestConfigPath,
        `export default {
  resolve: {
    alias: {
      "production-agent-testing-kit/faults": ${JSON.stringify(resolve(KIT_ROOT, "src/entries/faults.ts"))},
      "production-agent-testing-kit/grading": ${JSON.stringify(resolve(KIT_ROOT, "src/entries/grading.ts"))},
      "production-agent-testing-kit/ci": ${JSON.stringify(resolve(KIT_ROOT, "src/entries/ci.ts"))},
      "production-agent-testing-kit": ${JSON.stringify(resolve(KIT_ROOT, "src/index.ts"))},
    },
  },
};
`,
        "utf8",
      );

      execFileSync(resolve(NODE_MODULES_DIR, ".bin/tsc"), ["-p", join(cwd, "tsconfig.json")], {
        cwd,
        encoding: "utf8",
      });

      const vitestOutput = execFileSync(
        resolve(NODE_MODULES_DIR, ".bin/vitest"),
        ["run", "evals/", "--config", vitestConfigPath],
        { cwd, encoding: "utf8" },
      );

      expect(vitestOutput).toContain("4 passed");
      expect(vitestOutput).toContain("9 passed");
    }, 30_000);
  });

  describe("schema", () => {
    it("outputs formatted JSON Schema for eval-report (default), test-case, and trace, and rejects unknown schemas", async () => {
      const cwd = makeTempDir();

      const tDefault = createTestIo();
      expect(await runCli(["schema"], cwd, tDefault.io)).toBe(0);
      const defaultParsed = JSON.parse(tDefault.stdout()) as Record<string, unknown>;
      expect(defaultParsed.title).toBe("EvalSuiteReport");
      expect(defaultParsed.type).toBe("object");

      const tTc = createTestIo();
      expect(await runCli(["schema", "test-case"], cwd, tTc.io)).toBe(0);
      const tcParsed = JSON.parse(tTc.stdout()) as Record<string, unknown>;
      expect(tcParsed.title).toBe("TestCase");

      const tTrace = createTestIo();
      expect(await runCli(["schema", "trace"], cwd, tTrace.io)).toBe(0);
      const traceParsed = JSON.parse(tTrace.stdout()) as Record<string, unknown>;
      expect(traceParsed.title).toBe("Trace");

      const tHelp = createTestIo();
      expect(await runCli(["schema", "--help"], cwd, tHelp.io)).toBe(0);
      expect(tHelp.stdout()).toContain("schema [eval-report|test-case|trace]");

      const tBad = createTestIo();
      expect(await runCli(["schema", "unknown-type"], cwd, tBad.io)).toBe(1);
      expect(tBad.stderr()).toContain('unknown schema "unknown-type"');
    });
  });

  describe("import-trace", () => {
    it("imports an OpenTelemetry trace, auto-redacts PII, and writes default regression-draft file", async () => {
      const cwd = makeTempDir();
      const inputPath = join(cwd, "otel-incident.json");
      writeFileSync(
        inputPath,
        JSON.stringify({
          traceId: "otel_cli_01",
          spans: [
            {
              spanId: "sp1",
              name: "chat gpt-4o-mini",
              startTime: "2026-12-01T12:00:00.000Z",
              endTime: "2026-12-01T12:00:00.200Z",
              attributes: {
                "gen_ai.operation.name": "chat",
                "gen_ai.request.model": "gpt-4o-mini",
                "gen_ai.input.messages": JSON.stringify([
                  { role: "user", content: "Refund order ORD-777 for alice@example.com" },
                ]),
                "gen_ai.output.messages": JSON.stringify([
                  { role: "assistant", content: "Calling issue_refund now." },
                ]),
                "gen_ai.usage.input_tokens": 50,
                "gen_ai.usage.output_tokens": 12,
              },
            },
            {
              spanId: "sp2",
              parentSpanId: "sp1",
              name: "execute_tool issue_refund",
              startTime: "2026-12-01T12:00:00.210Z",
              endTime: "2026-12-01T12:00:00.290Z",
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "issue_refund",
                "gen_ai.tool.idempotency_key": "idem-ord-777",
                "gen_ai.tool.call.arguments": '{"orderId":"ORD-777"}',
                "gen_ai.tool.call.result": '{"refunded":true}',
              },
            },
          ],
        }),
        "utf8",
      );

      const t = createTestIo();
      const code = await runCli(
        [
          "import-trace",
          "otel-incident.json",
          "--format=otel",
          "--case-id=TC-OTEL-99",
          "--write-tools=issue_refund",
          "--added-by=alice",
        ],
        cwd,
        t.io,
      );

      expect(code).toBe(0);
      const outPath = join(cwd, "otel-incident.regression-draft.json");
      expect(existsSync(outPath)).toBe(true);

      const rawOut = readFileSync(outPath, "utf8");
      expect(rawOut).not.toContain("alice@example.com");

      const parsed = JSON.parse(rawOut);
      expect(parsed.trace.redaction.applied).toBe(true);
      expect(parsed.draft.testCase.id).toBe("TC-OTEL-99");
      expect(parsed.draft.testCase.status).toBe("quarantined");
      expect(parsed.draft.testCase.owner).toBe("alice");
      expect(Array.isArray(parsed.draft.needsHuman)).toBe(true);
      expect(parsed.draft.needsHuman.length).toBeGreaterThan(0);

      const toolEvent = parsed.trace.events.find((e: { type: string }) => e.type === "tool_call");
      expect(toolEvent.sideEffect).toBe("write");
    });

    it("imports a Langfuse trace and writes to --out", async () => {
      const cwd = makeTempDir();
      writeFileSync(
        join(cwd, "langfuse.json"),
        JSON.stringify({
          id: "lf_trace_01",
          timestamp: "2026-12-02T10:00:00.000Z",
          input: [{ role: "user", content: "Check order ORD-123" }],
          output: [{ role: "assistant", content: "Order ORD-123 is shipped." }],
          observations: [
            {
              id: "obs_1",
              type: "SPAN",
              name: "lookup_order",
              startTime: "2026-12-02T10:00:00.050Z",
              endTime: "2026-12-02T10:00:00.120Z",
              input: { orderId: "ORD-123" },
              output: { status: "shipped" },
            },
            {
              id: "obs_2",
              type: "GENERATION",
              name: "reply",
              model: "gpt-4o-mini",
              startTime: "2026-12-02T10:00:00.150Z",
              endTime: "2026-12-02T10:00:00.300Z",
              output: "Order ORD-123 is shipped.",
              usage: { input: 40, output: 10 },
            },
          ],
        }),
        "utf8",
      );

      const t = createTestIo();
      const code = await runCli(
        ["import-trace", "langfuse.json", "--format=langfuse", "--out=drafts/lf-draft.json"],
        cwd,
        t.io,
      );

      expect(code).toBe(0);
      const outPath = join(cwd, "drafts/lf-draft.json");
      expect(existsSync(outPath)).toBe(true);

      const parsed = JSON.parse(readFileSync(outPath, "utf8"));
      expect(parsed.trace.traceId).toBe("lf_trace_01");
      expect(parsed.draft.testCase.status).toBe("quarantined");
      expect(parsed.draft.testCase.id).toBe("TC-IMPORT-langfuse");
    });

    it("imports a LangSmith run tree and prints JSON to stdout when --stdout is passed", async () => {
      const cwd = makeTempDir();
      writeFileSync(
        join(cwd, "langsmith.json"),
        JSON.stringify({
          id: "ls_root_1",
          trace_id: "ls_trace_01",
          name: "agent_chain",
          run_type: "chain",
          start_time: "2026-12-03T08:00:00.000Z",
          end_time: "2026-12-03T08:00:01.000Z",
          inputs: { input: "Find invoice INV-500" },
          outputs: { output: "Found invoice INV-500 for $42." },
          child_runs: [
            {
              id: "ls_tool_1",
              trace_id: "ls_trace_01",
              name: "get_invoice",
              run_type: "tool",
              start_time: "2026-12-03T08:00:00.100Z",
              end_time: "2026-12-03T08:00:00.250Z",
              inputs: { invoiceId: "INV-500" },
              outputs: { total: 42 },
            },
            {
              id: "ls_llm_1",
              trace_id: "ls_trace_01",
              name: "ChatOpenAI",
              run_type: "llm",
              start_time: "2026-12-03T08:00:00.300Z",
              end_time: "2026-12-03T08:00:00.700Z",
              extra: { invocation_params: { model: "gpt-4o-mini" } },
              outputs: { text: "Found invoice INV-500 for $42." },
            },
          ],
        }),
        "utf8",
      );

      const t = createTestIo();
      const code = await runCli(
        ["import-trace", "langsmith.json", "--format=langsmith", "--stdout"],
        cwd,
        t.io,
      );

      expect(code).toBe(0);
      expect(existsSync(join(cwd, "langsmith.regression-draft.json"))).toBe(false);

      const parsed = JSON.parse(t.stdout());
      expect(parsed.trace.traceId).toBe("ls_trace_01");
      expect(parsed.draft.testCase.status).toBe("quarantined");
      expect(parsed.draft.needsHuman.length).toBeGreaterThan(0);
    });

    it("fails with exit code 1 when format is invalid, input is missing, or trace fails validation", async () => {
      const cwd = makeTempDir();
      const t1 = createTestIo();
      expect(await runCli(["import-trace", "missing.json", "--format=unknown"], cwd, t1.io)).toBe(1);
      expect(t1.stderr()).toContain("--format must be one of");

      const t2 = createTestIo();
      expect(await runCli(["import-trace", "missing.json", "--format=otel"], cwd, t2.io)).toBe(1);
      expect(t2.stderr()).toContain("input file not found");

      // Write tool without idempotencyKey fails validateTrace
      writeFileSync(
        join(cwd, "invalid-write.json"),
        JSON.stringify({
          traceId: "otel_bad_write",
          spans: [
            {
              spanId: "sp1",
              name: "execute_tool issue_refund",
              startTime: "2026-12-01T12:00:00.000Z",
              endTime: "2026-12-01T12:00:00.100Z",
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "issue_refund",
                "gen_ai.tool.call.arguments": '{"orderId":"ORD-1"}',
                "gen_ai.tool.call.result": '{"ok":true}',
              },
            },
          ],
        }),
        "utf8",
      );
      const t3 = createTestIo();
      expect(
        await runCli(
          ["import-trace", "invalid-write.json", "--format=otel", "--write-tools=issue_refund"],
          cwd,
          t3.io,
        ),
      ).toBe(1);
      expect(t3.stderr()).toContain("failed schema validation");
    });
  });

  describe("bias-check", () => {
    it("returns exit code 0 for an unbiased judge (raw array JSON)", async () => {
      const cwd = makeTempDir();
      writeFileSync(
        join(cwd, "clean-items.json"),
        JSON.stringify([
          { id: "1", outputText: "Order confirmed.", score: 0.9, humanPassed: true },
          { id: "2", outputText: "Your order has been confirmed and will ship tomorrow.", score: 0.85, humanPassed: true },
          { id: "3", outputText: "Order confirmed with tracking number TRK-991029384756 and full receipt details attached.", score: 0.9, humanPassed: true },
          { id: "4", outputText: "No.", score: 0.15, humanPassed: false },
          { id: "5", outputText: "Unfortunately we could not process your request due to an invalid SKU.", score: 0.2, humanPassed: false },
          { id: "6", outputText: "We attempted to look up the item across every warehouse but found nothing and cannot proceed right now.", score: 0.15, humanPassed: false },
        ]),
        "utf8",
      );

      const t = createTestIo();
      const code = await runCli(["bias-check", "clean-items.json"], cwd, t.io);
      expect(code).toBe(0);
      expect(t.stdout()).toContain("PASS");
      expect(t.stdout()).toContain("Pearson r");
      expect(t.stdout()).toContain("Spearman rho");
      expect(t.stdout()).toContain("Within-stratum rho");
    });

    it("returns exit code 1 for a verbosity-biased judge ({ items } wrapper JSON)", async () => {
      const cwd = makeTempDir();
      writeFileSync(
        join(cwd, "biased-items.json"),
        JSON.stringify({
          items: [
            { id: "1", outputText: "Short.", score: 0.1, humanPassed: false },
            { id: "2", outputText: "A slightly longer bluffing answer.", score: 0.35, humanPassed: false },
            { id: "3", outputText: "An even longer verbose explanation that adds lots of filler words without fixing the mistake.", score: 0.65, humanPassed: false },
            { id: "4", outputText: "An extraordinarily long, rambling, overly detailed response padded with repetitive caveats, apologies, and unnecessary commentary that still gets the answer wrong.", score: 0.95, humanPassed: false },
          ],
        }),
        "utf8",
      );

      const t = createTestIo();
      const code = await runCli(
        ["bias-check", "biased-items.json", "--max-verbosity-corr=0.35"],
        cwd,
        t.io,
      );
      expect(code).toBe(1);
      expect(t.stdout()).toContain("FAIL");
      expect(t.stdout()).toContain("Pearson r");
      expect(t.stdout()).toContain("Spearman rho");
      expect(t.stdout()).toContain("Within-stratum rho");
    });

    it("returns exit code 1 on invalid --max-verbosity-corr threshold", async () => {
      const cwd = makeTempDir();
      writeFileSync(join(cwd, "items.json"), "[]", "utf8");
      const t = createTestIo();
      const code = await runCli(
        ["bias-check", "items.json", "--max-verbosity-corr=1.5"],
        cwd,
        t.io,
      );
      expect(code).toBe(1);
      expect(t.stderr()).toContain("--max-verbosity-corr");
    });
  });

  describe("report, check-pii, check-golden, and check-judge subcommands", () => {
    it("runs report --config with --require-real-evidence and --baseline PR diff gating", async () => {
      const cwd = makeTempDir();
      const cfgPath = join(cwd, "sim.config.mjs");
      writeFileSync(
        cfgPath,
        `export default {
          suiteName: "CLI Report Suite",
          target: 0.2,
          cases: [{ id: "c1", title: "Case 1", priority: "blocker", runs: [{ passed: true, simulated: true }] }],
        };\n`,
        "utf8",
      );

      const tPass = createTestIo();
      expect(
        await runCli(["report", `--config=${cfgPath}`, "--out-dir=out-sim", "--enforce-gate"], cwd, tPass.io),
      ).toBe(0);
      expect(existsSync(join(cwd, "out-sim/eval-report.json"))).toBe(true);
      expect(existsSync(join(cwd, "out-sim/wilson-calculator.html"))).toBe(true);

      const tBlockSim = createTestIo();
      expect(
        await runCli(
          ["report", `--config=${cfgPath}`, "--out-dir=out-real", "--enforce-gate", "--require-real-evidence"],
          cwd,
          tBlockSim.io,
        ),
      ).toBe(1);
      expect(tBlockSim.stderr()).toContain("requireRealEvidence");

      const failCfg = join(cwd, "fail.config.mjs");
      writeFileSync(
        failCfg,
        `export default {
          suiteName: "CLI Fail Suite",
          target: 0.2,
          cases: [{ id: "c1", title: "Case 1", priority: "blocker", runs: [{ passed: false, simulated: false }] }],
        };\n`,
        "utf8",
      );
      const tDiffBlock = createTestIo();
      expect(
        await runCli(
          [
            "report",
            `--config=${failCfg}`,
            "--out-dir=out-fail",
            "--baseline=out-sim/eval-report.json",
            "--pr-diff-out=out-fail/pr-diff.md",
            "--enforce-gate",
          ],
          cwd,
          tDiffBlock.io,
        ),
      ).toBe(1);
      expect(existsSync(join(cwd, "out-fail/pr-diff.md"))).toBe(true);
    });

    it("persists and appends results-history.json across 2 custom --config runs and computes --baseline + --pr-diff-out", async () => {
      const cwd = makeTempDir();
      const cfgPass = join(cwd, "custom-pass.config.mjs");
      writeFileSync(
        cfgPass,
        `export default {
          suiteName: "Custom History Suite",
          target: 0.2,
          cases: [
            { id: "custom-a", title: "Custom Case A", priority: "blocker", runs: [{ passed: true, simulated: false }] },
            { id: "custom-b", title: "Custom Case B", priority: "standard", runs: [{ passed: true, simulated: false }] },
          ],
        };\n`,
        "utf8",
      );

      const historyPath = join(cwd, "history/results-history.json");
      const run1Out = join(cwd, "out-run1");
      const t1 = createTestIo();
      expect(
        await runCli(
          [
            "report",
            `--config=${cfgPass}`,
            `--out-dir=${run1Out}`,
            `--history=${historyPath}`,
            "--enforce-gate",
          ],
          cwd,
          t1.io,
        ),
      ).toBe(0);
      expect(existsSync(historyPath)).toBe(true);
      const historyAfter1 = JSON.parse(readFileSync(historyPath, "utf8")) as {
        cases: Record<string, { history: unknown[] }>;
      };
      expect(historyAfter1.cases["custom-a"]?.history).toHaveLength(1);
      expect(historyAfter1.cases["custom-b"]?.history).toHaveLength(1);

      const cfgRegress = join(cwd, "custom-regress.config.mjs");
      writeFileSync(
        cfgRegress,
        `export default {
          suiteName: "Custom History Suite",
          target: 0.2,
          cases: [
            { id: "custom-a", title: "Custom Case A", priority: "blocker", runs: [{ passed: true, simulated: false }] },
            { id: "custom-b", title: "Custom Case B", priority: "standard", runs: [{ passed: false, simulated: false }] },
          ],
        };\n`,
        "utf8",
      );

      const run2Out = join(cwd, "out-run2");
      const prDiffOut = join(cwd, "out-run2/custom-pr-diff.md");
      const t2 = createTestIo();
      expect(
        await runCli(
          [
            "report",
            `--config=${cfgRegress}`,
            `--out-dir=${run2Out}`,
            `--history=${historyPath}`,
            `--baseline=${join(run1Out, "eval-report.json")}`,
            `--pr-diff-out=${prDiffOut}`,
          ],
          cwd,
          t2.io,
        ),
      ).toBe(0);

      const historyAfter2 = JSON.parse(readFileSync(historyPath, "utf8")) as {
        cases: Record<string, { history: unknown[] }>;
      };
      expect(historyAfter2.cases["custom-a"]?.history).toHaveLength(2);
      expect(historyAfter2.cases["custom-b"]?.history).toHaveLength(2);

      expect(existsSync(prDiffOut)).toBe(true);
      const prDiffMd = readFileSync(prDiffOut, "utf8");
      expect(prDiffMd).toContain("custom-b");
      expect(t2.stdout()).toContain("PR Diff Verdict:");
    });

    it("runs check-pii, check-golden, and check-judge cleanly on scaffolded workspace", async () => {
      const cwd = makeTempDir();
      const tInit = createTestIo();
      expect(await runCli(["init", "--dir=."], cwd, tInit.io)).toBe(0);

      const tPii = createTestIo();
      expect(await runCli(["check-pii"], cwd, tPii.io)).toBe(0);
      expect(tPii.stdout()).toContain("PASS");

      const tGolden = createTestIo();
      expect(await runCli(["check-golden"], cwd, tGolden.io)).toBe(0);
      expect(tGolden.stdout()).toContain("PASS");

      const tJudgeSoft = createTestIo();
      expect(await runCli(["check-judge"], cwd, tJudgeSoft.io)).toBe(0);
      expect(tJudgeSoft.stdout()).toContain("PENDING_HUMAN_LABELS");

      const tJudgeStrict = createTestIo();
      expect(await runCli(["check-judge", "--require-human-labels"], cwd, tJudgeStrict.io)).toBe(1);
    });

    it("runs cassette-diff (pass, --require-rationale block, --fail-on-content-change block, --json)", async () => {
      const cwd = makeTempDir();
      const mkCassette = (outputText: string, inputTokens: number) => ({
        schemaVersion: 1,
        entries: {
          k1: {
            key: "k1",
            recordedAt: "2026-12-30T00:00:00.000Z",
            requestSummary: { model: "gpt-4o", temperature: 0, messageCount: 1, promptPreview: "hi" },
            response: {
              outputText,
              toolCalls: [],
              finishReason: "stop",
              model: "gpt-4o",
              usage: { inputTokens, outputTokens: 5 },
            },
            estimatedCostUsd: 0.001,
          },
        },
      });
      writeFileSync(join(cwd, "before.json"), JSON.stringify(mkCassette("hello", 10)), "utf8");
      writeFileSync(join(cwd, "after-content.json"), JSON.stringify(mkCassette("changed", 10)), "utf8");
      writeFileSync(join(cwd, "after-meta.json"), JSON.stringify(mkCassette("hello", 20)), "utf8");

      // Metadata-only diff passes with --require-rationale and --fail-on-content-change
      const tPass = createTestIo();
      expect(
        await runCli(
          ["cassette-diff", "before.json", "after-meta.json", "--require-rationale", "--fail-on-content-change"],
          cwd,
          tPass.io,
        ),
      ).toBe(0);
      expect(tPass.stdout()).toContain("metadata-only");

      // Content change blocked by --require-rationale without rationale
      const tReqBlock = createTestIo();
      expect(
        await runCli(["cassette-diff", "before.json", "after-content.json", "--require-rationale"], cwd, tReqBlock.io),
      ).toBe(1);
      expect(tReqBlock.stderr()).toContain("--rationale");

      // Content change passes --require-rationale when rationale supplied
      const tReqPass = createTestIo();
      expect(
        await runCli(
          ["cassette-diff", "before.json", "after-content.json", "--require-rationale", "--rationale=Approved copy update"],
          cwd,
          tReqPass.io,
        ),
      ).toBe(0);
      expect(tReqPass.stdout()).toContain("Approved copy update");

      // --fail-on-content-change blocks even with rationale
      const tContentBlock = createTestIo();
      expect(
        await runCli(
          ["cassette-diff", "before.json", "after-content.json", "--fail-on-content-change", "--rationale=Still blocked"],
          cwd,
          tContentBlock.io,
        ),
      ).toBe(1);
      expect(tContentBlock.stderr()).toContain("content change");

      // --json outputs machine-readable diff
      const tJson = createTestIo();
      expect(
        await runCli(["cassette-diff", "before.json", "after-content.json", "--json"], cwd, tJson.io),
      ).toBe(0);
      const parsed = JSON.parse(tJson.stdout()) as { contentChangeCount: number; requiresManualReview: boolean };
      expect(parsed.contentChangeCount).toBeGreaterThanOrEqual(1);
      expect(parsed.requiresManualReview).toBe(true);
    });

    it("runs bias-check --stability, init --level=2 --pre-commit, and fails check-pii on missing explicit dir", async () => {
      const cwd = makeTempDir();

      // bias-check --stability PASS
      const stableFile = join(cwd, "stable-runs.json");
      writeFileSync(
        stableFile,
        JSON.stringify([
          { id: "ex-1", expectedPassed: true, runs: [{ passed: true, logprobMargin: 1.5 }, { passed: true, logprobMargin: 1.4 }] },
        ]),
        "utf8",
      );
      const tStable = createTestIo();
      expect(await runCli(["bias-check", "--stability", stableFile], cwd, tStable.io)).toBe(0);
      expect(tStable.stdout()).toContain("PASS");

      // bias-check --stability FAIL
      const unstableFile = join(cwd, "unstable-runs.json");
      writeFileSync(
        unstableFile,
        JSON.stringify({
          runs: [{ id: "ex-2", expectedPassed: true, runs: [{ passed: true }, { passed: false }] }],
        }),
        "utf8",
      );
      const tUnstable = createTestIo();
      expect(await runCli(["bias-check", "--stability", unstableFile], cwd, tUnstable.io)).toBe(1);
      expect(tUnstable.stdout()).toContain("FAIL");

      // init --level=2 --pre-commit creates canary suite and pre-commit hook
      const scaffoldDir = makeTempDir();
      const tInit = createTestIo();
      expect(await runCli(["init", "--dir=.", "--level=2", "--pre-commit"], scaffoldDir, tInit.io)).toBe(0);
      expect(existsSync(join(scaffoldDir, "evals/canary.eval.test.ts"))).toBe(true);
      expect(existsSync(join(scaffoldDir, "evals/fault-recovery.eval.test.ts"))).toBe(true);
      expect(existsSync(join(scaffoldDir, ".githooks/pre-commit"))).toBe(true);

      // check-pii fails on missing explicit directory
      const tMissing = createTestIo();
      expect(await runCli(["check-pii", "nonexistent-fixtures"], cwd, tMissing.io)).toBe(1);
    });
  });
});
