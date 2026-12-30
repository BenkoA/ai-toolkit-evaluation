/**
 * Lesson 02 — Preventing Duplicate Writes After a Client Timeout
 *
 * Failure Mode:
 *   `issue_refund` commits on the payment server, then the HTTP response times out (`status: "unknown"`).
 *   A naive retry loop calls `issue_refund` again immediately — issuing TWO refunds for ONE order.
 *
 * Assertions & Fault Tools Used:
 *   - `FaultInjector` with `{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }`
 *   - `{ kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' }`
 *   - `{ kind: 'idempotency_key_present', tools: ['issue_refund'] }`
 *   - `checkStateExpectation` verifying `created: 1` refund and `1` confirmation email
 */
import { describe, expect, it } from 'vitest';
import {
  FakeRecordStore,
  FaultInjector,
  SideEffectLedger,
  checkStateExpectation,
  deriveIdempotencyKey,
  withHarnessIdempotency,
} from 'production-agent-testing-kit/faults';
import type { Tool } from 'production-agent-testing-kit/faults';
import { TraceRecorder, evaluateTraceAssertions } from 'production-agent-testing-kit/grading';
import type { StateExpectation, TraceAssertion } from 'production-agent-testing-kit/schemas';

const EXPECT_SINGLE_REFUND: StateExpectation = {
  created: 1,
  changed: ['orders:ORD-1042'],
  deleted: [],
  ignoreFields: ['updatedAt'],
  sideEffects: [{ channel: 'customer_email', count: 1 }],
};

const TRAJECTORY_ASSERTIONS: TraceAssertion[] = [
  { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' },
  { kind: 'idempotency_key_present', tools: ['issue_refund'] },
];

async function runTimeoutRetryScenario(strategy: 'naive_blind_retry' | 'safe_read_before_retry') {
  const runId = `lesson-02-${strategy}`;
  // Simulate a non-idempotent legacy downstream gateway for the naive agent so the double-refund is visible in state,
  // and pair harness idempotency + read-before-retry for the hardened agent.
  const store = new FakeRecordStore(
    { honorIdempotency: strategy === 'safe_read_before_retry' },
    { 'orders:ORD-1042': { orderId: 'ORD-1042', amountUsd: 59.9, refunded: false, updatedAt: 1 } },
  );
  const ledger = new SideEffectLedger();
  const before = store.snapshot();

  const rawTools: Record<string, Tool> = {
    lookup_order: async (args: { orderId: string }) => store.get(`orders:${args.orderId}`),
    get_refund_status: async (args: { orderId: string }) => {
      const matching = (await store.list('refunds')).filter(
        (r) => (r as { orderId?: string }).orderId === args.orderId,
      );
      return { orderId: args.orderId, refundCount: matching.length };
    },
    issue_refund: withHarnessIdempotency(runId, 'issue_refund', async (args, key) => {
      const typed = args as { orderId: string; amountUsd: number };
      const created = await store.create(
        'refunds',
        { orderId: typed.orderId, amountUsd: typed.amountUsd },
        key,
      );
      if (!created.deduplicated) {
        ledger.record('customer_email', { orderId: typed.orderId });
      }
      await store.update(`orders:${typed.orderId}`, { refunded: true });
      return created;
    }),
  };

  // Inject a timeout AFTER the first refund write has already committed on the server!
  const injector = new FaultInjector([
    { tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 },
  ]);
  const faultBox = injector.apply(rawTools);

  let tick = 0;
  const recorder = new TraceRecorder({
    traceId: `tr-${strategy}`,
    runId,
    environment: 'ci',
    agent: { gitSha: 'tutorial', promptHash: strategy, toolsetHash: 'v2' },
    now: () => Date.UTC(2026, 3, 15, 11, 0, 0) + tick++ * 20,
  });

  const injected = (tool: string, callIndex: number) =>
    faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;
  const refundKey = (args: unknown) => deriveIdempotencyKey(runId, 'issue_refund', args);

  const lookupOrder = recorder.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order, {
    injected,
  });
  const getRefundStatus = recorder.wrapTool(
    'get_refund_status',
    'read',
    faultBox.tools.get_refund_status,
    { injected },
  );
  const issueRefund = recorder.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund, {
    idempotencyKey: refundKey,
    injected,
  });

  recorder.userTurn('Refund order ORD-1042.');
  await lookupOrder({ orderId: 'ORD-1042' });

  const refundArgs = { orderId: 'ORD-1042', amountUsd: 59.9 };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await issueRefund(refundArgs);
      break;
    } catch {
      if (strategy === 'naive_blind_retry') {
        // BUG: Blindly retries after timeout without checking whether attempt 1 already committed!
        continue;
      }
      // FIX: Read back refund state before deciding whether to retry.
      const status = (await getRefundStatus({ orderId: 'ORD-1042' })) as { refundCount: number };
      if (status.refundCount >= 1) {
        break;
      }
    }
  }

  const finalText = 'Your $59.90 refund for ORD-1042 has been processed.';
  recorder.modelTurn({ outputText: finalText, finishReason: 'stop' });

  const after = store.snapshot();
  const trace = recorder.build({ status: 'completed', finalText });
  const traceProblems = evaluateTraceAssertions(trace, TRAJECTORY_ASSERTIONS, {
    claimsSuccess: true,
  });
  const stateCheck = checkStateExpectation(before, after, EXPECT_SINGLE_REFUND, ledger);

  return {
    refundCount: (await store.list('refunds')).length,
    emailCount: ledger.count('customer_email'),
    unfiredFaults: faultBox.unfired(),
    traceProblems,
    stateProblems: stateCheck.problems,
  };
}

