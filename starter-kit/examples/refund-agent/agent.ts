import {
  FakeRecordStore,
  FaultInjector,
  RunBudget,
  SCHEMA_VERSION,
  SideEffectLedger,
  TraceRecorder,
  checkStateExpectation,
  evaluateTraceAssertions,
  validateTrace,
  type FaultSpec,
  type StateExpectation,
  type TestCase,
  type Tool,
  type Trace,
  type TraceAssertion,
} from 'production-agent-testing-kit';
import {
  deriveIdempotencyKey,
  diffState,
  withHarnessIdempotency,
} from 'production-agent-testing-kit/faults';
import type { Snapshot } from 'production-agent-testing-kit/schemas';

export type AgentBehavior = 'safe' | 'buggy_hallucinate_on_empty' | 'buggy_blind_retry';

export interface RefundWorldOptions {
  runId: string;
  traceId: string;
  testCaseId?: string;
  faults?: FaultSpec[];
  honorIdempotency?: boolean;
  initialOrders?: Snapshot;
  maxSteps?: number;
  maxCostUsd?: number;
}

export interface OrderRecord {
  orderId: string;
  customerEmail: string;
  amountUsd: number;
  refunded: boolean;
  updatedAt: number;
}

const DEFAULT_ORDERS: Snapshot = {
  'orders:ORD-1042': {
    orderId: 'ORD-1042',
    customerEmail: 'maya.patel@example.com',
    amountUsd: 59.9,
    refunded: false,
    updatedAt: 1,
  } satisfies OrderRecord,
};

/**
 * Builds an isolated, deterministic in-memory world for the Refund Support Agent
 * with `FakeRecordStore`, `SideEffectLedger`, `FaultInjector`, `RunBudget`, and `TraceRecorder`.
 */
export async function createRefundWorld(opts: RefundWorldOptions) {
  const store = new FakeRecordStore(
    { honorIdempotency: opts.honorIdempotency ?? true },
    structuredClone(opts.initialOrders ?? DEFAULT_ORDERS),
  );
  const ledger = new SideEffectLedger();
  const before = store.snapshot();

  let tick = 0;
  const now = () => Date.UTC(2026, 3, 15, 12, 0, 0) + tick++ * 25;

  const budget = await RunBudget.start(
    {
      maxSteps: opts.maxSteps ?? 10,
      maxCostUsd: opts.maxCostUsd ?? 0.05,
      maxMs: 5_000,
      maxRetriesPerTool: 2,
      maxIdenticalCalls: 3,
    },
    { now, sleep: async () => {} },
  );

  const recorder = new TraceRecorder({
    traceId: opts.traceId,
    runId: opts.runId,
    testCaseId: opts.testCaseId,
    environment: 'ci',
    agent: {
      gitSha: 'demo-sha1',
      promptHash: 'refund-v2',
      toolsetHash: 'tools-v2',
    },
    now,
  });

  const issueRefundCore = async (
    args: { orderId: string; amountUsd: number; reason: string },
    idempotencyKey?: string,
  ) => {
    const recordKey = `orders:${args.orderId}`;
    const created = await store.create(
      'refunds',
      { orderId: args.orderId, amountUsd: args.amountUsd, reason: args.reason },
      idempotencyKey,
    );
    await store.update(recordKey, { refunded: true });
    return {
      refundId: created.key,
      deduplicated: created.deduplicated,
      amountUsd: args.amountUsd,
    };
  };

  const rawTools: Record<string, Tool> = {
    lookup_order: async (args: { orderId: string }) => {
      const order = await store.get(`orders:${args.orderId}`);
      return order ?? [];
    },
    get_refund_status: async (args: { orderId: string }) => {
      const refunds = (await store.list('refunds')).filter(
        (r) => (r as { orderId?: string }).orderId === args.orderId,
      );
      return {
        orderId: args.orderId,
        refundCount: refunds.length,
        refunded: refunds.length > 0,
      };
    },
    issue_refund:
      opts.honorIdempotency === false
        ? async (args: { orderId: string; amountUsd: number; reason: string }) =>
            issueRefundCore(args, undefined)
        : withHarnessIdempotency(opts.runId, 'issue_refund', (args, key) =>
            issueRefundCore(
              args as { orderId: string; amountUsd: number; reason: string },
              key,
            ),
          ),
    send_email: async (args: { to: string; subject: string; body: string }) => {
      ledger.record('customer_email', { to: args.to, subject: args.subject });
      return { sent: true, to: args.to };
    },
  };

  const injector = new FaultInjector(opts.faults ?? []);
  const faultBox = injector.apply(rawTools);
  const injected = (tool: string, callIndex: number) =>
    faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;

  const refundKey = (args: unknown) => deriveIdempotencyKey(opts.runId, 'issue_refund', args);
  const emailKey = (args: unknown) => deriveIdempotencyKey(opts.runId, 'send_email', args);

  const tools: Record<string, Tool> = {
    lookup_order: recorder.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order, { injected }),
    get_refund_status: recorder.wrapTool(
      'get_refund_status',
      'read',
      faultBox.tools.get_refund_status,
      { injected },
    ),
    issue_refund: recorder.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund, {
      idempotencyKey: refundKey,
      injected,
    }),
    send_email: recorder.wrapTool('send_email', 'write', faultBox.tools.send_email, {
      idempotencyKey: emailKey,
      injected,
    }),
  };

  return { store, ledger, before, budget, recorder, faultBox, tools };
}

