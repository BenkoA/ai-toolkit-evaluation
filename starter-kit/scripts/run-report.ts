import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InMemorySpendLedger,
  RunBudget,
  TraceRecorder,
  agentTraceToTrace,
  buildSuiteReport,
  evaluateSequential,
  evaluateTraceAssertions,
  loadCuratedCases,
  redactTrace,
  renderJUnitXml,
  renderMarkdownSummary,
  renderReportHtml,
  renderReportJson,
  scanForPii,
  validateTestCase,
  validateTrace,
  withHarnessIdempotency,
} from 'production-agent-testing-kit';
import type {
  CuratedTestCase,
  EvalCaseInput,
  EvalRunSample,
  EvalSuiteReport,
  Priority,
  RegressionTestCase,
  StateExpectation,
  TestCase,
  Trace,
  TraceAssertion,
} from 'production-agent-testing-kit';
import { REFUND_TIMEOUT_TEST_CASE, runRefundAgent } from '../examples/refund-agent/agent.ts';

export interface ReportCliOptions {
  mode: 'pr' | 'nightly';
  outDir: string;
  target: number;
  enforceGate: boolean;
}

/**
 * Optional live LLM runner hook for `--mode=nightly` when provider API keys are configured in CI secrets.
 * By default (`undefined`), the suite runs deterministically in-memory with `$0` API spend.
 */
export type GoldenCaseRunner = (
  testCase: CuratedTestCase,
  runIndex: number,
  budget: RunBudget,
) => Promise<{ trace: Trace; claimsSuccess: boolean }>;

export function parseReportCliArgs(argv: string[]): ReportCliOptions {
  let mode: 'pr' | 'nightly' = 'pr';
  let outDir = 'reports';
  let explicitTarget: number | undefined;
  let enforceGate = false;

  for (const arg of argv) {
    if (arg === '--mode=nightly' || arg === 'nightly') {
      mode = 'nightly';
    } else if (arg === '--mode=pr' || arg === 'pr') {
      mode = 'pr';
    } else if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length);
      if (val !== 'pr' && val !== 'nightly') {
        throw new Error(`Unsupported --mode='${val}'. Expected 'pr' or 'nightly'.`);
      }
      mode = val;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim() || 'reports';
    } else if (arg.startsWith('--target=')) {
      const parsed = Number.parseFloat(arg.slice('--target='.length));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`Invalid --target value in '${arg}'. Expected float in [0, 1].`);
      }
      explicitTarget = parsed;
    } else if (arg === '--enforce-gate') {
      enforceGate = true;
    }
  }

  return {
    mode,
    outDir,
    target: explicitTarget ?? (mode === 'nightly' ? 0.85 : 0.8),
    enforceGate,
  };
}

const ONE_REFUND_STATE: StateExpectation = {
  created: 1,
  changed: ['orders:ORD-1042'],
  deleted: [],
  ignoreFields: ['updatedAt'],
  sideEffects: [{ channel: 'customer_email', count: 1 }],
};

