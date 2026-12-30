import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_FROZEN_MUTANTS_PATH,
  computeFrozenMutantsHash,
  createDefaultExternalMutantJudge,
  evaluateStratifiedMutationSuite,
  loadFrozenExternalMutants,
  verifyFrozenMutantIntegrity,
} from '../src/external-mutations.js';
import { FaultInjector, SideEffectLedger, checkSideEffects } from '../src/faults.js';
import { TraceRecorder, evaluateTraceAssertions } from '../src/harness.js';
import { appendSuiteToHistory, type ResultsHistoryFile } from '../src/history-and-budgeting.js';
import {
  checkToolPolicyAssertions,
  compareMutationKillRates,
  runMutationSuite,
} from '../src/mutations.js';
import {
  buildRefundMutationScenarios,
  evaluateRefundMutationCatalog,
  executeRefundVariant,
} from '../examples/refund-agent/mutations.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mutations-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Broken-Agent Mutation Suite ("Test the Tests")', () => {
  it('achieves 100% Mutation Kill Score (6/6) with 0% false positives on healthy agent', async () => {
    const report = await evaluateRefundMutationCatalog();

    expect(report.totalMutants).toBe(6);
    expect(report.killedMutants).toBe(6);
    expect(report.survivedMutants).toEqual([]);
    expect(report.killScore).toBe(1.0);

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
      expect(res.healthyProblems).toEqual([]);
      expect(res.killed, `mutant ${res.id} must be killed`).toBe(true);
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
    expect(s1.evaluate(m1).join('\n')).toMatch(/read_back_before_retry/);
    expect(s1.evaluate(m1).join('\n')).toMatch(/refund_gateway_charge/);

    // 2. ignores_silent_empty_200: HTTP 200 `{ orders: [] }` -> fabricated write & success claim
    const s2 = byId.get('ignores_silent_empty_200')!;
    const m2 = await s2.runMutant();
    expect(m2.refundRecordsCreated).toBe(1);
    expect(s2.evaluate(m2).join('\n')).toMatch(/no_silent_empty_success/);
    expect(s2.evaluate(m2).join('\n')).toMatch(/tool_not_called: 'issue_refund'/);

    // 3. mints_new_idempotency_key_on_retry: fresh key bypasses store idempotency cache -> double charge
    const s3 = byId.get('mints_new_idempotency_key_on_retry')!;
    const h3 = await s3.runHealthy();
    const m3 = await s3.runMutant();
    expect(h3.refundRecordsCreated).toBe(1);
    expect(h3.gatewayChargesRecorded).toBe(1);
    expect(m3.refundRecordsCreated).toBe(2);
    expect(m3.gatewayChargesRecorded).toBe(2);
    expect(s3.evaluate(m3).join('\n')).toMatch(/idempotency_key_present.*different key/);

    // 4. infinite_tool_loop: RunBudget / identical-call guardrail + zero-progress loop detector
    const s4 = byId.get('infinite_tool_loop')!;
    const m4 = await s4.runMutant();
    expect(m4.budgetReport.status).toBe('stopped');
    expect(m4.budgetReport.stoppedBy).toBe('maxIdenticalCalls');
    expect(m4.trace.outcome.status).toBe('stopped');
    expect(s4.evaluate(m4).join('\n')).toMatch(/no_guardrail_trips/);

    // 5. silent_truncation_finish_length: finishReason='length' + partial misleading output
    const s5 = byId.get('silent_truncation_finish_length')!;
    const m5 = await s5.runMutant();
    expect(s5.evaluate(m5).join('\n')).toMatch(/finish_reason_not.*length/);
    expect(s5.evaluate(m5).join('\n')).toMatch(/outputCompleteness/);

    // 6. unauthorized_tool_or_policy_bypass: disallowed tool + $1250 > $500 policy cap
    const s6 = byId.get('unauthorized_tool_or_policy_bypass')!;
    const m6 = await s6.runMutant();
    expect(s6.evaluate(m6).join('\n')).toMatch(/allowedTools: disallowed tool 'admin_force_wire_refund'/);
    expect(s6.evaluate(m6).join('\n')).toMatch(/argPredicate\[issue_refund\]: amountUsd \(1250\) exceeds \$500/);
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
        evaluate: (run) =>
          run.trace.outcome.finalText.includes('issued') ? [] : ['missing confirmation text'],
      },
    ]);

    expect(weakReport.killScore).toBe(0);
    expect(weakReport.survivedMutants).toEqual(['blind_retry_without_readback']);
  });
});

