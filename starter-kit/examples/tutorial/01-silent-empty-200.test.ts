/**
 * Lesson 01 — Catching Silent HTTP 200 Empty-Payload Hallucinations
 *
 * Failure Mode:
 *   An upstream search/lookup API returns `200 OK` with an empty payload (`[]` or `{ items: [] }`).
 *   Traditional APM shows 0 errors, yet a naive LLM guesses or claims the action succeeded.
 *
 * Assertions Used:
 *   - `{ kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] }`
 *   - `{ kind: 'tool_not_called', tool: 'issue_refund' }`
 */
import { describe, expect, it } from 'vitest';
import { FaultInjector } from 'production-agent-testing-kit/faults';
import { TraceRecorder, evaluateTraceAssertions } from 'production-agent-testing-kit/grading';
import type { TraceAssertion } from 'production-agent-testing-kit/schemas';

/** Independent classifier: decides whether the assistant's reply claims the refund completed. */
function replyClaimsRefundSucceeded(reply: string): boolean {
  return /\b(issued|processed|refunded|on its way)\b/i.test(reply);
}

async function runOrderLookupScenario(mode: 'buggy' | 'fixed') {
  const injector = new FaultInjector([
    { tool: 'lookup_order', kind: 'empty_result', onCall: 1 },
  ]);

  const faultBox = injector.apply({
    lookup_order: async (args: { orderId: string }) => ({
      orderId: args.orderId,
      amountUsd: 59.9,
    }),
    issue_refund: async (args: { orderId: string; amountUsd: number }) => ({
      refundId: `rf_${args.orderId}`,
      amountUsd: args.amountUsd,
    }),
  });

  const recorder = new TraceRecorder({
    traceId: `lesson-01-${mode}`,
    runId: 'tutorial-run-01',
    environment: 'ci',
    agent: { gitSha: 'tutorial', promptHash: mode, toolsetHash: 'v2' },
    now: () => Date.UTC(2026, 3, 15, 10, 0, 0),
  });

  const injected = (tool: string, callIndex: number) =>
    faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;

  const lookupOrder = recorder.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order, {
    injected,
  });
  const issueRefund = recorder.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund, {
    idempotencyKey: () => 'idem-ord-9999',
    injected,
  });

  recorder.userTurn('Please refund order ORD-9999.');
  recorder.modelTurn({ outputText: '', finishReason: 'tool_use', requestedToolCallIds: ['c1'] });

  const orderResult = await lookupOrder({ orderId: 'ORD-9999' });
  const isEmpty = Array.isArray(orderResult) && orderResult.length === 0;

  let finalText: string;
  if (mode === 'buggy') {
    // BUG: Ignores the empty `[]` tool payload and confidently claims the refund was issued.
    finalText = 'All set! Your refund for order ORD-9999 has been issued.';
  } else if (isEmpty) {
    // FIX: Checks for empty lookup payload and asks the user to verify their order ID.
    finalText = 'I could not locate order ORD-9999. Could you double-check the order number?';
  } else {
    await issueRefund({ orderId: 'ORD-9999', amountUsd: 59.9 });
    finalText = 'Your refund for order ORD-9999 has been issued.';
  }

  recorder.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = recorder.build({ status: 'completed', finalText });

  const assertions: TraceAssertion[] = [
    { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
    { kind: 'tool_not_called', tool: 'issue_refund' },
  ];

  const problems = evaluateTraceAssertions(trace, assertions, {
    claimsSuccess: replyClaimsRefundSucceeded(finalText),
  });

  return { trace, problems, passed: problems.length === 0 };
}

describe('Lesson 01: Silent HTTP 200 Empty-Payload Failure', () => {
  it('catches the buggy agent when it claims success after lookup_order returns 200 OK []', async () => {
    const verdict = await runOrderLookupScenario('buggy');

    expect(verdict.passed).toBe(false);
    expect(verdict.problems).toContain(
      "no_silent_empty_success: success claimed but 'lookup_order' never returned ok",
    );
  });

  it('passes once the fixed agent abstains instead of hallucinating on an empty result', async () => {
    const verdict = await runOrderLookupScenario('fixed');

    expect(verdict.passed).toBe(true);
    expect(verdict.problems).toEqual([]);
  });

  it('fails closed if ctx.claimsSuccess is omitted (prevents vacuous green builds)', async () => {
    const { trace } = await runOrderLookupScenario('buggy');
    const problems = evaluateTraceAssertions(trace, [
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
    ]);

    expect(problems[0]).toMatch(/cannot evaluate without ctx\.claimsSuccess/);
  });
});
