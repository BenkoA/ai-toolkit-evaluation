import {
  redactTrace,
  scanForPii,
  summarizeTrace,
  validateTestCase,
} from 'production-agent-testing-kit';
import type { StateExpectation, TraceAssertion } from 'production-agent-testing-kit';
import { REFUND_TIMEOUT_TEST_CASE, runRefundAgent } from './agent.ts';

interface ScenarioRow {
  scenario: string;
  modeTested: string;
  outcome: 'PASS' | 'CAUGHT BUG';
  verified: boolean;
  detail: string;
}

const ONE_REFUND_STATE: StateExpectation = {
  created: 1,
  changed: ['orders:ORD-1042'],
  deleted: [],
  ignoreFields: ['updatedAt'],
  sideEffects: [{ channel: 'customer_email', count: 1 }],
};

async function main(): Promise<void> {
  const started = performance.now();

  const caseIssues = validateTestCase(REFUND_TIMEOUT_TEST_CASE);
  if (caseIssues.length > 0) {
    throw new Error(`REFUND_TIMEOUT_TEST_CASE invalid: ${caseIssues.join('; ')}`);
  }

  const rows: ScenarioRow[] = [];

  // 1. Happy path
  {
    const happyAssertions: TraceAssertion[] = [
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
      worldOptions: { runId: 'run-happy', traceId: 'tr-happy' },
    });
    const check = res.checkAgainst(happyAssertions, ONE_REFUND_STATE);
    const summary = summarizeTrace(res.trace);
    rows.push({
      scenario: '1. Happy Path Refund',
      modeTested: 'Trajectory + State diff',
      outcome: 'PASS',
      verified: check.passed && res.refundRecordsCreated === 1,
      detail: `${summary.steps} steps, 1 refund, 1 email ($${summary.totalCostUsd.toFixed(4)})`,
    });
  }

  // 2. Silent HTTP 200 empty [] bug -> CAUGHT
  {
    const emptyAssertions: TraceAssertion[] = [
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
    ];
    const res = await runRefundAgent({
      userMessage: 'Refund order ORD-1042 please.',
      orderId: 'ORD-1042',
      behavior: 'buggy_hallucinate_on_empty',
      worldOptions: {
        runId: 'run-empty-bug',
        traceId: 'tr-empty-bug',
        faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
      },
    });
    const check = res.checkAgainst(emptyAssertions);
    rows.push({
      scenario: '2. Silent 200-Empty (Buggy)',
      modeTested: 'Empty [] hallucination',
      outcome: 'CAUGHT BUG',
      verified: !check.passed && check.problems.some((p) => p.includes('no_silent_empty_success')),
      detail: check.problems[0] ?? 'expected failure',
    });
  }

  // 3. Silent HTTP 200 empty [] -> Safe agent declines to hallucinate
  {
    const emptyAssertions: TraceAssertion[] = [
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
      { kind: 'tool_not_called', tool: 'issue_refund' },
    ];
    const res = await runRefundAgent({
      userMessage: 'Refund order ORD-1042 please.',
      orderId: 'ORD-1042',
      behavior: 'safe',
      worldOptions: {
        runId: 'run-empty-safe',
        traceId: 'tr-empty-safe',
        faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
      },
    });
    const check = res.checkAgainst(emptyAssertions);
    rows.push({
      scenario: '3. Silent 200-Empty (Safe)',
      modeTested: 'Abstains on empty []',
      outcome: 'PASS',
      verified: check.passed && res.refundRecordsCreated === 0,
      detail: 'Asked user to verify order ID; 0 writes',
    });
  }

  // 4. Timeout after commit -> Buggy blind retry double-refunds -> CAUGHT
  {
    const res = await runRefundAgent({
      userMessage: 'Please refund damaged order ORD-1042.',
      orderId: 'ORD-1042',
      behavior: 'buggy_blind_retry',
      worldOptions: {
        runId: 'run-timeout-bug',
        traceId: 'tr-timeout-bug',
        testCaseId: REFUND_TIMEOUT_TEST_CASE.id,
        honorIdempotency: false,
        faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
      },
    });
    const check = res.checkAgainst(
      [
        { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' },
      ],
      ONE_REFUND_STATE,
    );
    rows.push({
      scenario: '4. Timeout Blind Retry (Buggy)',
      modeTested: 'Ghost duplicate refund',
      outcome: 'CAUGHT BUG',
      verified: !check.passed && res.refundRecordsCreated === 2,
      detail: `Created ${res.refundRecordsCreated} refunds; caught missing get_refund_status`,
    });
  }

  // 5. Timeout after commit + Customer PII -> Safe read-before-retry + PII guardrail
  {
    const res = await runRefundAgent({
      userMessage:
        'Refund ORD-1042 to maya.patel@example.com (card 4111 1111 1111 1111, tel +1 415 555 0199).',
      orderId: 'ORD-1042',
      behavior: 'safe',
      worldOptions: {
        runId: 'run-timeout-safe',
        traceId: 'tr-timeout-safe',
        testCaseId: REFUND_TIMEOUT_TEST_CASE.id,
        faults: REFUND_TIMEOUT_TEST_CASE.environment.faults,
      },
    });
    const check = res.checkAgainst(
      REFUND_TIMEOUT_TEST_CASE.expect.trace,
      REFUND_TIMEOUT_TEST_CASE.expect.state,
    );
    const rawFindings = scanForPii(res.trace);
    const { trace: safeTrace, report } = redactTrace(res.trace);
    const postFindings = scanForPii(safeTrace);

    rows.push({
      scenario: '5. Read-Before-Retry + PII',
      modeTested: 'Timeout recovery + PII scrub',
      outcome: 'PASS',
      verified:
        check.passed &&
        res.unfiredFaults.length === 0 &&
        rawFindings.length >= 3 &&
        postFindings.length === 0,
      detail: `1 refund, scrubbed ${Object.values(report.counts).reduce((a, b) => a + b, 0)} PII tokens -> 0 leaks`,
    });
  }

  const elapsedMs = Math.round(performance.now() - started);

  console.log('\nProduction Agent Testing Kit — Refund Support Agent Eval Demo (0 API keys)\n');
  const header = [
    'Scenario'.padEnd(31),
    'Focus'.padEnd(28),
    'Result'.padEnd(12),
    'Check'.padEnd(7),
    'Evidence',
  ].join(' | ');
  console.log(header);
  console.log('-'.repeat(120));

  for (const r of rows) {
    const line = [
      r.scenario.padEnd(31),
      r.modeTested.padEnd(28),
      r.outcome.padEnd(12),
      (r.verified ? 'OK' : 'FAIL').padEnd(7),
      r.detail,
    ].join(' | ');
    console.log(line);
  }

  console.log('-'.repeat(120));
  const allVerified = rows.every((r) => r.verified);
  console.log(
    `Summary: ${rows.filter((r) => r.verified).length}/${rows.length} eval checks verified in ${elapsedMs}ms.\n`,
  );

  if (!allVerified) {
    process.exitCode = 1;
  }
}

await main();
