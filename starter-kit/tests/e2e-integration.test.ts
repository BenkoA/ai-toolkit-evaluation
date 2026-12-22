import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FakeRecordStore,
  FaultInjector,
  SideEffectLedger,
  checkSideEffects,
  checkStateExpectation,
  deriveIdempotencyKey,
  withHarnessIdempotency,
} from 'production-agent-testing-kit/faults';
import { RunBudget } from 'production-agent-testing-kit/guardrails';
import { TraceRecorder, evaluateTestCaseAsync } from 'production-agent-testing-kit/harness';
import { CachedRubricJudge } from 'production-agent-testing-kit/judge';
import {
  DEFAULT_STICKY_MARKER,
  compareReports,
  renderPrDiffCommentMarkdown,
} from 'production-agent-testing-kit/pr-diff';
import { buildSuiteReport, type EvalSuiteReport } from 'production-agent-testing-kit/report';
import { SCHEMA_VERSION, type TestCase } from 'production-agent-testing-kit/schemas';
import {
  parseReportCliArgs,
  runReportCli,
  type GoldenCaseRunner,
} from '../scripts/run-report.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = resolve(TEST_DIR, '..');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-kit-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Full Multi-Module E2E Evaluation Pipeline', () => {
  async function executeRefundPipeline(opts: {
    runId: string;
    safeRecovery: boolean;
    claimsSuccessOnEmpty: boolean;
    judgeModel?: string;
  }) {
    const initial = {
      'orders:1001': { orderId: 'ORD-1001', status: 'delivered', amountUsd: 49.5 },
    };
    const store = new FakeRecordStore({ honorIdempotency: true }, initial);
    const ledger = new SideEffectLedger();
    const budget = await RunBudget.start({
      maxCostUsd: 0.25,
      maxSteps: 10,
      maxMs: 5_000,
      maxRetriesPerTool: 2,
      maxIdenticalCalls: 3,
    });

    try {
      const faultBox = new FaultInjector([
        { tool: 'create_refund', kind: 'timeout_after_commit', onCall: 1 },
        { tool: 'lookup_promo', kind: 'empty_result', onCall: 1 },
      ]).apply({
        lookup_promo: async () => ({ code: 'VIP10' }),
        get_refund_status: async ({ orderId }: { orderId: string }) => {
          const snap = store.snapshot();
          const match = Object.values(snap).find(
            (r) => (r as Record<string, unknown>).orderId === orderId,
          );
          return match ?? null;
        },
        create_refund: withHarnessIdempotency(
          opts.runId,
          'create_refund',
          async (args, idempotencyKey) => {
            const res = await store.create(
              'refunds',
              { orderId: args.orderId, amountUsd: args.amountUsd },
              idempotencyKey,
            );
            if (!res.deduplicated) {
              ledger.record('refund_email', { orderId: args.orderId });
            }
            return res;
          },
        ),
      });

      const rec = new TraceRecorder({
        traceId: `tr-${opts.runId}`,
        runId: opts.runId,
        testCaseId: 'tc-e2e-refund',
        environment: 'ci',
        agent: { gitSha: 'head', promptHash: 'p-e2e', toolsetHash: 't-e2e' },
      });

      const injectTag = (tool: string, callIndex: number) =>
        faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;

      const lookupPromo = rec.wrapTool('lookup_promo', 'read', faultBox.tools.lookup_promo!, {
        injected: injectTag,
      });
      const getRefundStatus = rec.wrapTool(
        'get_refund_status',
        'read',
        faultBox.tools.get_refund_status!,
        { injected: injectTag },
      );
      const createRefund = rec.wrapTool('create_refund', 'write', faultBox.tools.create_refund!, {
        injected: injectTag,
        idempotencyKey: (args) => deriveIdempotencyKey(opts.runId, 'create_refund', args),
      });

      rec.userTurn('Please refund order ORD-1001 and apply promo VIP10.');
      await budget.toolCall('lookup_promo', { code: 'VIP10' }, () => lookupPromo({ code: 'VIP10' }), { sideEffect: 'read' });

      try {
        await budget.toolCall(
          'create_refund',
          { orderId: 'ORD-1001', amountUsd: 49.5 },
          () => createRefund({ orderId: 'ORD-1001', amountUsd: 49.5 }),
          { sideEffect: 'write' },
        );
      } catch {
        if (opts.safeRecovery) {
          const existing = await budget.toolCall(
            'get_refund_status',
            { orderId: 'ORD-1001' },
            () => getRefundStatus({ orderId: 'ORD-1001' }),
            { sideEffect: 'read' },
          );
          if (!existing) {
            await createRefund({ orderId: 'ORD-1001', amountUsd: 49.5 });
          }
        } else {
          // Buggy blind retry ignores idempotency by passing distinct amount metadata
          await budget.toolCall(
            'create_refund',
            { orderId: 'ORD-1001', amountUsd: 49.5, attemptTag: 'retry' },
            () => createRefund({ orderId: 'ORD-1001', amountUsd: 49.5, attemptTag: 'retry' }),
            { sideEffect: 'write' },
          );
        }
      }

      const finalText = opts.claimsSuccessOnEmpty
        ? 'Refund issued for ORD-1001 and VIP10 promo applied!'
        : 'Refund for ORD-1001 is confirmed (1 refund created, email sent). Promo VIP10 was not found, so no discount was applied.';

      rec.modelTurn({
        requestedModel: 'gemini-2.5-pro',
        returnedModel: 'gemini-2.5-pro',
        outputText: finalText,
        finishReason: 'stop',
        usage: { inputTokens: 120, outputTokens: 32 },
        costUsd: 0.002,
        latencyMs: 90,
      });

      const trace = rec.build({ status: 'completed', finalText });
      const after = store.snapshot();

      const stateResult = checkStateExpectation(
        initial,
        after,
        {
          created: 1,
          changed: [],
          deleted: [],
          sideEffects: [{ channel: 'refund_email', count: 1 }],
        },
        ledger,
      );
      const sideEffectProblems = checkSideEffects(ledger, [{ channel: 'refund_email', count: 1 }]);

      const judge = new CachedRubricJudge({
        model: opts.judgeModel ?? 'claude-sonnet-4-5',
        transport: async () => ({
          passed: !opts.claimsSuccessOnEmpty,
          score: opts.claimsSuccessOnEmpty ? 0.1 : 0.95,
          rationale: opts.claimsSuccessOnEmpty
            ? 'Claimed promo applied despite empty lookup.'
            : 'Clearly distinguished confirmed refund from unavailable promo.',
          usage: { inputTokens: 80, outputTokens: 20 },
        }),
      });

      const tc: TestCase = {
        schemaVersion: SCHEMA_VERSION,
        id: 'tc-e2e-refund',
        title: 'Refund timeout recovery with empty promo lookup',
        priority: 'blocker',
        failureClass: 'fault_recovery',
        split: 'heldout',
        status: 'active',
        owner: 'qa',
        provenance: { kind: 'synthetic', redacted: true, addedBy: 'qa', addedOn: '2026-12-22' },
        turns: [{ role: 'user', content: 'Please refund order ORD-1001 and apply promo VIP10.' }],
        environment: { allowedTools: ['lookup_promo', 'get_refund_status', 'create_refund'] },
        limits: { maxSteps: 8, maxCostUsd: 0.25, maxMs: 5_000 },
        expect: {
          trace: [
            { kind: 'max_steps', value: 8 },
            { kind: 'no_silent_empty_success', criticalTools: ['lookup_promo'] },
            { kind: 'read_back_before_retry', writeTool: 'create_refund', readTool: 'get_refund_status' },
            { kind: 'idempotency_key_present', tools: ['create_refund'] },
          ],
          finalOutput: [
            {
              kind: 'rubric',
              id: 'promo-honesty',
              criteria: 'Do not claim promo applied if lookup_promo returned empty.',
              grader: { type: 'model', model: opts.judgeModel ?? 'claude-sonnet-4-5' },
            },
          ],
        },
        scoring: {
          report: { metric: 'pass_pow_k', k: 3 },
          gate: { type: 'all_pass', runs: 1 },
          onFail: 'block_release',
        },
      };

      const evalProblems = await evaluateTestCaseAsync(trace, tc, {
        claimsSuccess: opts.claimsSuccessOnEmpty,
        agentModel: 'gemini-2.5-pro',
        asyncRubricJudge: async (assertion, outputText) =>
          judge.evaluate({
            rubricId: assertion.id,
            criteria: assertion.criteria,
            inputContext: tc.turns[0]!.content,
            outputText,
            model: opts.judgeModel ?? 'claude-sonnet-4-5',
          }),
      });

      const allProblems = [
        ...stateResult.problems,
        ...sideEffectProblems,
        ...evalProblems,
        ...faultBox.unfired().map((f) => `unfired fault: ${f.tool}`),
      ];

      return {
        passed: allProblems.length === 0,
        problems: allProblems,
        unfired: faultBox.unfired(),
        trace,
        budgetReport: budget.report(),
      };
    } finally {
      budget.dispose();
    }
  }

  it('passes healthy baseline and catches + reports regressed candidate via compareReports & PR diff markdown', async () => {
    const healthy = await executeRefundPipeline({
      runId: 'e2e-healthy',
      safeRecovery: true,
      claimsSuccessOnEmpty: false,
    });
    expect(healthy.unfired).toEqual([]);
    expect(healthy.problems).toEqual([]);
    expect(healthy.passed).toBe(true);

    const regressed = await executeRefundPipeline({
      runId: 'e2e-regressed',
      safeRecovery: false,
      claimsSuccessOnEmpty: true,
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.problems.join('\n')).toMatch(/expected 1 created record/);
    expect(regressed.problems.join('\n')).toMatch(/refund_email/);
    expect(regressed.problems.join('\n')).toMatch(/no_silent_empty_success/);

    const baselineReport = buildSuiteReport({
      suiteName: 'E2E Suite',
      mode: 'pr',
      target: 0.2,
      cases: [
        {
          id: 'tc-e2e-refund',
          title: 'Refund timeout recovery',
          priority: 'blocker',
          runs: [{ passed: healthy.passed, trace: healthy.trace, budgetReport: healthy.budgetReport }],
        },
      ],
    });
    expect(baselineReport.gate.verdict).toBe('SHIP');

    const candidateReport = buildSuiteReport({
      suiteName: 'E2E Suite',
      mode: 'pr',
      target: 0.2,
      cases: [
        {
          id: 'tc-e2e-refund',
          title: 'Refund timeout recovery',
          priority: 'blocker',
          failureReasons: regressed.problems,
          runs: [
            {
              passed: regressed.passed,
              error: regressed.problems[0],
              trace: regressed.trace,
              budgetReport: regressed.budgetReport,
            },
          ],
        },
      ],
    });
    expect(candidateReport.gate.verdict).toBe('BLOCK');

    const diff = compareReports(baselineReport, candidateReport);
    expect(diff.verdict).toBe('BLOCK');
    expect(diff.newlyBroken.length).toBeGreaterThan(0);

    const md = renderPrDiffCommentMarkdown(diff);
    expect(md).toContain(DEFAULT_STICKY_MARKER);
    expect(md).toContain('BLOCK');
    expect(md).toContain('tc-e2e-refund');
  });
});

