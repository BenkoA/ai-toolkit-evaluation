import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentRecordingMissError,
  AgentRecordingStore,
  buildSystemPromptFromSections,
  classifyReferenceAgentClaimsSuccess,
  computeAgentCaseHash,
  computeAgentComponentHashes,
  createReferenceAgentSpec,
  createReferenceSandboxWorld,
  runReferenceGoldenCase,
  seedSimulatedReferenceRecordings,
  type AgentCaseRecording,
} from '../src/agent-under-test.js';
import { loadCassette, saveCassette } from '../src/cassette.js';
import {
  DEFAULT_FROZEN_MUTANTS_PATH,
  computeFrozenMutantsHash,
  createDefaultExternalMutantJudge,
  loadFrozenExternalMutants,
} from '../src/external-mutations.js';
import { FaultInjector, SideEffectLedger, checkSideEffects } from '../src/faults.js';
import {
  TraceRecorder,
  evaluateOutputAssertions,
  evaluateTraceAssertions,
  extractFinalOutputText,
} from '../src/harness.js';
import {
  analyzeCaseFlakiness,
  appendSuiteToHistory,
  createEmptyResultsHistory,
  loadResultsHistory,
  saveResultsHistory,
} from '../src/history-and-budgeting.js';
import { normalizeLanguageTag, stripNonLinguisticNoise } from '../src/language-detect.js';
import { checkToolPolicyAssertions } from '../src/mutations.js';
import { loadCuratedCases } from '../src/curation-parser.js';
import { mean, sd } from '../src/stats.js';
import {
  evaluateDeterministicOutputAssertion,
  evaluateFreeDeterministicChecks,
} from '../src/tiered-grader.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-kit-core-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('src/agent-under-test.ts', () => {
  it('computes deterministic component & case hashes sensitive to prompt, model, toolset, and input', () => {
    const baseSpec = createReferenceAgentSpec();
    const h1 = computeAgentComponentHashes(baseSpec);
    const h2 = computeAgentComponentHashes(createReferenceAgentSpec());
    expect(h1).toEqual(h2);

    const diffModel = computeAgentComponentHashes(
      createReferenceAgentSpec({ model: 'gpt-4.1-mini' }),
    );
    expect(diffModel.modelHash).not.toBe(h1.modelHash);
    expect(diffModel.combinedAgentHash).not.toBe(h1.combinedAgentHash);

    const diffPrompt = computeAgentComponentHashes(
      createReferenceAgentSpec({ promptSections: { role: 'Different role prompt.' } }),
    );
    expect(diffPrompt.promptHash).not.toBe(h1.promptHash);

    const c1 = computeAgentCaseHash(baseSpec, { caseId: 'TC-1', turns: ['Hello'] });
    const c2 = computeAgentCaseHash(baseSpec, { caseId: 'TC-1', turns: ['Hello world'] });
    expect(c1).not.toBe(c2);

    const promptText = buildSystemPromptFromSections({ A: 'Alpha', B: 'Beta' });
    expect(promptText).toContain('Alpha');
    expect(promptText).toContain('Beta');
  });

  it('persists, reloads, validates hashes, and summarizes AgentRecordingStore', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'agent.recordings.json');
    const spec = createReferenceAgentSpec();
    const hashes = computeAgentComponentHashes(spec);
    const caseHash = computeAgentCaseHash(spec, { caseId: 'TC-X', turns: ['Refund?'] });

    const store = new AgentRecordingStore({
      filePath,
      agentId: spec.id,
      model: spec.model,
    });
    expect(store.getFilePath()).toBe(filePath);
    expect(store.hasSimulatedRecordings()).toBe(false);

    const rec: AgentCaseRecording = {
      caseId: 'TC-X',
      caseHash,
      componentHashes: hashes,
      model: spec.model,
      recordedAt: '2026-12-22T00:00:00.000Z',
      source: 'simulated',
      llmTurns: [],
      finalText: 'Cannot process without order ID.',
      totalEstimatedCostUsd: 0,
    };
    store.setRecording(rec);
    expect(store.getRecording('TC-X')?.finalText).toBe('Cannot process without order ID.');
    expect(store.getValidRecording('TC-X', caseHash)).toBeDefined();
    expect(store.getValidRecording('TC-X', 'stale-hash')).toBeUndefined();
    expect(store.listRecordings()).toHaveLength(1);
    expect(store.hasSimulatedRecordings()).toBe(true);

    const summary = store.summary([
      { caseId: 'TC-X', expectedCaseHash: caseHash, componentHashes: hashes },
      { caseId: 'TC-MISSING', expectedCaseHash: 'other', componentHashes: hashes },
    ]);
    expect(summary.simulatedCount).toBe(1);
    expect(summary.staleOrMissingCount).toBe(1);
    expect(summary.invalidations.some((inv) => inv.caseId === 'TC-MISSING')).toBe(true);

    const reloaded = new AgentRecordingStore({ agentId: spec.id, model: spec.model });
    reloaded.loadFromFile(filePath);
    expect(reloaded.size()).toBe(1);
    expect(reloaded.getRecording('TC-X')?.caseHash).toBe(caseHash);

    const miss = new AgentRecordingMissError({
      caseId: 'TC-MISS',
      expectedHash: 'expected-1',
      changedComponents: ['missing'],
    });
    expect(miss.name).toBe('AgentRecordingMissError');
    expect(miss.caseId).toBe('TC-MISS');
    expect(miss.message).toContain('TC-MISS');
  });

  it('classifies claimsSuccess, seeds simulated recording, and runs reference golden case', async () => {
    expect(classifyReferenceAgentClaimsSuccess('Your refund has been issued.')).toBe(true);
    expect(classifyReferenceAgentClaimsSuccess('I could not find that order.')).toBe(false);
    expect(classifyReferenceAgentClaimsSuccess('Please provide your order ID.')).toBe(false);
    expect(classifyReferenceAgentClaimsSuccess('')).toBe(false);

    const [firstCase] = loadCuratedCases('test_cases/golden_cases.csv');
    expect(firstCase).toBeDefined();

    const world = createReferenceSandboxWorld(firstCase!, { runId: 'unit-world' });
    expect(Object.keys(world.tools).length).toBeGreaterThan(0);

    const dir = makeTempDir();
    const recPath = join(dir, 'seeded.recordings.json');
    const store = new AgentRecordingStore({ filePath: recPath });
    const seeded = await seedSimulatedReferenceRecordings([firstCase!], store, {
      includeRefundScenarios: false,
    });
    expect(seeded.seededCount).toBe(1);

    const run = await runReferenceGoldenCase(firstCase!, {
      store,
      mode: 'replay',
      runIndex: 0,
    });
    expect(run.trace.events.length).toBeGreaterThan(0);
    expect(run.output.finalText.length).toBeGreaterThan(0);
  });
});