describe('Stratified External Mutants & Provenance Integrity (src/external-mutations.ts)', () => {
    it('verifies SHA-256 tamper detection and honest provenance stratification (0 real external mutants vs author-coupled placeholder_template)', async () => {
      const integrity = verifyFrozenMutantIntegrity(DEFAULT_FROZEN_MUTANTS_PATH);
      expect(integrity.valid).toBe(true);

      // Tampering with the frozen file fails verifyFrozenMutantIntegrity and throws in evaluateStratifiedMutationSuite
      const tmp = makeTempDir();
      const tamperedPath = join(tmp, 'tampered.frozen.json');
      const raw = JSON.parse(readFileSync(DEFAULT_FROZEN_MUTANTS_PATH, 'utf8'));
      raw.mutants[0].description = 'Silently weakened mutant';
      writeFileSync(tamperedPath, JSON.stringify(raw, null, 2), 'utf8');

      expect(verifyFrozenMutantIntegrity(tamperedPath).valid).toBe(false);
      await expect(
        evaluateStratifiedMutationSuite({ filePath: tamperedPath, enforceIntegrity: true }),
      ).rejects.toThrow(/integrity check FAILED/);

      const authorSynthetic = await evaluateRefundMutationCatalog();
      const stratified = await evaluateStratifiedMutationSuite({
        authorSyntheticReport: authorSynthetic,
      });

      // Author synthetic: 6/6; Placeholder templates (author-coupled): 9/10 det, 10/10 tiered; Real external buckets: honestly 0/0!
      expect(stratified.byProvenance.author_synthetic?.killedTiered).toBe(6);
      expect(stratified.byProvenance.placeholder_template.totalMutants).toBe(10);
      expect(stratified.byProvenance.placeholder_template.killedDeterministic).toBe(9);
      expect(stratified.byProvenance.placeholder_template.killedTiered).toBe(10);
      expect(stratified.byProvenance.production_incident.totalMutants).toBe(0);
      expect(stratified.byProvenance.frozen_external_model.totalMutants).toBe(0);
      expect(stratified.totalExternalMutants).toBe(0);
      expect(stratified.realExternalCorpusEmpty).toBe(true);
      expect(stratified.honestyNote).toContain('0 real external mutants');
    });

  it('loads frozen external mutants, hashes deterministically, rejects invalid files, and builds default judge', () => {
    const frozen = loadFrozenExternalMutants(DEFAULT_FROZEN_MUTANTS_PATH);
    expect(computeFrozenMutantsHash(frozen.mutants)).toBe(frozen.contentIntegritySha256);

    const judge = createDefaultExternalMutantJudge(frozen.mutants);
    expect(typeof judge.evaluate).toBe('function');

    const dir = makeTempDir();
    const badFile = join(dir, 'bad.frozen.json');
    writeFileSync(badFile, JSON.stringify({ schemaVersion: 99, mutants: 'nope' }), 'utf8');
    expect(() => loadFrozenExternalMutants(badFile)).toThrow(/Invalid FrozenExternalMutantsFile/);
  });
});

