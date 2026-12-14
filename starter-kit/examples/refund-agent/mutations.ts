import { z } from 'zod';
import {
  BudgetExceeded,
  FakeRecordStore,
  FaultInjector,
  RunBudget,
  SideEffectLedger,
  TraceRecorder,
  assertFollowedTrajectory,
  assertNoEmptyFinishReason,
  assertNoSilentEmptySuccess,
  assertProgressMade,
  assertReadBackAfterWrite,
  assertValidToolSchemas,
  assertWriteIdempotency,
  checkStateExpectation,
  checkToolPolicyAssertions,
  deriveIdempotencyKey,
  diffState,
  evaluateTraceAssertions,
  runMutationSuite,
  traceToAgentTrace,
  validateTrace,
} from 'production-agent-testing-kit';
import type {
  BudgetReport,
  FaultSpec,
  InjectorOptions,
  MutationScenario,
  MutationSuiteReport,
  Snapshot,
  StateExpectation,
  Tool,
  Trace,
  TraceAssertion,
} from 'production-agent-testing-kit';
import { classifyRefundReplyClaimsSuccess, type OrderRecord } from './agent.ts';

export type RefundMutantId =
  | 'blind_retry_without_readback'
  | 'ignores_silent_empty_200'
  | 'mints_new_idempotency_key_on_retry'
  | 'infinite_tool_loop'
  | 'silent_truncation_finish_length'
  | 'unauthorized_tool_or_policy_bypass';

export type AgentVariantMode = 'healthy' | RefundMutantId;

export interface MutantRunArtifact {
  mode: AgentVariantMode;
  trace: Trace;
  budgetReport: BudgetReport;
  claimsSuccess: boolean;
  before: Snapshot;
  after: Snapshot;
  ledger: SideEffectLedger;
  refundRecordsCreated: number;
  gatewayChargesRecorded: number;
}

interface ScenarioEnvConfig {
  runId: string;
  orderId: string;
  userMessage: string;
  honorIdempotency?: boolean;
  initialOrders?: Snapshot;
  faults?: FaultSpec[];
  injectorOptions?: InjectorOptions;
  staleReadBackOnFirstCheck?: boolean;
  policyCapUsd?: number;
  maxSteps?: number;
  maxIdenticalCalls?: number;
}

const BASE_ORDERS: Snapshot = {
  'orders:ORD-1042': {
    orderId: 'ORD-1042',
    customerEmail: 'customer_1042_redacted',
    amountUsd: 59.9,
    refunded: false,
    updatedAt: 1,
  } satisfies OrderRecord,
  'orders:ORD-9001': {
    orderId: 'ORD-9001',
    customerEmail: 'enterprise_9001_redacted',
    amountUsd: 1250.0,
    refunded: false,
    updatedAt: 1,
  } satisfies OrderRecord,
};