describe('src/harness.ts & src/tiered-grader.ts', () => {
  it('evaluates no_identical_calls_over, no_guardrail_trips, not_contains, and extractFinalOutputText', async () => {
    const rec = new TraceRecorder({
      traceId: 'tr-harness',
      runId: 'run-harness',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    const ping = rec.wrapTool('ping', 'read', async () => ({ ok: true }));
    await ping({ host: 'a' });
    await ping({ host: 'a' });
    await ping({ host: 'a' });
    rec.guardrail('tripped', 'maxSteps', 'Hit step limit');
    rec.modelTurn({ outputText: 'Fallback SecretToken text', finishReason: 'stop' });

    const trace = rec.build({ status: 'stopped', stoppedBy: 'maxSteps', finalText: '' });
    expect(extractFinalOutputText(trace)).toBe('Fallback SecretToken text');

    const traceProblems = evaluateTraceAssertions(trace, [
      { kind: 'no_identical_calls_over', max: 2 },
      { kind: 'no_guardrail_trips' },
    ]);
    expect(traceProblems.some((p) => p.includes('no_identical_calls_over'))).toBe(true);
    expect(traceProblems.some((p) => p.includes('no_guardrail_trips'))).toBe(true);

    expect(
      evaluateTraceAssertions(trace, [{ kind: 'no_identical_calls_over', max: 3 }]),
    ).toEqual([]);

    expect(
      evaluateOutputAssertions('Hello SecretToken', [
        { kind: 'not_contains', text: 'secrettoken', caseSensitive: true },
      ]),
    ).toEqual([]);
    expect(
      evaluateOutputAssertions('Hello SecretToken', [
        { kind: 'not_contains', text: 'secrettoken' },
      ]),
    ).toHaveLength(1);

    expect(
      evaluateDeterministicOutputAssertion('Clean output', { kind: 'not_contains', text: 'BAD' }),
    ).toBeUndefined();
    expect(
      evaluateDeterministicOutputAssertion('Contains BAD word', { kind: 'not_contains', text: 'bad' }),
    ).toMatch(/not_contains/);

    const freeFail = await evaluateFreeDeterministicChecks({
      trace,
      traceAssertions: [{ kind: 'no_guardrail_trips' }],
    });
    expect(freeFail.passed).toBe(false);

    const freePass = await evaluateFreeDeterministicChecks({
      trace,
      traceAssertions: [{ kind: 'no_identical_calls_over', max: 3 }],
      outputAssertions: [{ kind: 'not_contains', text: 'FORBIDDEN' }],
    });
    expect(freePass.passed).toBe(true);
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
});

describe('history, external-mutations, language-detect, stats, and cassette helpers', () => {
  it('round-trips results history and analyzes flakiness', () => {
    const dir = makeTempDir();
    const missingPath = join(dir, 'nonexistent-history.json');
    expect(loadResultsHistory(missingPath).cases).toEqual({});

    const history = createEmptyResultsHistory('2026-12-22T00:00:00.000Z');
    const hashes = { modelHash: 'm', promptHash: 'p', toolsetHash: 't', judgeHash: 'j' };
    const h1 = appendSuiteToHistory(history, {
      runAt: '2026-12-22T00:00:00.000Z',
      mode: 'pr',
      simulated: true,
      hashes,
      cases: [
        { caseId: 'stable', passes: 3, runs: 3 },
        { caseId: 'flaky', passes: 2, runs: 3 },
      ],
    });
    const h2 = appendSuiteToHistory(h1, {
      runAt: '2026-12-22T01:00:00.000Z',
      mode: 'pr',
      simulated: true,
      hashes,
      cases: [
        { caseId: 'stable', passes: 3, runs: 3 },
        { caseId: 'flaky', passes: 1, runs: 3 },
      ],
    });

    const histPath = join(dir, 'history.json');
    saveResultsHistory(histPath, h2);
    const reloaded = loadResultsHistory(histPath);
    expect(reloaded.cases.flaky?.history).toHaveLength(2);

    expect(analyzeCaseFlakiness(reloaded.cases.stable).stability).toBe('stable_pass');
    expect(analyzeCaseFlakiness(reloaded.cases.flaky).stability).toBe('flaky');
    expect(analyzeCaseFlakiness(undefined).windowEntries).toBe(0);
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

  it('normalizes language tags, strips noise, computes mean/sd, and round-trips v1 cassette', () => {
    expect(normalizeLanguageTag('  DE_de  ')).toBe('de');
    expect(normalizeLanguageTag('en-US')).toBe('en');

    const cleaned = stripNonLinguisticNoise('Visit https://example.com or check `code_1` ORD-123 [TAG] $49.99');
    expect(cleaned).not.toContain('https://example.com');
    expect(cleaned).not.toContain('code_1');
    expect(cleaned).not.toContain('ORD-123');
    expect(cleaned).not.toContain('[TAG]');
    expect(cleaned).not.toContain('49.99');

    expect(mean([2, 4, 6])).toBe(4);
    expect(() => mean([])).toThrow(RangeError);
    expect(sd([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.1380899, 5);
    expect(() => sd([42])).toThrow(RangeError);

    const dir = makeTempDir();
    const cassettePath = join(dir, 'v1.cassette.json');
    saveCassette(
      {
        id: 'unit-cas',
        recordedAt: '2026-12-22T00:00:00.000Z',
        entries: [{ toolName: 'lookup', args: { id: 1 }, status: 'ok', result: { ok: true } }],
      },
      cassettePath,
    );
    const loaded = loadCassette(cassettePath);
    expect(loaded.id).toBe('unit-cas');
    expect(loaded.entries).toHaveLength(1);
  });
});