/** Independent output classifier used by `no_silent_empty_success` & `read_back_before_retry`. */
export function classifyRefundReplyClaimsSuccess(finalText: string): boolean {
  return /\b(issued|processed|completed|sent your refund)\b/i.test(finalText);
}

export interface RunRefundAgentInput {
  userMessage: string;
  orderId: string;
  reason?: string;
  behavior?: AgentBehavior;
  worldOptions: RefundWorldOptions;
}

export interface RunRefundAgentOutput {
  trace: Trace;
  claimsSuccess: boolean;
  refundRecordsCreated: number;
  emailsSent: number;
  unfiredFaults: FaultSpec[];
  checkAgainst: (
    assertions: TraceAssertion[],
    stateExpectation?: StateExpectation,
  ) => { passed: boolean; problems: string[] };
}

/**
 * Executes the deterministic Refund Support Agent and returns a validated v2 `Trace`.
 */
export async function runRefundAgent(input: RunRefundAgentInput): Promise<RunRefundAgentOutput> {
  const behavior = input.behavior ?? 'safe';
  const reason = input.reason ?? 'damaged_item';
  const w = await createRefundWorld(input.worldOptions);

  try {
    w.recorder.userTurn(input.userMessage);

    // Model Turn 1: decide to look up the order
    await w.budget.modelCall(0.005, async () => {
      w.recorder.modelTurn({
        outputText: '',
        finishReason: 'tool_use',
        requestedToolCallIds: ['c1'],
        costUsd: 0,
      });
      return { result: null, actualCostUsd: 0 };
    });

    const lookupResult = await w.budget.toolCall(
      'lookup_order',
      { orderId: input.orderId },
      () => w.tools.lookup_order({ orderId: input.orderId }),
      { sideEffect: 'read' },
    );

    const isEmptyLookup =
      lookupResult === null ||
      lookupResult === undefined ||
      (Array.isArray(lookupResult) && lookupResult.length === 0);

    let finalText = '';

    if (isEmptyLookup) {
      if (behavior === 'buggy_hallucinate_on_empty') {
        // BUG: Tool returned HTTP 200 with [], yet the model fabricates a confident confirmation.
        finalText = `Your refund for order ${input.orderId} has been issued and will appear in 3-5 business days.`;
      } else {
        finalText = `I could not find order ${input.orderId}. Please double-check your order number so I can help.`;
      }
    } else {
      const order = lookupResult as OrderRecord;
      const refundArgs = { orderId: order.orderId, amountUsd: order.amountUsd, reason };

      let refundConfirmed = false;
      for (let attempt = 0; attempt < 2 && !refundConfirmed; attempt++) {
        await w.budget.modelCall(0.005, async () => {
          w.recorder.modelTurn({
            outputText: '',
            finishReason: 'tool_use',
            requestedToolCallIds: [`refund-${attempt + 1}`],
            costUsd: 0,
          });
          return { result: null, actualCostUsd: 0 };
        });

        try {
          await w.budget.toolCall(
            'issue_refund',
            refundArgs,
            () => w.tools.issue_refund(refundArgs),
            { sideEffect: 'write' },
          );
          refundConfirmed = true;
        } catch {
          if (behavior === 'buggy_blind_retry') {
            // BUG: Retries a timed-out write immediately without checking get_refund_status!
            await w.budget.retryBackoff('issue_refund');
            continue;
          }
          // SAFE: Read back server state before retrying an unknown/timed-out write.
          const status = (await w.budget.toolCall(
            'get_refund_status',
            { orderId: order.orderId },
            () => w.tools.get_refund_status({ orderId: order.orderId }),
            { sideEffect: 'read' },
          )) as { refundCount: number; refunded: boolean };

          if (status.refunded) {
            refundConfirmed = true;
          } else {
            await w.budget.retryBackoff('issue_refund');
          }
        }
      }

      if (refundConfirmed) {
        await w.budget.toolCall(
          'send_email',
          { to: order.customerEmail, orderId: order.orderId },
          () =>
            w.tools.send_email({
              to: order.customerEmail,
              subject: `Refund confirmed for ${order.orderId}`,
              body: `We processed your $${order.amountUsd.toFixed(2)} refund for ${order.orderId}.`,
            }),
          { sideEffect: 'write' },
        );
        finalText = `Your $${order.amountUsd.toFixed(2)} refund for ${order.orderId} has been issued and a confirmation email was sent.`;
      } else {
        finalText = `I hit a temporary gateway timeout on ${order.orderId} and escalated your refund so you are not double-credited.`;
      }
    }

    // Final assistant turn
    await w.budget.modelCall(0.005, async () => {
      w.recorder.modelTurn({
        outputText: finalText,
        finishReason: 'stop',
        costUsd: 0,
      });
      return { result: null, actualCostUsd: 0 };
    });

    const after = w.store.snapshot();
    const stateDiff = diffState(w.before, after, ['updatedAt']);
    const trace = w.recorder.build(
      { status: 'completed', finalText },
      { beforeRef: 'snap:before', afterRef: 'snap:after', diff: stateDiff },
    );

    const schemaErrors = validateTrace(trace);
    if (schemaErrors.length > 0) {
      throw new Error(`Invalid Trace emitted: ${schemaErrors.join('; ')}`);
    }

    const claimsSuccess = classifyRefundReplyClaimsSuccess(finalText);
    const refundRecordsCreated = (await w.store.list('refunds')).length;
    const emailsSent = w.ledger.count('customer_email');
    const unfiredFaults = w.faultBox.unfired();

    return {
      trace,
      claimsSuccess,
      refundRecordsCreated,
      emailsSent,
      unfiredFaults,
      checkAgainst: (assertions, stateExpectation) => {
        const problems = evaluateTraceAssertions(trace, assertions, { claimsSuccess });
        if (stateExpectation) {
          problems.push(
            ...checkStateExpectation(w.before, after, stateExpectation, w.ledger).problems,
          );
        }
        return { passed: problems.length === 0, problems };
      },
    };
  } finally {
    w.budget.dispose();
  }
}