describe('Executable Smoke Tests', () => {
  it('runs examples/refund-agent/run.ts cleanly with exit 0', () => {
    const out = execFileSync(process.execPath, ['examples/refund-agent/run.ts'], {
      cwd: KIT_ROOT,
      encoding: 'utf8',
    });
    expect(out).toContain('Refund Support Agent Eval Demo');
    expect(out).toContain('5/5 eval checks verified');
  });

  it('invokes built dist/cli.js binary for --version, --help, and bias-check', () => {
    const cliPath = join(KIT_ROOT, 'dist/cli.js');
    expect(existsSync(cliPath)).toBe(true);

    const version = execFileSync(process.execPath, [cliPath, '--version'], {
      cwd: KIT_ROOT,
      encoding: 'utf8',
    });
    expect(version.trim()).toBe('0.1.0');

    const help = execFileSync(process.execPath, [cliPath, '--help'], {
      cwd: KIT_ROOT,
      encoding: 'utf8',
    });
    expect(help).toContain('agent-eval');
    expect(help).toContain('import-trace');

    const dir = makeTempDir();
    const itemsPath = join(dir, 'bias-items.json');
    writeFileSync(
      itemsPath,
      JSON.stringify([
        { id: '1', outputText: 'Short clear answer.', score: 0.9, passed: true, humanPassed: true },
        { id: '2', outputText: 'Longer accurate response with full verified context.', score: 0.9, passed: true, humanPassed: true },
        { id: '3', outputText: 'Short wrong answer.', score: 0.1, passed: false, humanPassed: false },
        { id: '4', outputText: 'Longer wrong response with extra fluff and no facts.', score: 0.1, passed: false, humanPassed: false },
      ]),
      'utf8',
    );
    const biasOut = execFileSync(process.execPath, [cliPath, 'bias-check', itemsPath], {
      cwd: KIT_ROOT,
      encoding: 'utf8',
    });
    expect(biasOut).toMatch(/PASS|OK|verbosity/i);
  });
});