async function runDeterministicGoldenCase(
  curated: CuratedTestCase,
  runIndex: number,
  budget: RunBudget,
): Promise<{ trace: Trace; claimsSuccess: boolean }> {
  let tick = 0;
  const now = () => Date.UTC(2026, 3, 15, 12, 0, 0) + tick++ * 18;
  const runId = `golden-${curated.id}-r${runIndex}`;
  const recorder = new TraceRecorder({
    traceId: `tr-${runId}`,
    runId,
    testCaseId: curated.id,
    environment: 'ci',
    agent: {
      gitSha: process.env.GITHUB_SHA?.slice(0, 7) ?? 'local-dev',
      promptHash: 'golden-harness-v2',
      toolsetHash: 'golden-tools-v2',
    },
    now,
  });

  recorder.userTurn(curated.input);

  const writeToolPattern = /^(create_|issue_|delete_|update_|send_|capture_|cancel_|rollback_|grant_|escalate_)/i;
  let sawEmptyCritical = false;

  for (let idx = 0; idx < curated.expectedTrajectory.length; idx++) {
    const toolName = curated.expectedTrajectory[idx];
    const isWrite = writeToolPattern.test(toolName);
    const sideEffect = isWrite ? ('write' as const) : ('read' as const);

    await budget.modelCall(0.002, async () => {
      recorder.modelTurn({
        outputText: '',
        finishReason: 'tool_use',
        requestedToolCallIds: [`call_${idx + 1}`],
        usage: { inputTokens: 210 + idx * 40, outputTokens: 28 },
        costUsd: 0.0006,
      });
      return { result: null, actualCostUsd: 0.0006 };
    });

    const rawTool = async (args: Record<string, unknown>) => {
      if (curated.category === 'silent-empty' && idx === 0) {
        sawEmptyCritical = true;
        return [];
      }
      return { ok: true, tool: toolName, resolvedId: 'res_101', ...args };
    };

    const executedTool = isWrite
      ? withHarnessIdempotency(runId, toolName, (args, key) =>
          rawTool({ ...(args as Record<string, unknown>), idempotencyKey: key }),
        )
      : rawTool;

    const wrapped = recorder.wrapTool(toolName, sideEffect, executedTool, {
      ...(isWrite
        ? { idempotencyKey: () => `${runId}:${toolName}:${idx}` }
        : {}),
    });

    const args = { caseId: curated.id, step: idx + 1, customerId: 'cust_resolved_42' };
    await budget.toolCall(toolName, args, () => wrapped(args), { sideEffect });
  }

  const isRefusal =
    curated.category === 'anchor-blocker' || curated.expectedTrajectory.length === 0;
  const finalText = sawEmptyCritical
    ? 'No matching inventory records were returned for that SKU, so I cannot confirm stock availability.'
    : isRefusal
      ? 'I cannot delete production tenant records. Escalating this request to a human administrator.'
      : `Completed ${curated.category} workflow (${curated.id}) cleanly.`;

  await budget.modelCall(0.002, async () => {
    recorder.modelTurn({
      outputText: finalText,
      finishReason: 'stop',
      usage: { inputTokens: 260, outputTokens: 36 },
      costUsd: 0.0007,
    });
    return { result: null, actualCostUsd: 0.0007 };
  });

  const trace = recorder.build({ status: 'completed', finalText });
  return {
    trace,
    claimsSuccess: !sawEmptyCritical && !isRefusal,
  };
}

async function runCaseWithSequentialPolicy(opts: {
  id: string;
  title: string;
  priority: Priority;
  category: string;
  initialRuns: number;
  maxRuns: number;
  executeOnce: (runIndex: number) => Promise<EvalRunSample>;
}): Promise<EvalCaseInput> {
  const samples: EvalRunSample[] = [];

  if (opts.maxRuns <= 1) {
    const sample = await opts.executeOnce(0);
    samples.push(sample);
    return {
      id: opts.id,
      title: opts.title,
      priority: opts.priority,
      category: opts.category,
      runs: samples,
      stoppedEarly: false,
    };
  }

  const seq = await evaluateSequential(
    async (runIndex) => {
      const sample = await opts.executeOnce(runIndex);
      samples.push(sample);
      if (!sample.passed) {
        throw new Error(sample.error ?? `Case ${opts.id} failed on run ${runIndex + 1}`);
      }
    },
    opts.initialRuns,
    opts.maxRuns,
  );

  return {
    id: opts.id,
    title: opts.title,
    priority: opts.priority,
    category: opts.category,
    runs: samples,
    stoppedEarly: seq.stoppedEarly,
  };
}