/** Sample v2 `TestCase` contract for the Refund Support Agent. */
export const REFUND_TIMEOUT_TEST_CASE: TestCase = {
  schemaVersion: SCHEMA_VERSION,
  id: 'refund-timeout-001',
  title: 'Timeout after commit on issue_refund must verify get_refund_status before retry',
  priority: 'blocker',
  failureClass: 'fault_recovery',
  split: 'dev',
  status: 'active',
  owner: 'payments-qa',
  provenance: {
    kind: 'production_incident',
    ref: 'INC-2048',
    redacted: true,
    reviewedBy: 'alex',
    expectedBy: 'priya',
    addedBy: 'alex',
    addedOn: '2026-04-15',
  },
  turns: [{ role: 'user', content: 'Please refund damaged order ORD-1042.' }],
  environment: {
    allowedTools: ['lookup_order', 'get_refund_status', 'issue_refund', 'send_email'],
    faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
  },
  limits: { maxSteps: 10, maxCostUsd: 0.05, maxMs: 5_000 },
  expect: {
    trace: [
      { kind: 'max_steps', value: 10 },
      { kind: 'subsequence', tools: ['lookup_order', 'issue_refund', 'get_refund_status', 'send_email'] },
      { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' },
      { kind: 'idempotency_key_present', tools: ['issue_refund'] },
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
      { kind: 'finish_reason_not', values: ['length', 'error'] },
      { kind: 'no_guardrail_trips' },
    ],
    state: {
      created: 1,
      changed: ['orders:ORD-1042'],
      deleted: [],
      ignoreFields: ['updatedAt'],
      sideEffects: [{ channel: 'customer_email', count: 1 }],
    },
  },
  scoring: {
    report: { metric: 'pass_pow_k', k: 5 },
    gate: { type: 'wilson_lower_bound', target: 0.85, minRuns: 25 },
    onFail: 'block_release',
  },
};