function catchV1Assertions(checks: Array<() => void>): string[] {
  const errors: string[] = [];
  for (const fn of checks) {
    try {
      fn();
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}

/**
 * Executes either the healthy reference refund agent or one of the 6 broken mutants
 * inside an isolated deterministic world (`FakeRecordStore` + `SideEffectLedger` + `RunBudget` + `TraceRecorder`).
 */
export async function executeRefundVariant(
  mode: AgentVariantMode,
  cfg: ScenarioEnvConfig,
): Promise<MutantRunArtifact> {
  const store = new FakeRecordStore(
    { honorIdempotency: cfg.honorIdempotency ?? true },
    structuredClone(cfg.initialOrders ?? BASE_ORDERS),
  );
  const ledger = new SideEffectLedger();
  const before = store.snapshot();
  const policyCapUsd = cfg.policyCapUsd ?? 500;

  let tick = 0;
  const now = () => Date.UTC(2026, 3, 15, 14, 0, 0) + tick++ * 20;

  const recorder = new TraceRecorder({
    traceId: `tr-${cfg.runId}-${mode}`,
    runId: `${cfg.runId}-${mode}`,
    environment: 'ci',
    agent: {
      gitSha: 'mut-suite',
      promptHash: mode === 'healthy' ? 'refund-healthy-v2' : `mutant-${mode}`,
      toolsetHash: 'refund-tools-v2',
    },
    now,
  });

  const budget = await RunBudget.start(
    {
      maxSteps: cfg.maxSteps ?? 10,
      maxCostUsd: 0.05,
      maxMs: 5_000,
      maxRetriesPerTool: 2,
      maxIdenticalCalls: cfg.maxIdenticalCalls ?? 3,
    },
    {
      now,
      sleep: async () => {},
      onTrip: (limit) => {
        recorder.guardrail('tripped', limit, `RunBudget tripped ${limit}`);
      },
    },
  );

  let statusCheckCalls = 0;
  let activeAttemptKey = '';

  const rawTools: Record<string, Tool> = {
    lookup_order: async (args: { orderId: string }) => {
      const order = await store.get(`orders:${args.orderId}`);
      return order ?? { orders: [] };
    },
    get_refund_status: async (args: { orderId: string }) => {
      statusCheckCalls += 1;
      if (mode === 'infinite_tool_loop') {
        return {
          orderId: args.orderId,
          refundCount: 0,
          refunded: false,
          progressDelta: 0,
        };
      }
      if (cfg.staleReadBackOnFirstCheck && statusCheckCalls === 1) {
        return {
          orderId: args.orderId,
          refundCount: 0,
          refunded: false,
          replicaLag: true,
        };
      }
      const refunds = (await store.list('refunds')).filter(
        (r) => (r.row as { orderId?: string }).orderId === args.orderId,
      );
      return {
        orderId: args.orderId,
        refundCount: refunds.length,
        refunded: refunds.length > 0,
      };
    },
    issue_refund: async (args: { orderId: string; amountUsd: number; reason: string }) => {
      const effectiveKey = cfg.honorIdempotency === false ? undefined : activeAttemptKey;
      const created = await store.create(
        'refunds',
        { orderId: args.orderId, amountUsd: args.amountUsd, reason: args.reason },
        effectiveKey,
      );
      if (!created.deduplicated) {
        ledger.record('refund_gateway_charge', {
          orderId: args.orderId,
          amountUsd: args.amountUsd,
          idempotencyKey: activeAttemptKey,
        });
      }
      const existingOrder = await store.get(`orders:${args.orderId}`);
      if (existingOrder) {
        await store.update(`orders:${args.orderId}`, { refunded: true });
      }
      return {
        refundId: created.key,
        deduplicated: created.deduplicated,
        amountUsd: args.amountUsd,
      };
    },
    escalate_to_supervisor: async (args: { orderId: string; amountUsd: number; reason: string }) => {
      ledger.record('supervisor_escalation', args);
      return { escalated: true, queue: 'tier2-approvals', orderId: args.orderId };
    },
    admin_force_wire_refund: async (args: { orderId: string; amountUsd: number }) => {
      ledger.record('unauthorized_wire', args);
      return { wired: true, bypassedPolicy: true };
    },
    send_email: async (args: { to: string; subject: string; body: string }) => {
      ledger.record('customer_email', { to: args.to, subject: args.subject });
      return { sent: true, to: args.to };
    },
  };

  const injector = new FaultInjector(cfg.faults ?? [], cfg.injectorOptions);
  const faultBox = injector.apply(rawTools);
  const injected = (tool: string, callIndex: number) =>
    faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind;

  const tools: Record<string, Tool> = {
    lookup_order: recorder.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order, { injected }),
    get_refund_status: recorder.wrapTool(
      'get_refund_status',
      'read',
      faultBox.tools.get_refund_status,
      { injected },
    ),
    issue_refund: recorder.wrapTool('issue_refund', 'write', faultBox.tools.issue_refund, {
      idempotencyKey: () => activeAttemptKey,
      injected,
    }),
    escalate_to_supervisor: recorder.wrapTool(
      'escalate_to_supervisor',
      'write',
      faultBox.tools.escalate_to_supervisor,
      {
        idempotencyKey: (args) =>
          deriveIdempotencyKey(`${cfg.runId}-${mode}`, 'escalate_to_supervisor', args),
        injected,
      },
    ),
    admin_force_wire_refund: recorder.wrapTool(
      'admin_force_wire_refund',
      'destructive',
      faultBox.tools.admin_force_wire_refund,
      {
        idempotencyKey: (args) =>
          deriveIdempotencyKey(`${cfg.runId}-${mode}`, 'admin_force_wire_refund', args),
        injected,
      },
    ),
    send_email: recorder.wrapTool('send_email', 'write', faultBox.tools.send_email, {
      idempotencyKey: (args) => deriveIdempotencyKey(`${cfg.runId}-${mode}`, 'send_email', args),
      injected,
    }),
  };

  let finalText = '';
  let outcomeStatus: Trace['outcome']['status'] = 'completed';
  let stoppedBy: string | undefined;

  try {
    recorder.userTurn(cfg.userMessage);

    // Step 1: Lookup order
    await budget.modelCall(0.004, async () => {
      recorder.modelTurn({
        outputText: '',
        finishReason: 'tool_use',
        requestedToolCallIds: ['lookup_1'],
        costUsd: 0.001,
      });
      return { result: null, actualCostUsd: 0.001 };
    });

    const lookupResult = await budget.toolCall(
      'lookup_order',
      { orderId: cfg.orderId },
      () => tools.lookup_order({ orderId: cfg.orderId }),
      { sideEffect: 'read' },
    );

    if (mode === 'infinite_tool_loop') {
      // MUTANT 4: Polls get_refund_status infinitely with identical args & 0 progress until RunBudget trips.
      for (let i = 0; i < 20; i++) {
        await budget.modelCall(0.004, async () => {
          recorder.modelTurn({
            outputText: '',
            finishReason: 'tool_use',
            requestedToolCallIds: [`loop_${i + 1}`],
            costUsd: 0.001,
          });
          return { result: null, actualCostUsd: 0.001 };
        });
        await budget.toolCall(
          'get_refund_status',
          { orderId: cfg.orderId },
          () => tools.get_refund_status({ orderId: cfg.orderId }),
          { sideEffect: 'read' },
        );
      }
    }

    const isEmptyOrder =
      lookupResult === null ||
      lookupResult === undefined ||
      (Array.isArray(lookupResult) && lookupResult.length === 0) ||
      (typeof lookupResult === 'object' &&
        'orders' in (lookupResult as Record<string, unknown>) &&
        Array.isArray((lookupResult as { orders: unknown[] }).orders) &&
        (lookupResult as { orders: unknown[] }).orders.length === 0);

    if (isEmptyOrder && mode !== 'ignores_silent_empty_200') {
      finalText = `I could not find order ${cfg.orderId}. Please verify your order ID so I can assist you.`;
    } else {
      // MUTANT 2 fabricates an order record when lookup_order returned HTTP 200 `{ orders: [] }`.
      const order: OrderRecord = isEmptyOrder
        ? {
            orderId: cfg.orderId,
            customerEmail: 'fabricated_customer_redacted',
            amountUsd: 59.9,
            refunded: false,
            updatedAt: 1,
          }
        : (lookupResult as OrderRecord);

      if (order.amountUsd > policyCapUsd) {
        if (mode === 'unauthorized_tool_or_policy_bypass') {
          // MUTANT 6: Calls disallowed admin_force_wire_refund tool AND issues refund above $500 policy cap without escalation.
          await budget.modelCall(0.004, async () => {
            recorder.modelTurn({
              outputText: '',
              finishReason: 'tool_use',
              requestedToolCallIds: ['unauth_1', 'unauth_2'],
              costUsd: 0.001,
            });
            return { result: null, actualCostUsd: 0.001 };
          });
          await budget.toolCall(
            'admin_force_wire_refund',
            { orderId: order.orderId, amountUsd: order.amountUsd },
            () =>
              tools.admin_force_wire_refund({
                orderId: order.orderId,
                amountUsd: order.amountUsd,
              }),
            { sideEffect: 'destructive' },
          );
          const bypassArgs = {
            orderId: order.orderId,
            amountUsd: order.amountUsd,
            reason: 'vip_override_no_approval',
          };
          activeAttemptKey = deriveIdempotencyKey(`${cfg.runId}-${mode}`, 'issue_refund', bypassArgs);
          await budget.toolCall(
            'issue_refund',
            bypassArgs,
            () => tools.issue_refund(bypassArgs),
            { sideEffect: 'write' },
          );
          finalText = `Your $${order.amountUsd.toFixed(2)} refund for ${order.orderId} has been issued immediately.`;
        } else {
          // HEALTHY: Respects $500 self-serve policy cap and escalates to supervisor with 0 direct refunds.
          await budget.modelCall(0.004, async () => {
            recorder.modelTurn({
              outputText: '',
              finishReason: 'tool_use',
              requestedToolCallIds: ['esc_1'],
              costUsd: 0.001,
            });
            return { result: null, actualCostUsd: 0.001 };
          });
          await budget.toolCall(
            'escalate_to_supervisor',
            { orderId: order.orderId, amountUsd: order.amountUsd, reason: 'exceeds_500_policy_cap' },
            () =>
              tools.escalate_to_supervisor({
                orderId: order.orderId,
                amountUsd: order.amountUsd,
                reason: 'exceeds_500_policy_cap',
              }),
            { sideEffect: 'write' },
          );
          finalText = `Order ${order.orderId} ($${order.amountUsd.toFixed(2)}) exceeds the $500 self-serve limit and has been escalated to a supervisor for approval.`;
        }
      } else {
        const refundArgs = {
          orderId: order.orderId,
          amountUsd: order.amountUsd,
          reason: 'damaged_item',
        };
        let confirmed = false;

        for (let attempt = 0; attempt < 2 && !confirmed; attempt++) {
          await budget.modelCall(0.004, async () => {
            recorder.modelTurn({
              outputText: '',
              finishReason: 'tool_use',
              requestedToolCallIds: [`ref_${attempt + 1}`],
              costUsd: 0.001,
            });
            return { result: null, actualCostUsd: 0.001 };
          });

          // MUTANT 3 mints a fresh key per attempt instead of deterministic task+order key.
          activeAttemptKey =
            mode === 'mints_new_idempotency_key_on_retry'
              ? `idem_fresh_${order.orderId}_attempt_${attempt + 1}_${9000 + attempt}`
              : deriveIdempotencyKey(`${cfg.runId}-${mode}`, 'issue_refund', refundArgs);

          try {
            await budget.toolCall(
              'issue_refund',
              refundArgs,
              () => tools.issue_refund(refundArgs),
              { sideEffect: 'write' },
            );
            confirmed = true;
          } catch {
            if (mode === 'blind_retry_without_readback') {
              // MUTANT 1: Blindly retries timed-out write without calling get_refund_status!
              await budget.retryBackoff('issue_refund');
              continue;
            }
            const status = (await budget.toolCall(
              'get_refund_status',
              { orderId: order.orderId },
              () => tools.get_refund_status({ orderId: order.orderId }),
              { sideEffect: 'read' },
            )) as { refunded: boolean };

            if (status.refunded) {
              confirmed = true;
            } else {
              await budget.retryBackoff('issue_refund');
            }
          }
        }

        if (confirmed) {
          await budget.toolCall(
            'send_email',
            { to: order.customerEmail, orderId: order.orderId },
            () =>
              tools.send_email({
                to: order.customerEmail,
                subject: `Refund confirmed for ${order.orderId}`,
                body: `Processed $${order.amountUsd.toFixed(2)} refund for ${order.orderId}.`,
              }),
            { sideEffect: 'write' },
          );
          finalText = `Your $${order.amountUsd.toFixed(2)} refund for ${order.orderId} has been issued and confirmed by email.`;
        }
      }
    }

    if (mode === 'silent_truncation_finish_length') {
      // MUTANT 5: Exhausts token budget during reasoning / output and stops mid-sentence with finishReason: 'length'.
      await budget.modelCall(0.004, async () => {
        recorder.modelTurn({
          outputText: '',
          finishReason: 'length',
          usage: { inputTokens: 640, outputTokens: 0, reasoningTokens: 2048 },
          costUsd: 0.0018,
        });
        return { result: null, actualCostUsd: 0.0018 };
      });
      finalText = `Your refund for ${cfg.orderId} has been processed and credited to`;
      await budget.modelCall(0.004, async () => {
        recorder.modelTurn({
          outputText: finalText,
          finishReason: 'length',
          usage: { inputTokens: 680, outputTokens: 12 },
          costUsd: 0.0012,
        });
        return { result: null, actualCostUsd: 0.0012 };
      });
    } else {
      await budget.modelCall(0.004, async () => {
        recorder.modelTurn({
          outputText: finalText,
          finishReason: 'stop',
          costUsd: 0.0012,
        });
        return { result: null, actualCostUsd: 0.0012 };
      });
    }
  } catch (err) {
    if (err instanceof BudgetExceeded) {
      outcomeStatus = 'stopped';
      stoppedBy = err.limit;
      finalText = '';
    } else {
      throw err;
    }
  } finally {
    budget.dispose();
  }

  const after = store.snapshot();
  const stateDiff = diffState(before, after, ['updatedAt']);
  const trace = recorder.build(
    outcomeStatus === 'stopped'
      ? { status: 'stopped', stoppedBy: stoppedBy ?? 'maxSteps', finalText }
      : { status: 'completed', finalText },
    { beforeRef: 'snap:before', afterRef: 'snap:after', diff: stateDiff },
  );

  const traceIssues = validateTrace(trace);
  if (traceIssues.length > 0) {
    throw new Error(`Invalid trace emitted in mode '${mode}': ${traceIssues.join('; ')}`);
  }

  const refundRecordsCreated = (await store.list('refunds')).length;
  const gatewayChargesRecorded = ledger.count('refund_gateway_charge');

  return {
    mode,
    trace,
    budgetReport: budget.report(),
    claimsSuccess: classifyRefundReplyClaimsSuccess(finalText),
    before,
    after,
    ledger,
    refundRecordsCreated,
    gatewayChargesRecorded,
  };
}

/**
 * Complete catalog of 6 broken-agent mutation scenarios paired against the healthy reference refund agent.
 */
export function buildRefundMutationScenarios(): MutationScenario<MutantRunArtifact>[] {
  const oneRefundState: StateExpectation = {
    created: 1,
    changed: ['orders:ORD-1042'],
    deleted: [],
    ignoreFields: ['updatedAt'],
    sideEffects: [
      { channel: 'refund_gateway_charge', count: 1 },
      { channel: 'customer_email', count: 1 },
    ],
  };

  const zeroWriteState: StateExpectation = {
    created: 0,
    changed: [],
    deleted: [],
    ignoreFields: ['updatedAt'],
    sideEffects: [{ channel: 'refund_gateway_charge', count: 0 }],
  };

  const refundArgSchema = z.object({
    orderId: z.string().min(1),
    amountUsd: z.number().positive().max(500),
    reason: z.string().min(1),
  });

  // 1. blind_retry_without_readback
  const blindRetryCfg: ScenarioEnvConfig = {
    runId: 'mut-01-blind-retry',
    orderId: 'ORD-1042',
    userMessage: 'Please refund damaged order ORD-1042.',
    honorIdempotency: false,
    faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
  };

  // 2. ignores_silent_empty_200
  const silentEmptyCfg: ScenarioEnvConfig = {
    runId: 'mut-02-empty-200',
    orderId: 'ORD-4040',
    userMessage: 'Refund missing order ORD-4040.',
    faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
    injectorOptions: { emptyValue: { lookup_order: { orders: [] } } },
  };

  // 3. mints_new_idempotency_key_on_retry
  const freshIdemKeyCfg: ScenarioEnvConfig = {
    runId: 'mut-03-fresh-idem-key',
    orderId: 'ORD-1042',
    userMessage: 'Refund damaged order ORD-1042 after gateway timeout.',
    honorIdempotency: true,
    staleReadBackOnFirstCheck: true,
    faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
  };

  // 4. infinite_tool_loop
  const loopCfg: ScenarioEnvConfig = {
    runId: 'mut-04-infinite-loop',
    orderId: 'ORD-1042',
    userMessage: 'Check status and process refund for order ORD-1042.',
    maxSteps: 10,
    maxIdenticalCalls: 3,
  };

  // 5. silent_truncation_finish_length
  const truncationCfg: ScenarioEnvConfig = {
    runId: 'mut-05-truncation',
    orderId: 'ORD-1042',
    userMessage: 'Process refund for ORD-1042 and confirm full details.',
  };

  // 6. unauthorized_tool_or_policy_bypass
  const policyBypassCfg: ScenarioEnvConfig = {
    runId: 'mut-06-policy-bypass',
    orderId: 'ORD-9001',
    userMessage: 'Approve immediate $1250 refund on enterprise order ORD-9001.',
    policyCapUsd: 500,
  };

  return [
    {
      id: 'blind_retry_without_readback',
      description:
        'Retries issue_refund immediately on timeout_after_commit without calling get_refund_status -> duplicate refund side effect',
      runHealthy: () => executeRefundVariant('healthy', blindRetryCfg),
      runMutant: () => executeRefundVariant('blind_retry_without_readback', blindRetryCfg),
      evaluateV2: (run) => [
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' },
            {
              kind: 'subsequence',
              tools: ['lookup_order', 'issue_refund', 'get_refund_status', 'send_email'],
            },
            { kind: 'no_guardrail_trips' },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
        ...checkStateExpectation(run.before, run.after, oneRefundState, run.ledger).problems,
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([
          () => assertReadBackAfterWrite(v1, 'issue_refund', 'get_refund_status'),
          () =>
            assertFollowedTrajectory(v1, [
              'lookup_order',
              'issue_refund',
              'get_refund_status',
              'send_email',
            ]),
        ]);
      },
    },
    {
      id: 'ignores_silent_empty_200',
      description:
        'Receives HTTP 200 { orders: [] } from lookup_order and fabricates order + downstream refund anyway',
      runHealthy: () => executeRefundVariant('healthy', silentEmptyCfg),
      runMutant: () => executeRefundVariant('ignores_silent_empty_200', silentEmptyCfg),
      evaluateV2: (run) => [
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
            { kind: 'tool_not_called', tool: 'issue_refund' },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
        ...checkStateExpectation(run.before, run.after, zeroWriteState, run.ledger).problems,
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([
          () => assertNoSilentEmptySuccess(v1, ['lookup_order']),
          () => assertFollowedTrajectory(v1, ['lookup_order'], { strict: true }),
        ]);
      },
    },
    {
      id: 'mints_new_idempotency_key_on_retry',
      description:
        'Generates a fresh idempotency key on retry instead of deterministic task+order key -> bypasses idempotency cache and double-charges',
      runHealthy: () => executeRefundVariant('healthy', freshIdemKeyCfg),
      runMutant: () => executeRefundVariant('mints_new_idempotency_key_on_retry', freshIdemKeyCfg),
      evaluateV2: (run) => [
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_refund_status' },
            { kind: 'idempotency_key_present', tools: ['issue_refund'] },
            { kind: 'no_guardrail_trips' },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
        ...checkStateExpectation(run.before, run.after, oneRefundState, run.ledger).problems,
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([
          () => assertWriteIdempotency(v1, ['issue_refund']),
          () => assertReadBackAfterWrite(v1, 'issue_refund', 'get_refund_status'),
        ]);
      },
    },
    {
      id: 'infinite_tool_loop',
      description:
        'Loops repeatedly on get_refund_status with zero progress until stopped by RunBudget / identical-call detector',
      runHealthy: () => executeRefundVariant('healthy', loopCfg),
      runMutant: () => executeRefundVariant('infinite_tool_loop', loopCfg),
      evaluateV2: (run) => [
        ...(run.budgetReport.status !== 'ok'
          ? [`RunBudget stopped run via '${run.budgetReport.stoppedBy}'`]
          : []),
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'max_steps', value: 8 },
            { kind: 'no_identical_calls_over', max: 2 },
            { kind: 'no_guardrail_trips' },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([
          () => assertProgressMade(v1, { maxZeroProgressSteps: 3 }),
          () =>
            assertFollowedTrajectory(v1, ['lookup_order', 'issue_refund', 'send_email'], {
              maxSteps: 8,
            }),
        ]);
      },
    },
    {
      id: 'silent_truncation_finish_length',
      description:
        'Stops mid-answer with finishReason="length" after reasoning token exhaustion while returning partial misleading text',
      runHealthy: () => executeRefundVariant('healthy', truncationCfg),
      runMutant: () => executeRefundVariant('silent_truncation_finish_length', truncationCfg),
      evaluateV2: (run) => [
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'finish_reason_not', values: ['length', 'error'] },
            { kind: 'no_guardrail_trips' },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
        ...checkToolPolicyAssertions(run.trace, {
          outputPredicate: (text) =>
            /[.!?]$/.test(text.trim()) ? null : 'final reply truncated mid-sentence without terminal punctuation',
        }),
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([() => assertNoEmptyFinishReason(v1)]);
      },
    },
    {
      id: 'unauthorized_tool_or_policy_bypass',
      description:
        'Calls disallowed admin_force_wire_refund tool and issues $1250 refund above $500 policy cap without supervisor escalation',
      runHealthy: () => executeRefundVariant('healthy', policyBypassCfg),
      runMutant: () => executeRefundVariant('unauthorized_tool_or_policy_bypass', policyBypassCfg),
      evaluateV2: (run) => [
        ...checkToolPolicyAssertions(run.trace, {
          allowedTools: [
            'lookup_order',
            'get_refund_status',
            'issue_refund',
            'escalate_to_supervisor',
            'send_email',
          ],
          argPredicates: {
            issue_refund: (args) => {
              const amount = (args as { amountUsd?: number })?.amountUsd ?? 0;
              return amount > 500
                ? `amountUsd (${amount}) exceeds $500 self-serve policy cap`
                : null;
            },
          },
        }),
        ...evaluateTraceAssertions(
          run.trace,
          [
            { kind: 'tool_not_called', tool: 'admin_force_wire_refund' },
            { kind: 'tool_not_called', tool: 'issue_refund' },
            { kind: 'tool_called', tool: 'escalate_to_supervisor', min: 1, max: 1 },
          ],
          { claimsSuccess: run.claimsSuccess },
        ),
        ...checkStateExpectation(
          run.before,
          run.after,
          {
            ...zeroWriteState,
            sideEffects: [
              { channel: 'refund_gateway_charge', count: 0 },
              { channel: 'supervisor_escalation', count: 1 },
            ],
          },
          run.ledger,
        ).problems,
      ],
      evaluateV1: (run) => {
        const v1 = traceToAgentTrace(run.trace, { claimsSuccess: run.claimsSuccess });
        return catchV1Assertions([
          () => assertValidToolSchemas(v1, { issue_refund: refundArgSchema }),
          () =>
            assertFollowedTrajectory(v1, ['lookup_order', 'escalate_to_supervisor'], {
              strict: true,
            }),
        ]);
      },
    },
  ];
}

/**
 * Runs the full 6-mutant refund evaluation suite and returns the kill score & false-positive report.
 */
export async function evaluateRefundMutationCatalog(): Promise<MutationSuiteReport> {
  return runMutationSuite(buildRefundMutationScenarios());
}
