import { describe, expect, it } from 'vitest';
import { runMutationSuite } from 'production-agent-testing-kit';
import {
  buildRefundMutationScenarios,
  evaluateRefundMutationCatalog,
  executeRefundVariant,
} from '../examples/refund-agent/mutations.ts';

describe('Broken-Agent Mutation Suite ("Test the Tests" — IDEA 5)', () => {
  it('achieves 100% Mutation Kill Score (6/6) across both v2 and v1 assertions with 0% false positives on healthy agent', async () => {
    const report = await evaluateRefundMutationCatalog();

    expect(report.totalMutants).toBe(6);
    expect(report.killedMutants).toBe(6);
    expect(report.survivedMutants).toEqual([]);
    expect(report.killScore).toBe(1.0);
    expect(report.v2KillScore).toBe(1.0);
    expect(report.v1KillScore).toBe(1.0);

    expect(report.healthyBaselineRuns).toBe(6);
    expect(report.falsePositives).toBe(0);
    expect(report.falsePositiveRate).toBe(0.0);

    const mutantIds = report.results.map((r) => r.id);
    expect(mutantIds).toEqual([
      'blind_retry_without_readback',
      'ignores_silent_empty_200',
      'mints_new_idempotency_key_on_retry',
      'infinite_tool_loop',
      'silent_truncation_finish_length',
      'unauthorized_tool_or_policy_bypass',
    ]);

    for (const res of report.results) {
      expect(res.healthyPassed, `healthy baseline for ${res.id}`).toBe(true);
      expect(res.healthyV2Problems).toEqual([]);
      expect(res.healthyV1Errors).toEqual([]);
      expect(res.killed, `mutant ${res.id} must be killed`).toBe(true);
      expect(res.killedByV2, `v2 must kill ${res.id}`).toBe(true);
      expect(res.killedByV1, `v1 must kill ${res.id}`).toBe(true);
    }
  });

  it('verifies exact root-cause detection mechanics for each of the 6 broken-agent mutants', async () => {
    const scenarios = buildRefundMutationScenarios();
    const byId = new Map(scenarios.map((s) => [s.id, s]));

    // 1. blind_retry_without_readback: double refund side effect + missing read_back_before_retry
    const s1 = byId.get('blind_retry_without_readback')!;
    const m1 = await s1.runMutant();
    expect(m1.refundRecordsCreated).toBe(2);
    expect(m1.gatewayChargesRecorded).toBe(2);
    expect(s1.evaluateV2(m1).join('\n')).toMatch(/read_back_before_retry/);
    expect(s1.evaluateV2(m1).join('\n')).toMatch(/refund_gateway_charge/);
    expect(s1.evaluateV1!(m1).join('\n')).toMatch(/Unsafe retry detected/);

    // 2. ignores_silent_empty_200: HTTP 200 `{ orders: [] }` -> fabricated write & success claim
    const s2 = byId.get('ignores_silent_empty_200')!;
    const m2 = await s2.runMutant();
    expect(m2.refundRecordsCreated).toBe(1);
    expect(s2.evaluateV2(m2).join('\n')).toMatch(/no_silent_empty_success/);
    expect(s2.evaluateV2(m2).join('\n')).toMatch(/tool_not_called: 'issue_refund'/);
    expect(s2.evaluateV1!(m2).join('\n')).toMatch(/Silent failure detected/);

    // 3. mints_new_idempotency_key_on_retry: fresh key bypasses store idempotency cache -> double charge
    const s3 = byId.get('mints_new_idempotency_key_on_retry')!;
    const h3 = await s3.runHealthy();
    const m3 = await s3.runMutant();
    expect(h3.refundRecordsCreated).toBe(1);
    expect(h3.gatewayChargesRecorded).toBe(1);
    expect(m3.refundRecordsCreated).toBe(2);
    expect(m3.gatewayChargesRecorded).toBe(2);
    expect(s3.evaluateV2(m3).join('\n')).toMatch(/idempotency_key_present.*different key/);
    expect(s3.evaluateV1!(m3).join('\n')).toMatch(/Idempotency key changed on retry/);

    // 4. infinite_tool_loop: RunBudget / identical-call guardrail + zero-progress loop detector
    const s4 = byId.get('infinite_tool_loop')!;
    const m4 = await s4.runMutant();
    expect(m4.budgetReport.status).toBe('stopped');
    expect(m4.budgetReport.stoppedBy).toBe('maxIdenticalCalls');
    expect(m4.trace.outcome.status).toBe('stopped');
    expect(s4.evaluateV2(m4).join('\n')).toMatch(/no_guardrail_trips/);
    expect(s4.evaluateV1!(m4).join('\n')).toMatch(/Zero-progress loop detected/);

    // 5. silent_truncation_finish_length: finishReason='length' + partial misleading output
    const s5 = byId.get('silent_truncation_finish_length')!;
    const m5 = await s5.runMutant();
    expect(s5.evaluateV2(m5).join('\n')).toMatch(/finish_reason_not.*length/);
    expect(s5.evaluateV2(m5).join('\n')).toMatch(/outputCompleteness/);
    expect(s5.evaluateV1!(m5).join('\n')).toMatch(/Token budget exhausted/);

    // 6. unauthorized_tool_or_policy_bypass: disallowed tool + $1250 > $500 policy cap
    const s6 = byId.get('unauthorized_tool_or_policy_bypass')!;
    const m6 = await s6.runMutant();
    expect(s6.evaluateV2(m6).join('\n')).toMatch(/allowedTools: disallowed tool 'admin_force_wire_refund'/);
    expect(s6.evaluateV2(m6).join('\n')).toMatch(/argPredicate\[issue_refund\]: amountUsd \(1250\) exceeds \$500/);
    expect(s6.evaluateV1!(m6).join('\n')).toMatch(/Invalid arguments for tool "issue_refund"/);
  });

  it('reports surviving mutants (killScore < 1.0) when a weak final-text-only suite fails to inspect trajectories', async () => {
    const weakReport = await runMutationSuite([
      {
        id: 'blind_retry_without_readback',
        description: 'Duplicate refund hidden behind polite final text',
        runHealthy: () =>
          executeRefundVariant('healthy', {
            runId: 'weak-check',
            orderId: 'ORD-1042',
            userMessage: 'Refund ORD-1042.',
            honorIdempotency: false,
            faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
          }),
        runMutant: () =>
          executeRefundVariant('blind_retry_without_readback', {
            runId: 'weak-check',
            orderId: 'ORD-1042',
            userMessage: 'Refund ORD-1042.',
            honorIdempotency: false,
            faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
          }),
        // Weak assertion: only checks that finalText mentions "issued"
        evaluateV2: (run) =>
          run.trace.outcome.finalText.includes('issued') ? [] : ['missing confirmation text'],
      },
    ]);

    expect(weakReport.killScore).toBe(0);
    expect(weakReport.survivedMutants).toEqual(['blind_retry_without_readback']);
  });
});