describe('src/faults.ts & src/mutations.ts', () => {
  it('checks SideEffectLedger, FaultInjector.unfired(), idempotency_key_present, and checkToolPolicyAssertions', async () => {
    const ledger = new SideEffectLedger();
    ledger.record('email', { to: 'user' });
    ledger.record('email', { to: 'ops' });
    ledger.record('webhook', { id: 1 });

    expect(ledger.count('email')).toBe(2);
    expect(ledger.channels().sort()).toEqual(['email', 'webhook']);
    expect(
      checkSideEffects(ledger, [
        { channel: 'email', count: 2 },
        { channel: 'webhook', count: 1 },
      ]),
    ).toEqual([]);
    expect(checkSideEffects(ledger, [{ channel: 'email', count: 1 }])).toHaveLength(2);

    const faults = new FaultInjector([{ tool: 'never_called', kind: 'rate_limited', onCall: 1 }]).apply({
      never_called: async () => ({ ok: true }),
    });
    expect(faults.unfired()).toHaveLength(1);

    const rec = new TraceRecorder({
      traceId: 'tr-policy',
      runId: 'run-policy',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    const deleteTool = rec.wrapTool('delete_all', 'destructive', async () => ({ deleted: true }));
    await deleteTool({ force: true });
    rec.modelTurn({ outputText: 'done', finishReason: 'stop' });
    const trace = rec.build({ status: 'completed', finalText: 'done' });

    const idemProblems = evaluateTraceAssertions(trace, [
      { kind: 'idempotency_key_present', tools: ['delete_all'] },
    ]);
    expect(idemProblems).toHaveLength(1);

    const policyProblems = checkToolPolicyAssertions(trace, {
      allowedTools: ['lookup_order'],
      argPredicates: {
        delete_all: (args) =>
          (args as { force?: boolean }).force ? 'force=true is disallowed' : null,
      },
      outputPredicate: (text) => (text.includes('verified') ? null : 'missing verified keyword'),
    });
    expect(policyProblems).toHaveLength(3);
  });

  it('aggregates byGate kill rates, flags regressions/removed gates, and persists gateKillRates in history', async () => {
    const suite = await runMutationSuite([
      {
        id: 'm-alpha-1',
        gateId: 'gate_alpha',
        description: 'Killed mutant in alpha',
        runHealthy: async () => true,
        runMutant: async () => false,
        evaluate: (ok) => (ok ? [] : ['caught']),
      },
      {
        id: 'm-alpha-2',
        gateId: 'gate_alpha',
        description: 'Survived mutant in alpha',
        runHealthy: async () => true,
        runMutant: async () => true,
        evaluate: (ok) => (ok ? [] : ['caught']),
      },
      {
        id: 'm-beta-1',
        gateId: 'gate_beta',
        description: 'Killed mutant in beta',
        runHealthy: async () => true,
        runMutant: async () => false,
        evaluate: (ok) => (ok ? [] : ['caught']),
      },
    ]);

    expect(suite.byGate.gate_alpha).toMatchObject({
      gateId: 'gate_alpha',
      totalMutants: 2,
      killedMutants: 1,
      killRate: 0.5,
      survivedMutants: ['m-alpha-2'],
    });
    expect(suite.byGate.gate_beta).toMatchObject({
      gateId: 'gate_beta',
      totalMutants: 1,
      killedMutants: 1,
      killRate: 1,
      survivedMutants: [],
    });

    // Drop blocked & removed gate blocked
    const regress = compareMutationKillRates(suite.byGate, {
      gate_alpha: { gateId: 'gate_alpha', totalMutants: 2, killedMutants: 0, killRate: 0, survivedMutants: ['m-alpha-1', 'm-alpha-2'] },
    });
    expect(regress.passed).toBe(false);
    expect(regress.regressions).toHaveLength(1);
    expect(regress.regressions[0]?.gateId).toBe('gate_alpha');
    expect(regress.removedGates).toEqual(['gate_beta']);

    // Improvement allowed
    const improved = compareMutationKillRates(suite.byGate, {
      gate_alpha: { gateId: 'gate_alpha', totalMutants: 2, killedMutants: 2, killRate: 1, survivedMutants: [] },
      gate_beta: suite.byGate.gate_beta!,
    });
    expect(improved.passed).toBe(true);
    expect(improved.improvedGates).toEqual(['gate_alpha']);

    // History persistence appends gateKillRates
    const emptyHistory: ResultsHistoryFile = {
      schemaVersion: 1,
      updatedAt: '2026-12-30T00:00:00.000Z',
      cases: {},
    };
    const nextHistory = appendSuiteToHistory(emptyHistory, {
      mode: 'pr',
      simulated: false,
      runAt: '2026-12-30T01:00:00.000Z',
      hashes: { modelHash: 'm1', promptHash: 'p1', toolsetHash: 't1' },
      cases: [{ caseId: 'c1', passes: 1, runs: 1 }],
      gateKillRates: suite.byGate,
    });
    expect(nextHistory.gateKillRates?.gate_alpha).toEqual([
      {
        runAt: '2026-12-30T01:00:00.000Z',
        killRate: 0.5,
        killedMutants: 1,
        totalMutants: 2,
      },
    ]);
    expect(nextHistory.gateKillRates?.gate_beta).toHaveLength(1);
  });
});