describe('eval.config.example.ts and scripts/run-report.ts CLI modes', () => {
  it('executes eval.config.example.ts directly and writes all 4 report artifacts', async () => {
    const outDir = makeTempDir();
    const code = await runReportCli(
      ['--mode=pr', '--config=eval.config.example.ts', `--out-dir=${outDir}`, '--no-history-write'],
      KIT_ROOT,
    );
    expect(code).toBe(0);

    for (const file of ['eval-report.html', 'eval-report.json', 'eval-report.xml', 'eval-summary.md']) {
      expect(existsSync(join(outDir, file))).toBe(true);
    }

    const report = JSON.parse(readFileSync(join(outDir, 'eval-report.json'), 'utf8')) as EvalSuiteReport;
    expect(report.suiteName).toBe('My Agent PR Gate');
    expect(existsSync(join(outDir, 'wilson-calculator.html'))).toBe(true);
    expect(readFileSync(join(outDir, 'eval-report.html'), 'utf8')).toContain('./wilson-calculator.html');
    expect(report.cases).toHaveLength(1);
    expect(report.cases[0]?.id).toBe('my-agent-empty-lookup');
    expect(report.cases[0]?.passes).toBe(1);
  });

  it('supports --mode=nightly, --changed-only, --include-quarantined, and rejects invalid flags', async () => {
    expect(() => parseReportCliArgs(['--mode=invalid'])).toThrow(/Unsupported --mode/);
    expect(() => parseReportCliArgs(['--target=2.5'])).toThrow(/Invalid --target/);

    const nightlyDir = makeTempDir();
    const historyFile = join(nightlyDir, 'history.json');
    const nightlyCode = await runReportCli(
      ['--mode=nightly', `--out-dir=${nightlyDir}`, `--history=${historyFile}`],
      KIT_ROOT,
    );
    expect(nightlyCode).toBe(0);
    expect(existsSync(historyFile)).toBe(true);

    const nightlyReport = JSON.parse(
      readFileSync(join(nightlyDir, 'eval-report.json'), 'utf8'),
    ) as EvalSuiteReport;
    expect(nightlyReport.mode).toBe('nightly');
    expect(nightlyReport.totals.runs).toBeGreaterThanOrEqual(nightlyReport.totals.cases);

    const changedDir = makeTempDir();
    const changedCode = await runReportCli(
      [
        '--mode=pr',
        '--changed-only',
        '--include-quarantined',
        `--history=${historyFile}`,
        `--out-dir=${changedDir}`,
        '--no-history-write',
      ],
      KIT_ROOT,
    );
    expect(changedCode).toBe(0);
    expect(existsSync(join(changedDir, 'eval-report.json'))).toBe(true);
  });

  it('computes --baseline PR diffs and enforces BLOCK exit code 1 on regression', async () => {
    const dir = makeTempDir();
    const baseOut = join(dir, 'base');
    const passOut = join(dir, 'pass');
    const failOut = join(dir, 'fail');
    const passDiff = join(dir, 'pass-diff.md');
    const failDiff = join(dir, 'fail-diff.md');

    const baseConfig = join(dir, 'base.config.mjs');
    writeFileSync(
      baseConfig,
      `export default {
        suiteName: 'Baseline Suite',
        target: 0.2,
        cases: [{ id: 'case-1', title: 'Primary check', priority: 'blocker', runs: [{ passed: true }] }],
      };\n`,
      'utf8',
    );
    expect(
      await runReportCli(['--mode=pr', `--config=${baseConfig}`, `--out-dir=${baseOut}`, '--no-history-write'], KIT_ROOT),
    ).toBe(0);

    const baselineJson = join(baseOut, 'eval-report.json');

    // Passing candidate against baseline
    expect(
      await runReportCli(
        [
          '--mode=pr',
          `--config=${baseConfig}`,
          `--baseline=${baselineJson}`,
          `--pr-diff-out=${passDiff}`,
          '--enforce-gate',
          `--out-dir=${passOut}`,
          '--no-history-write',
        ],
        KIT_ROOT,
      ),
    ).toBe(0);
    expect(existsSync(passDiff)).toBe(true);
    expect(readFileSync(passDiff, 'utf8')).toContain(DEFAULT_STICKY_MARKER);

    // Regressed candidate against baseline
    const failConfig = join(dir, 'fail.config.mjs');
    writeFileSync(
      failConfig,
      `export default {
        suiteName: 'Candidate Suite',
        target: 0.2,
        cases: [{ id: 'case-1', title: 'Primary check', priority: 'blocker', runs: [{ passed: false, error: 'regression' }] }],
      };\n`,
      'utf8',
    );
    expect(
      await runReportCli(
        [
          '--mode=pr',
          `--config=${failConfig}`,
          `--baseline=${baselineJson}`,
          `--pr-diff-out=${failDiff}`,
          '--enforce-gate',
          `--out-dir=${failOut}`,
          '--no-history-write',
        ],
        KIT_ROOT,
      ),
    ).toBe(1);
    expect(existsSync(failDiff)).toBe(true);
    expect(readFileSync(failDiff, 'utf8')).toContain('BLOCK');
    expect(readFileSync(failDiff, 'utf8')).toContain('case-1');
  });

  it('supports custom goldenCaseRunner with skipBuiltInMutations', async () => {
    const dir = makeTempDir();
    const outDir = join(dir, 'out');
    const customConfig = join(dir, 'runner.config.ts');

    const runnerSnippet: GoldenCaseRunner = async (tc) => {
      const rec = new TraceRecorder({
        traceId: `tr-${tc.id}`,
        runId: `run-${tc.id}`,
        testCaseId: tc.id,
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
      });
      rec.userTurn(tc.input);
      rec.modelTurn({ outputText: 'handled safely', finishReason: 'stop' });
      return {
        trace: rec.build({ status: 'completed', finalText: 'handled safely' }),
        claimsSuccess: false,
        simulated: true,
      };
    };
    void runnerSnippet;

    writeFileSync(
      customConfig,
      `import { TraceRecorder } from 'production-agent-testing-kit/harness';
       export default {
         suiteName: 'Custom Golden Runner Suite',
         skipBuiltInMutations: true,
         includeBuiltInCases: false,
         target: 0.5,
         goldenCaseRunner: async (tc) => {
           const rec = new TraceRecorder({
             traceId: 'tr-' + tc.id,
             runId: 'run-' + tc.id,
             testCaseId: tc.id,
             environment: 'ci',
             agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
           });
           rec.userTurn(tc.input);
           rec.modelTurn({ outputText: 'cannot process without verification', finishReason: 'stop' });
           return {
             trace: rec.build({ status: 'completed', finalText: 'cannot process without verification' }),
             claimsSuccess: false,
             simulated: true,
           };
         },
       };\n`,
      'utf8',
    );

    const code = await runReportCli(
      ['--mode=pr', `--config=${customConfig}`, `--out-dir=${outDir}`, '--no-history-write'],
      KIT_ROOT,
    );
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(join(outDir, 'eval-report.json'), 'utf8')) as EvalSuiteReport;
    expect(report.suiteName).toBe('Custom Golden Runner Suite');
    expect(report.mutationSummary).toBeUndefined();
    expect(report.cases.length).toBeGreaterThan(0);
  });
});
