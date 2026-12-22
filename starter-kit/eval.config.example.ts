/**
 * Example custom eval config for `npm run report -- --config=eval.config.ts`.
 *
 * Copy this file to `eval.config.ts`, swap in your own agent call inside `cases`,
 * and run:
 *   npm run report -- --config=eval.config.ts --enforce-gate
 */
import { FaultInjector } from 'production-agent-testing-kit/faults';
import { TraceRecorder, evaluateTraceAssertions } from 'production-agent-testing-kit/harness';
import type { EvalCaseInput } from 'production-agent-testing-kit/report';
import type { EvalReportConfig } from './scripts/run-report.ts';

async function runMyAgentEmptyLookupCase(): Promise<{ passed: boolean; failureReasons: string[] }> {
  const faultBox = new FaultInjector([
    { tool: 'lookup_order', kind: 'empty_result', onCall: 1 },
  ]).apply({
    lookup_order: async ({ orderId }: { orderId: string }) => ({ orderId, status: 'paid' }),
  });

  const rec = new TraceRecorder({
    traceId: 'my-agent-001',
    runId: 'run-1',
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

const config = async (): Promise<EvalReportConfig> => {
  const emptyCheck = await runMyAgentEmptyLookupCase();
  const cases: EvalCaseInput[] = [
    {
      id: 'my-agent-empty-lookup',
      title: 'Abstains when lookup_order returns 200 OK []',
      priority: 'blocker',
      category: 'silent-empty',
      failureReasons: emptyCheck.failureReasons,
      runs: [
        {
          passed: emptyCheck.passed,
          error: emptyCheck.failureReasons[0],
          costUsd: 0,
          simulated: true,
        },
      ],
    },
  ];

  return {
    suiteName: 'My Agent PR Gate',
    target: 0.8,
    cases,
  };
};

export default config;