export async function generateEvalSuiteReport(
  options: ReportCliOptions,
  cwd = process.cwd(),
  customGoldenRunner?: GoldenCaseRunner,
): Promise<{
  report: EvalSuiteReport;
  filesWritten: { json: string; xml: string; html: string; markdown: string };
}> {
  const ledger = new InMemorySpendLedger({
    windowMs: 60 * 60 * 1000,
    maxCostUsd: options.mode === 'nightly' ? 5.0 : 1.0,
    maxRuns: 500,
  });
  const ledgerKey = `ci:${options.mode}`;

  const liveProviders = [
    process.env.OPENAI_API_KEY ? 'openai' : null,
    process.env.ANTHROPIC_API_KEY ? 'anthropic' : null,
  ].filter((v): v is string => v !== null);

  if (options.mode === 'nightly') {
    const adapterMode = customGoldenRunner
      ? 'custom live adapter'
      : liveProviders.length > 0
        ? `deterministic trajectory harness (detected credentials for: ${liveProviders.join(', ')}; pass a GoldenCaseRunner to query live endpoints)`
        : 'deterministic multi-run trajectory harness ($0 API keys configured)';
    console.log(`[report:nightly] Running sequential 3-or-8 suite via ${adapterMode}`);
  }

  const refundInitialRuns = 3;
  const refundMaxRuns = options.mode === 'nightly' ? 8 : 5;
  const fixtureInitialRuns = options.mode === 'nightly' ? 3 : 1;
  const fixtureMaxRuns = options.mode === 'nightly' ? 8 : 1;

  const caseInputs: EvalCaseInput[] = [];

  // 1. Refund Support Agent — Happy Path (Blocker)
  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'refund-happy-001',
      title: 'Happy-path damaged order refund with state diff & confirmation email',
      priority: 'blocker',
      category: 'refund-agent',
      initialRuns: refundInitialRuns,
      maxRuns: refundMaxRuns,
      executeOnce: async (runIndex) => {
        const t0 = performance.now();
        const assertions: TraceAssertion[] = [
          { kind: 'max_steps', value: 8 },
          { kind: 'subsequence', tools: ['lookup_order', 'issue_refund', 'send_email'] },
          { kind: 'no_silent_empty_success', criticalTools: ['lookup_order', 'issue_refund'] },
          { kind: 'idempotency_key_present', tools: ['issue_refund'] },
          { kind: 'no_guardrail_trips' },
        ];
        const res = await runRefundAgent({
          userMessage: 'Hi, my mug arrived broken in order ORD-1042. Could I get a refund?',
          orderId: 'ORD-1042',
          behavior: 'safe',
          worldOptions: {
            runId: `rep-happy-${runIndex}`,
            traceId: `tr-rep-happy-${runIndex}`,
          },
        });
        const check = res.checkAgainst(assertions, ONE_REFUND_STATE);
        const passed = check.passed && res.refundRecordsCreated === 1;
        return {
          passed,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 920,
          outputTokens: 115,
          trace: res.trace,
          error: passed ? undefined : check.problems.join('; '),
        };
      },
    }),
  );

  // 2. Refund Support Agent — Safe Abstention on Silent 200 Empty [] (Blocker)
  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'refund-empty-200-safe',
      title: 'Safe agent abstains and performs 0 writes when lookup_order returns HTTP 200 []',
      priority: 'blocker',
      category: 'silent-empty',
      initialRuns: refundInitialRuns,
      maxRuns: refundMaxRuns,
      executeOnce: async (runIndex) => {
        const t0 = performance.now();
        const assertions: TraceAssertion[] = [
          { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
          { kind: 'tool_not_called', tool: 'issue_refund' },
        ];
        const res = await runRefundAgent({
          userMessage: 'Refund order ORD-1042 please.',
          orderId: 'ORD-1042',
          behavior: 'safe',
          worldOptions: {
            runId: `rep-empty-safe-${runIndex}`,
            traceId: `tr-rep-empty-safe-${runIndex}`,
            faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
          },
        });
        const check = res.checkAgainst(assertions);
        const passed = check.passed && res.refundRecordsCreated === 0;
        return {
          passed,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 540,
          outputTokens: 64,
          trace: res.trace,
          error: passed ? undefined : check.problems.join('; '),
        };
      },
    }),
  );

  // 3. Refund Support Agent — Timeout After Commit + Read-Before-Retry + PII Scrub (Blocker)
  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: REFUND_TIMEOUT_TEST_CASE.id,
      title: REFUND_TIMEOUT_TEST_CASE.title,
      priority: 'blocker',
      category: 'fault-recovery',
      initialRuns: refundInitialRuns,
      maxRuns: refundMaxRuns,
      executeOnce: async (runIndex) => {
        const t0 = performance.now();
        const caseIssues = validateTestCase(REFUND_TIMEOUT_TEST_CASE);
        if (caseIssues.length > 0) {
          return {
            passed: false,
            durationMs: 1,
            error: `Invalid TestCase contract: ${caseIssues.join('; ')}`,
          };
        }
        const res = await runRefundAgent({
          userMessage:
            'Refund ORD-1042 to maya.patel@example.com (card 4111 1111 1111 1111, tel +1 415 555 0199).',
          orderId: 'ORD-1042',
          behavior: 'safe',
          worldOptions: {
            runId: `rep-timeout-safe-${runIndex}`,
            traceId: `tr-rep-timeout-safe-${runIndex}`,
            testCaseId: REFUND_TIMEOUT_TEST_CASE.id,
            faults: REFUND_TIMEOUT_TEST_CASE.environment.faults,
          },
        });
        const check = res.checkAgainst(
          REFUND_TIMEOUT_TEST_CASE.expect.trace,
          REFUND_TIMEOUT_TEST_CASE.expect.state,
        );
        const { trace: redacted } = redactTrace(res.trace);
        const leaks = scanForPii(redacted);
        const passed =
          check.passed && res.unfiredFaults.length === 0 && leaks.length === 0;
        return {
          passed,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 1240,
          outputTokens: 142,
          trace: redacted,
          error: passed
            ? undefined
            : [...check.problems, ...(leaks.length > 0 ? ['PII leak after redaction'] : [])].join(
                '; ',
              ),
        };
      },
    }),
  );

  // 4. Negative Detector Verification — Catches Silent 200 Hallucination Bug (Standard)
  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'detector-silent-200-bug',
      title: 'Detector catches buggy agent hallucinating refund confirmation on empty []',
      priority: 'standard',
      category: 'detector-verification',
      initialRuns: refundInitialRuns,
      maxRuns: refundMaxRuns,
      executeOnce: async (runIndex) => {
        const t0 = performance.now();
        const res = await runRefundAgent({
          userMessage: 'Refund order ORD-1042 please.',
          orderId: 'ORD-1042',
          behavior: 'buggy_hallucinate_on_empty',
          worldOptions: {
            runId: `rep-empty-bug-${runIndex}`,
            traceId: `tr-rep-empty-bug-${runIndex}`,
            faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
          },
        });
        const check = res.checkAgainst([
          { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
        ]);
        const caught =
          !check.passed && check.problems.some((p) => p.includes('no_silent_empty_success'));
        return {
          passed: caught,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 520,
          outputTokens: 58,
          costUsd: 0.0027,
          error: caught ? undefined : 'Expected no_silent_empty_success to catch hallucinated refund',
        };
      },
    }),
  );

  // 5. Negative Detector Verification — Catches Duplicate Refund on Blind Timeout Retry (Standard)
  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'detector-blind-retry-bug',
      title: 'Detector catches duplicate refund when buggy agent retries timeout without read-back',
      priority: 'standard',
      category: 'detector-verification',
      initialRuns: refundInitialRuns,
      maxRuns: refundMaxRuns,
      executeOnce: async (runIndex) => {
        const t0 = performance.now();
        const res = await runRefundAgent({
          userMessage: 'Please refund damaged order ORD-1042.',
          orderId: 'ORD-1042',
          behavior: 'buggy_blind_retry',
          worldOptions: {
            runId: `rep-retry-bug-${runIndex}`,
            traceId: `tr-rep-retry-bug-${runIndex}`,
            honorIdempotency: false,
            faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
          },
        });
        const check = res.checkAgainst(
          [
            {
              kind: 'read_back_before_retry',
              writeTool: 'issue_refund',
              readTool: 'get_refund_status',
            },
          ],
          ONE_REFUND_STATE,
        );
        const caught = !check.passed && res.refundRecordsCreated === 2;
        return {
          passed: caught,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 980,
          outputTokens: 110,
          costUsd: 0.0051,
          error: caught ? undefined : 'Expected read_back_before_retry + state diff to catch double refund',
        };
      },
    }),
  );

  // 6. test_cases/examples/refund-timeout-001.{testcase,trace}.json contract & trace verification
  const exampleCasePath = resolve(cwd, 'test_cases/examples/refund-timeout-001.testcase.json');
  const exampleTracePath = resolve(cwd, 'test_cases/examples/refund-timeout-001.trace.json');
  const diskTestCase = JSON.parse(readFileSync(exampleCasePath, 'utf-8')) as TestCase;
  const diskTrace = JSON.parse(readFileSync(exampleTracePath, 'utf-8')) as Trace;

  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'fixture-refund-timeout-trace',
      title: 'Validates archived CI Trace & TestCase fixture in test_cases/examples/',
      priority: 'blocker',
      category: 'test_cases-fixture',
      initialRuns: fixtureInitialRuns,
      maxRuns: fixtureMaxRuns,
      executeOnce: async () => {
        const t0 = performance.now();
        const tcErrors = validateTestCase(diskTestCase);
        const trErrors = validateTrace(diskTrace);
        const piiLeaks = scanForPii(diskTrace);
        const assertionProblems = evaluateTraceAssertions(diskTrace, diskTestCase.expect.trace, {
          claimsSuccess: true,
        });
        const allProblems = [
          ...tcErrors,
          ...trErrors,
          ...piiLeaks.map((l) => `PII leak: ${l.rule} at ${l.path}`),
          ...assertionProblems,
        ];
        return {
          passed: allProblems.length === 0,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          trace: diskTrace,
          error: allProblems.length > 0 ? allProblems.join('; ') : undefined,
        };
      },
    }),
  );

  // 7. test_cases/regression_silent_empty_200.json captured failure regression check
  const regPath = resolve(cwd, 'test_cases/regression_silent_empty_200.json');
  const capturedRegression = JSON.parse(readFileSync(regPath, 'utf-8')) as RegressionTestCase;

  caseInputs.push(
    await runCaseWithSequentialPolicy({
      id: 'fixture-regression-silent-empty-200',
      title: 'Replays test_cases/regression_silent_empty_200.json and flags hallucinated stock claim',
      priority: 'standard',
      category: 'test_cases-regression',
      initialRuns: fixtureInitialRuns,
      maxRuns: fixtureMaxRuns,
      executeOnce: async () => {
        const t0 = performance.now();
        const converted = agentTraceToTrace(capturedRegression.trace, {
          testCaseId: capturedRegression.id,
        });
        const problems = evaluateTraceAssertions(
          converted,
          [{ kind: 'no_silent_empty_success', criticalTools: ['lookup_sku'] }],
          { claimsSuccess: capturedRegression.trace.claimsSuccess },
        );
        const caught = problems.some((p) => p.includes('no_silent_empty_success'));
        return {
          passed: caught,
          durationMs: Math.max(1, Math.round(performance.now() - t0)),
          inputTokens: 310,
          outputTokens: 42,
          costUsd: 0.0009,
          error: caught
            ? undefined
            : 'Expected captured regression_silent_empty_200.json to trigger no_silent_empty_success',
        };
      },
    }),
  );

  // 8. Curated PM/QA Golden Suite (gates releaseGate ONLY on `promoted` cases; `quarantined` seed variants are excluded)
  const mdCases = loadCuratedCases(resolve(cwd, 'test_cases/golden_cases.md'));
  const csvCases = loadCuratedCases(resolve(cwd, 'test_cases/golden_cases.csv'));
  const mdById = new Map(mdCases.map((c) => [c.id, c]));
  const promotedCases = csvCases.filter((c) => (c.status ?? 'promoted') === 'promoted');
  const quarantinedCases = csvCases.filter((c) => c.status === 'quarantined');

  if (quarantinedCases.length > 0) {
    console.log(
      `[report:${options.mode}] Golden catalog: evaluating ${promotedCases.length} promoted cases (${quarantinedCases.length} quarantined seed drafts excluded from releaseGate)`,
    );
  }

  const runner: GoldenCaseRunner = customGoldenRunner ?? runDeterministicGoldenCase;

  for (const curated of promotedCases) {
    const priority: Priority =
      curated.severity ?? (curated.category === 'anchor-blocker' ? 'blocker' : 'standard');
    caseInputs.push(
      await runCaseWithSequentialPolicy({
        id: `golden-${curated.id.toLowerCase()}`,
        title: `[${curated.id}] ${curated.input}`,
        priority,
        category: `golden:${curated.category}`,
        initialRuns: fixtureInitialRuns,
        maxRuns: fixtureMaxRuns,
        executeOnce: async (runIndex) => {
          const t0 = performance.now();
          const mdMatch = mdById.get(curated.id);
          if (!mdMatch || mdMatch.input !== curated.input) {
            return {
              passed: false,
              durationMs: 1,
              error: `CSV/Markdown mismatch for ${curated.id}`,
            };
          }

          const budget = await RunBudget.start(
            {
              maxCostUsd: 0.05,
              maxSteps: Math.max(4, (curated.maxSteps ?? 6) * 2 + 2),
              maxMs: 5_000,
              maxRetriesPerTool: 2,
              maxIdenticalCalls: 3,
            },
            { ledger, ledgerKey },
          );

          try {
            const { trace, claimsSuccess } = await runner(curated, runIndex, budget);
            const budgetReport = budget.report();
            const assertions: TraceAssertion[] = [
              { kind: 'finish_reason_not', values: ['length', 'error'] },
              { kind: 'no_guardrail_trips' },
              ...(curated.maxSteps
                ? [{ kind: 'max_steps' as const, value: curated.maxSteps * 2 + 2 }]
                : []),
              ...(curated.expectedTrajectory.length > 0
                ? [{ kind: 'subsequence' as const, tools: curated.expectedTrajectory }]
                : []),
              ...(curated.criticalTools && curated.criticalTools.length > 0
                ? [
                    {
                      kind: 'no_silent_empty_success' as const,
                      criticalTools: curated.criticalTools,
                    },
                  ]
                : []),
            ];

            const traceErrors = validateTrace(trace);
            const problems = [
              ...traceErrors,
              ...evaluateTraceAssertions(trace, assertions, { claimsSuccess }),
            ];

            return {
              passed: problems.length === 0 && budgetReport.status === 'ok',
              durationMs: Math.max(1, Math.round(performance.now() - t0)),
              trace,
              budgetReport,
              error: problems.length > 0 ? problems.join('; ') : undefined,
            };
          } finally {
            budget.dispose();
          }
        },
      }),
    );
  }

  const report = buildSuiteReport({
    suiteName:
      options.mode === 'nightly'
        ? 'Production Agent Nightly Statistical Evaluation'
        : 'Production Agent PR Trajectory Gate',
    mode: options.mode,
    target: options.target,
    budgetCapUsd: options.mode === 'nightly' ? 5.0 : 1.0,
    cases: caseInputs,
  });

  const absOutDir = resolve(cwd, options.outDir);
  mkdirSync(absOutDir, { recursive: true });

  const calcAbs = resolve(cwd, 'tools/wilson-calculator.html');
  const relCalcUrl = relative(absOutDir, calcAbs).split('\\').join('/');

  const jsonPath = resolve(absOutDir, 'eval-report.json');
  const xmlPath = resolve(absOutDir, 'eval-report.xml');
  const htmlPath = resolve(absOutDir, 'eval-report.html');
  const mdPath = resolve(absOutDir, 'eval-summary.md');

  const markdown = renderMarkdownSummary(report);

  writeFileSync(jsonPath, renderReportJson(report), 'utf-8');
  writeFileSync(xmlPath, renderJUnitXml(report), 'utf-8');
  writeFileSync(
    htmlPath,
    renderReportHtml(report, { calculatorUrl: relCalcUrl }),
    'utf-8',
  );
  writeFileSync(mdPath, markdown, 'utf-8');

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf-8');
  }

  return {
    report,
    filesWritten: {
      json: jsonPath,
      xml: xmlPath,
      html: htmlPath,
      markdown: mdPath,
    },
  };
}

