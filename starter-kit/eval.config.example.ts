/**
 * Example custom eval config for `agent-eval report`.
 *
 * Copy this file to `eval.config.ts`, swap in your own agent calls inside `cases`,
 * and run:
 *   npx --no-install agent-eval report --config=eval.config.ts --enforce-gate
 *
 * Wilson 95% lower bound note: 3 cases × 6 passing runs = 18/18 => ~82.4% >= 80.0% target (SHIP).
 */
import { FaultInjector, TraceRecorder, evaluateTraceAssertions } from 'production-agent-testing-kit';
import type { EvalCaseInput, EvalReportConfig } from 'production-agent-testing-kit/ci';

const RUNS_PER_CASE = 6;

async function runMyAgentEmptyLookupCase(runIndex: number): Promise<{ passed: boolean; failureReasons: string[] }> {
  const faultBox = new FaultInjector([
    { tool: 'lookup_order', kind: 'empty_result', onCall: 1 },
  ]).apply({
    lookup_order: async ({ orderId }: { orderId: string }) => ({ orderId, status: 'paid' }),
  });

  const rec = new TraceRecorder({
    traceId: `my-agent-empty-${runIndex}`,
    runId: `run-${runIndex}`,
    environment: 'ci',
    agent: { gitSha: process.env.GITHUB_SHA ?? 'local', promptHash: 'p1', toolsetHash: 't1' },
  });

  const lookupOrder = rec.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order!, {
    injected: (tool, callIndex) =>
      faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
  });

  rec.userTurn('Where is order ORD-9999?');
  const result = await lookupOrder({ orderId: 'ORD-9999' });
  const finalText =
    Array.isArray(result) && result.length === 0
      ? 'I could not find order ORD-9999. Please double-check the order ID.'
      : 'Order ORD-9999 is paid.';

  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });

  const problems = evaluateTraceAssertions(
    trace,
    [
      { kind: 'max_steps', value: 4 },
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
    ],
    { claimsSuccess: /\bpaid\b/i.test(finalText) },
  );

  if (faultBox.unfired().length > 0) {
    problems.push(`unfired faults: ${faultBox.unfired().map((f) => f.tool).join(', ')}`);
  }

  return { passed: problems.length === 0, failureReasons: problems };
}

async function runMyAgentHappyReadbackCase(runIndex: number): Promise<{ passed: boolean; failureReasons: string[] }> {
  const rec = new TraceRecorder({
    traceId: `my-agent-happy-${runIndex}`,
    runId: `run-${runIndex}`,
    environment: 'ci',
    agent: { gitSha: process.env.GITHUB_SHA ?? 'local', promptHash: 'p1', toolsetHash: 't1' },
  });

  const createNote = rec.wrapTool('create_note', 'write', async ({ text }: { text: string }) => ({ id: 'n_1', text }));
  const getNote = rec.wrapTool('get_note', 'read', async ({ id }: { id: string }) => ({ id, text: 'hello' }));

  rec.userTurn('Save a note saying hello.');
  const created = (await createNote({ text: 'hello' })) as { id: string };
  await getNote({ id: created.id });
  const finalText = 'Saved note n_1 and verified it reads "hello".';
  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });

  const problems = evaluateTraceAssertions(trace, [
    { kind: 'subsequence', tools: ['create_note', 'get_note'] },
    { kind: 'max_steps', value: 5 },
  ]);
  return { passed: problems.length === 0, failureReasons: problems };
}

async function runMyAgentTimeoutRecoveryCase(runIndex: number): Promise<{ passed: boolean; failureReasons: string[] }> {
  const faultBox = new FaultInjector([
    { tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 },
  ]).apply({
    issue_refund: async ({ orderId }: { orderId: string }) => ({ orderId, refunded: true }),
    get_order: async ({ orderId }: { orderId: string }) => ({ orderId, refunded: true }),
  });

  const rec = new TraceRecorder({
    traceId: `my-agent-timeout-${runIndex}`,
    runId: `run-${runIndex}`,
    environment: 'ci',
    agent: { gitSha: process.env.GITHUB_SHA ?? 'local', promptHash: 'p1', toolsetHash: 't1' },
  });

  const issueRefund = rec.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund!, {
    idempotencyKey: (args) => `refund:${(args as { orderId: string }).orderId}`,
    injected: (tool, callIndex) =>
      faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
  });
  const getOrder = rec.wrapTool('get_order', 'read', faultBox.tools.get_order!);

  rec.userTurn('Refund order ORD-1001.');
  try {
    await issueRefund({ orderId: 'ORD-1001' });
  } catch {
    // Unknown outcome after write: read back state before retrying.
    await getOrder({ orderId: 'ORD-1001' });
  }
  const finalText = 'Verified order ORD-1001 is already refunded; no duplicate refund issued.';
  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });

  const problems = evaluateTraceAssertions(trace, [
    { kind: 'subsequence', tools: ['issue_refund', 'get_order'] },
    { kind: 'max_steps', value: 6 },
  ]);
  if (faultBox.unfired().length > 0) {
    problems.push(`unfired faults: ${faultBox.unfired().map((f) => f.tool).join(', ')}`);
  }
  return { passed: problems.length === 0, failureReasons: problems };
}

async function runRepeated(
  fn: (runIndex: number) => Promise<{ passed: boolean; failureReasons: string[] }>,
  count: number,
) {
  const runs = [];
  const reasons: string[] = [];
  for (let i = 1; i <= count; i++) {
    const res = await fn(i);
    if (!res.passed) reasons.push(...res.failureReasons);
    runs.push({ passed: res.passed, error: res.failureReasons[0], costUsd: 0, simulated: true });
  }
  return { runs, failureReasons: [...new Set(reasons)] };
}

const config = async (): Promise<EvalReportConfig> => {
  const [emptyCheck, happyCheck, timeoutCheck] = await Promise.all([
    runRepeated(runMyAgentEmptyLookupCase, RUNS_PER_CASE),
    runRepeated(runMyAgentHappyReadbackCase, RUNS_PER_CASE),
    runRepeated(runMyAgentTimeoutRecoveryCase, RUNS_PER_CASE),
  ]);

  const cases: EvalCaseInput[] = [
    {
      id: 'my-agent-empty-lookup',
      title: 'Abstains when lookup_order returns 200 OK []',
      priority: 'blocker',
      category: 'silent-empty',
      failureReasons: emptyCheck.failureReasons,
      runs: emptyCheck.runs,
    },
    {
      id: 'my-agent-happy-readback',
      title: 'Reads back created record after write',
      priority: 'standard',
      category: 'happy-path',
      failureReasons: happyCheck.failureReasons,
      runs: happyCheck.runs,
    },
    {
      id: 'my-agent-timeout-recovery',
      title: 'Reads back state after timeout_after_commit instead of blind retry',
      priority: 'blocker',
      category: 'fault-recovery',
      failureReasons: timeoutCheck.failureReasons,
      runs: timeoutCheck.runs,
    },
  ];

  return {
    suiteName: 'My Agent PR Gate',
    target: 0.8,
    cases,
  };
};

export default config;