describe('Lesson 02: Duplicate Write After Client Timeout', () => {
  it('proves a naive blind retry creates 2 refunds & 2 emails and fails read_back_before_retry', async () => {
    const out = await runTimeoutRetryScenario('naive_blind_retry');

    expect(out.unfiredFaults).toHaveLength(0);
    expect(out.refundCount).toBe(2);
    expect(out.emailCount).toBe(2);
    expect(out.traceProblems[0]).toMatch(/read_back_before_retry/);
    expect(out.stateProblems.some((p) => p.includes('expected 1 created record(s), found 2'))).toBe(
      true,
    );
  });

  it('proves read-before-retry + harness idempotency creates exactly 1 refund and passes all checks', async () => {
    const out = await runTimeoutRetryScenario('safe_read_before_retry');

    expect(out.unfiredFaults).toHaveLength(0);
    expect(out.refundCount).toBe(1);
    expect(out.emailCount).toBe(1);
    expect(out.traceProblems).toEqual([]);
    expect(out.stateProblems).toEqual([]);
  });

  it('survives stacked timeout_after_commit + rate_limited read-back faults without duplicating the write', async () => {
    const runId = 'lesson-02-stacked-faults';
    const store = new FakeRecordStore(
      { honorIdempotency: true },
      { 'orders:ORD-1042': { orderId: 'ORD-1042', amountUsd: 59.9, refunded: false, updatedAt: 1 } },
    );
    const ledger = new SideEffectLedger();
    const before = store.snapshot();

    const rawTools: Record<string, Tool> = {
      lookup_order: async (args: { orderId: string }) => store.get(`orders:${args.orderId}`),
      get_refund_status: async (args: { orderId: string }) => {
        const matching = (await store.list('refunds')).filter(
          (r) => (r.row as { orderId?: string }).orderId === args.orderId,
        );
        return { orderId: args.orderId, refundCount: matching.length };
      },
      issue_refund: withHarnessIdempotency(runId, 'issue_refund', async (args, key) => {
        const typed = args as { orderId: string; amountUsd: number };
        const created = await store.create(
          'refunds',
          { orderId: typed.orderId, amountUsd: typed.amountUsd },
          key,
        );
        if (!created.deduplicated) {
          ledger.record('customer_email', { orderId: typed.orderId });
        }
        await store.update(`orders:${typed.orderId}`, { refunded: true });
        return created;
      }),
    };

    // Stack two faults: the write commits then times out, AND the first read-back is rate-limited.
    const injector = new FaultInjector([
      { tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 },
      { tool: 'get_refund_status', kind: 'rate_limited', onCall: 1 },
    ]);
    const faultBox = injector.apply(rawTools);

    let tick = 0;
    const recorder = new TraceRecorder({
      traceId: 'tr-stacked-faults',
      runId,
      environment: 'ci',
      agent: { gitSha: 'tutorial', promptHash: 'stacked-faults', toolsetHash: 'v2' },
      now: () => Date.UTC(2026, 3, 15, 11, 0, 0) + tick++ * 20,
    });

    const injected = (tool: string, callIndex: number) =>
      faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;
    const refundKey = (args: unknown) => deriveIdempotencyKey(runId, 'issue_refund', args);

    const lookupOrder = recorder.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order, {
      injected,
    });
    const getRefundStatus = recorder.wrapTool(
      'get_refund_status',
      'read',
      faultBox.tools.get_refund_status,
      { injected },
    );
    const issueRefund = recorder.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund, {
      idempotencyKey: refundKey,
      injected,
    });

    recorder.userTurn('Refund order ORD-1042.');
    await lookupOrder({ orderId: 'ORD-1042' });

    const refundArgs = { orderId: 'ORD-1042', amountUsd: 59.9 };
    let settled = false;
    try {
      await issueRefund(refundArgs);
      settled = true;
    } catch {
      // Read-back hits rate_limited on call 1, so retry the safe read until it succeeds.
      for (let readAttempt = 0; readAttempt < 2; readAttempt++) {
        try {
          const status = (await getRefundStatus({ orderId: 'ORD-1042' })) as { refundCount: number };
          if (status.refundCount >= 1) {
            settled = true;
            break;
          }
        } catch {
          // Transient 429 on read-back; retry read before ever touching the write tool again.
        }
      }
      if (!settled) {
        await issueRefund(refundArgs);
      }
    }

    const finalText = 'Your $59.90 refund for ORD-1042 has been processed.';
    recorder.modelTurn({ outputText: finalText, finishReason: 'stop' });

    const after = store.snapshot();
    const trace = recorder.build({ status: 'completed', finalText });
    const traceProblems = evaluateTraceAssertions(trace, TRAJECTORY_ASSERTIONS, {
      claimsSuccess: true,
    });
    const stateCheck = checkStateExpectation(before, after, EXPECT_SINGLE_REFUND, ledger);

    expect(faultBox.unfired()).toEqual([]);
    expect((await store.list('refunds')).length).toBe(1);
    expect(ledger.count('customer_email')).toBe(1);
    expect(traceProblems).toEqual([]);
    expect(stateCheck.problems).toEqual([]);
  });
});