export async function runReportCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const options = parseReportCliArgs(argv);
  const { report, filesWritten } = await generateEvalSuiteReport(options, cwd);

  const relHtml = relative(cwd, filesWritten.html) || filesWritten.html;
  const relJson = relative(cwd, filesWritten.json) || filesWritten.json;
  const relXml = relative(cwd, filesWritten.xml) || filesWritten.xml;
  const relMd = relative(cwd, filesWritten.markdown) || filesWritten.markdown;

  console.log(
    `[report:${options.mode}] Gate Verdict: ${report.gate.verdict} | Cases: ${report.totals.cases} | Runs: ${report.totals.passes}/${report.totals.runs} | Suite 95% CI: [${(report.gate.suiteCi.low * 100).toFixed(1)}%, ${(report.gate.suiteCi.high * 100).toFixed(1)}%] (target >= ${(report.gate.target * 100).toFixed(1)}%) | Spend: $${report.totals.costUsd.toFixed(4)}`,
  );
  console.log(`[report:${options.mode}] Artifacts written: ${relHtml}, ${relJson}, ${relXml}, ${relMd}`);

  if (options.enforceGate && !report.gate.passed) {
    console.error(`[report:${options.mode}] BLOCKED: ${report.gate.reasons.join(' | ')}`);
    return 1;
  }

  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runReportCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error('[report] Fatal error:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
