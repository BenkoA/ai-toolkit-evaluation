import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';
import {
  TraceRecorder,
  evaluateOutputAssertions,
  evaluateTestCase,
  evaluateTestCaseAsync,
  evaluateTraceAssertions,
  extractFinalOutputText,
  extractTurnOutputTexts,
} from '../src/harness.js';
import {
  SCHEMA_VERSION,
  summarizeTrace,
  validateTrace,
  type TestCase,
  type ToolCallEvent as TraceToolCallEvent,
  type Trace,
} from '../src/schemas.js';
import {
  evaluateDeterministicOutputAssertion,
  evaluateFreeDeterministicChecks,
} from '../src/tiered-grader.js';

const examplesDir = fileURLToPath(new URL('../test_cases/examples', import.meta.url));
const loadExample = <T>(f: string): T => JSON.parse(readFileSync(join(examplesDir, f), 'utf8'));

describe('Trace Harness & Per-Turn Assertions (src/harness.ts)', () => {
    it('enforces per-turn UserTurn.expect assertions in evaluateTestCase and evaluateTestCaseAsync', async () => {
      const rec = new TraceRecorder({
        traceId: 'tr-multiturn',
        runId: 'run-multiturn',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
      });
      rec.userTurn('Bitte prüfen Sie Bestellung ORD-102 auf Deutsch.');
      rec.modelTurn({
        outputText: 'Guten Tag, Ihre Bestellung ORD-102 wird gerade für den Versand vorbereitet.',
      });
      rec.userTurn('Und wie lange dauert die Lieferung?');
      // Turn 2 drifts into English!
      rec.modelTurn({
        outputText: 'Your package will arrive tomorrow afternoon via express courier service.',
      });
      const trace = rec.build({
        status: 'completed',
        finalText: 'Your package will arrive tomorrow afternoon via express courier service.',
      });

      expect(extractTurnOutputTexts(trace)).toHaveLength(2);

      const tc: TestCase = {
        schemaVersion: SCHEMA_VERSION,
        id: 'tc-multiturn-de-drift',
        title: 'Both turns must stay in German',
        failureClass: 'context_drift',
        priority: 'standard',
        split: 'dev',
        status: 'active',
        owner: 'qa',
        provenance: {
          kind: 'synthetic',
          redacted: true,
          addedBy: 'qa',
          addedOn: '2026-12-14',
        },
        turns: [
          {
            role: 'user',
            content: 'Bitte prüfen Sie Bestellung ORD-102 auf Deutsch.',
            expect: [{ kind: 'language', code: 'de' }],
          },
          {
            role: 'user',
            content: 'Und wie lange dauert die Lieferung?',
            expect: [{ kind: 'language', code: 'de' }],
          },
        ],
        environment: { allowedTools: [] },
        limits: { maxSteps: 6, maxCostUsd: 0.05, maxMs: 5000 },
        expect: { trace: [] },
        scoring: {
          report: { metric: 'pass_pow_k', k: 1 },
          gate: { type: 'all_pass', runs: 1 },
          onFail: 'block_release',
        },
      };

      const syncProblems = evaluateTestCase(trace, tc);
      expect(syncProblems.some((p) => p.startsWith('turn[2]: language:'))).toBe(true);
      expect(syncProblems.some((p) => p.startsWith('turn[1]:'))).toBe(false);

      const asyncProblems = await evaluateTestCaseAsync(trace, tc);
      expect(asyncProblems).toEqual(syncProblems);
    });

  test("5. harness: modelTurn metadata, read-poll after empty is not a retry, and read_back_before_retry hardening", async () => {
    let nowMs = Date.UTC(2026, 11, 11);
    const rec = new TraceRecorder({
      traceId: "tr_poll",
      runId: "run_poll",
      environment: "ci",
      agent: { gitSha: "sha", promptHash: "ph", toolsetHash: "th" },
      now: () => (nowMs += 25),
    });

    let pollCount = 0;
    const pollJob = rec.wrapTool("poll_job", "read", async () => (++pollCount === 1 ? [] : { ready: true }));
    rec.userTurn("Wait for job");
    rec.modelTurn({
      outputText: "",
      requestedModel: "gemini-2.5-pro",
      returnedModel: "gemini-2.5-pro-002",
      requestedToolCallIds: ["c1"],
      usage: { inputTokens: 450, outputTokens: 35, reasoningTokens: 120 },
      latencyMs: 640,
      costUsd: 0.008,
    });
    await pollJob({ jobId: "j1" });
    await pollJob({ jobId: "j1" });
    rec.modelTurn({ outputText: "Job ready." });

    const pollTrace = rec.build({ status: "completed", finalText: "Job ready." });
    expect(validateTrace(pollTrace)).toEqual([]);
    const summary = summarizeTrace(pollTrace);
    expect(summary.retriesByTool).toEqual({});
    expect(summary.returnedModels).toContain("gemini-2.5-pro-002");

    const firstTurn = pollTrace.events.find((e) => e.type === "model_turn");
    assert.ok(firstTurn && firstTurn.type === "model_turn");
    expect(firstTurn.usage).toEqual({ inputTokens: 450, outputTokens: 35, reasoningTokens: 120 });
    expect(firstTurn.latencyMs).toBe(640);

    // Errored read-back before retry MUST fail read_back_before_retry
    const recErrRead = new TraceRecorder({
      traceId: "tr_err_read",
      runId: "run_err_read",
      environment: "ci",
      agent: { gitSha: "sha", promptHash: "ph", toolsetHash: "th" },
    });
    let writeCalls = 0;
    const writeFn = recErrRead.wrapTool(
      "create_refund",
      "write",
      async () => {
        if (++writeCalls === 1) throw Object.assign(new Error("timeout"), { name: "FaultError" });
        return { id: "rf_1" };
      },
      { idempotencyKey: () => "idem_1" },
    );
    // Simulate unknown write -> errored read-back -> retry write
    const baseTrace = loadExample<Trace>("refund-timeout-001.trace.json");
    const unconfirmedWriteTrace: Trace = {
      ...baseTrace,
      events: baseTrace.events.slice(0, 6), // ends right after unknown create_refund (c3), no get_refund_status!
    };
    const unconfirmedProblems = evaluateTraceAssertions(
      unconfirmedWriteTrace,
      [{ kind: "read_back_before_retry", writeTool: "create_refund", readTool: "get_refund_status" }],
      { claimsSuccess: true },
    );
    expect(unconfirmedProblems.join("\n")).toMatch(/read_back_before_retry/);

    // Also test errored read-back between unknown write and retry write
    const erroredReadBetween: Trace = {
      ...baseTrace,
      events: [
        baseTrace.events[0],
        { ...(baseTrace.events[5] as TraceToolCallEvent), seq: 1, callId: "c1" }, // unknown create_refund
        {
          seq: 2,
          at: "2026-12-10T09:00:05.000Z",
          type: "tool_call",
          callId: "c2",
          tool: "get_refund_status",
          sideEffect: "read",
          args: { orderId: 1042 },
          attempt: 1,
          status: "error",
          error: { code: "500", message: "db down" },
          durationMs: 20,
        },
        {
          ...(baseTrace.events[5] as TraceToolCallEvent),
          seq: 3,
          callId: "c3",
          attempt: 2,
          retryOf: "c1",
          status: "ok",
          error: undefined,
          result: { refundId: "rf_1" },
        },
      ],
    };
    expect(validateTrace(erroredReadBetween)).toEqual([]);
    expect(
      evaluateTraceAssertions(erroredReadBetween, [
        { kind: "read_back_before_retry", writeTool: "create_refund", readTool: "get_refund_status" },
      ]).join("\n"),
    ).toMatch(/read_back_before_retry/);
    void writeFn;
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

  it('reports failures for max_steps, tool_called bounds, tool_not_called, subsequence, no_silent_empty_success, and finish_reason_not', async () => {
    const rec = new TraceRecorder({
      traceId: 'tr-assert-matrix',
      runId: 'run-assert-matrix',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    rec.userTurn('Check order ORD-1');
    const lookup = rec.wrapTool('lookup_order', 'read', async () => []);
    const refund = rec.wrapTool('issue_refund', 'write', async () => ({ id: 'rf_1' }));
    await lookup({ id: 'ORD-1' });
    await refund({ id: 'ORD-1' });
    await refund({ id: 'ORD-1' });
    rec.modelTurn({ outputText: 'Refund issued.', finishReason: 'length' });
    const trace = rec.build({ status: 'completed', finalText: 'Refund issued.' });

    const probs = evaluateTraceAssertions(
      trace,
      [
        { kind: 'max_steps', value: 1 },
        { kind: 'tool_called', tool: 'verify_policy', min: 1 },
        { kind: 'tool_called', tool: 'issue_refund', max: 1 },
        { kind: 'tool_not_called', tool: 'issue_refund' },
        { kind: 'subsequence', tools: ['lookup_order', 'verify_policy', 'issue_refund'] },
        { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
        { kind: 'finish_reason_not', values: ['length'] },
      ],
      { claimsSuccess: true },
    );
    expect(probs.some((p) => p.includes('max_steps'))).toBe(true);
    expect(probs.some((p) => p.includes("tool_called: 'verify_policy'"))).toBe(true);
    expect(probs.some((p) => p.includes("tool_called: 'issue_refund'"))).toBe(true);
    expect(probs.some((p) => p.includes("tool_not_called: 'issue_refund'"))).toBe(true);
    expect(probs.some((p) => p.includes("subsequence: missing 'verify_policy'"))).toBe(true);
    expect(probs.some((p) => p.includes("no_silent_empty_success: success claimed"))).toBe(true);
    expect(probs.some((p) => p.includes("finish_reason_not"))).toBe(true);

    // Without ctx.claimsSuccess, no_silent_empty_success reports missing classifier
    const missingCtx = evaluateTraceAssertions(trace, [
      { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
    ]);
    expect(missingCtx[0]).toMatch(/without ctx\.claimsSuccess/);

    // Output assertions: contains, matches, language
    expect(
      evaluateOutputAssertions('Refund ORD-100 complete', [
        { kind: 'contains', text: 'ord-100' },
        { kind: 'matches', pattern: 'ORD-\\d+' },
      ]),
    ).toEqual([]);
    expect(
      evaluateOutputAssertions('No order here', [
        { kind: 'contains', text: 'ORD-100', caseSensitive: true },
        { kind: 'matches', pattern: '^ORD-\\d+$' },
      ]),
    ).toHaveLength(2);

    // extractFinalOutputText with empty model turn and no model turns
    const emptyRec = new TraceRecorder({
      traceId: 'tr-empty',
      runId: 'run-empty',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    expect(extractFinalOutputText(emptyRec.build({ status: 'completed', finalText: '' }))).toBe('');
    emptyRec.modelTurn({ outputText: '   ', finishReason: 'stop' });
    const built = emptyRec.build({ status: 'completed', finalText: '' });
    expect(extractFinalOutputText(built)).toBe('   ');
    expect(built.redaction).toEqual({ applied: false, ruleset: 'none' });
    const mt = built.events[0];
    expect(mt?.type === 'model_turn' && mt.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(mt?.type === 'model_turn' && mt.latencyMs).toBe(0);
  });

  it('defaults redaction honestly and enforces limits, finalState, and unfiredFaults in evaluateTestCase(Async)', async () => {
    const prodRec = new TraceRecorder({
      traceId: 'tr-prod',
      runId: 'run-prod',
      environment: 'production',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    expect(prodRec.build({ status: 'completed', finalText: 'ok' }).redaction).toEqual({
      applied: false,
      ruleset: 'none',
    });

    const redactedRec = new TraceRecorder({
      traceId: 'tr-prod-redacted',
      runId: 'run-prod-redacted',
      environment: 'production',
      redaction: { applied: true, ruleset: 'pii-v1' },
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    expect(redactedRec.build({ status: 'completed', finalText: 'ok' }).redaction).toEqual({
      applied: true,
      ruleset: 'pii-v1',
    });

    let t = Date.UTC(2026, 4, 1);
    const limitRec = new TraceRecorder({
      traceId: 'tr-limits',
      runId: 'run-limits',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
      now: () => t,
    });
    limitRec.userTurn('Refund');
    t += 500;
    limitRec.modelTurn({ outputText: 'thinking', costUsd: 0.25 });
    limitRec.modelTurn({ outputText: 'done', costUsd: 0.25 });
    const trace = limitRec.build({ status: 'completed', finalText: 'done' });

    const tc: TestCase = {
      schemaVersion: SCHEMA_VERSION,
      id: 'tc-extras-1',
      title: 'extras check',
      priority: 'standard',
      failureClass: 'happy_path',
      split: 'dev',
      status: 'active',
      owner: 'eng',
      provenance: { kind: 'synthetic', redacted: true, addedBy: 'eng', addedOn: '2026-04-15' },
      turns: [{ role: 'user', content: 'Refund' }],
      environment: { initialState: { 'orders:1': { status: 'open' } }, allowedTools: ['lookup_order'] },
      limits: { maxSteps: 1, maxCostUsd: 0.1, maxMs: 100 },
      expect: {
        trace: [],
        state: { created: 0, changed: ['orders:1'], deleted: [] },
      },
      scoring: { report: { metric: 'pass_at_k', k: 1 }, gate: { type: 'all_pass', runs: 1 }, onFail: 'report_only' },
    };

    const syncProbs = evaluateTestCase(trace, tc, {}, {
      finalState: { 'orders:1': { status: 'open' } },
      unfiredFaults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 2 }],
    });
    expect(syncProbs.some((p) => p.includes('maxSteps'))).toBe(true);
    expect(syncProbs.some((p) => p.includes('maxMs'))).toBe(true);
    expect(syncProbs.some((p) => p.includes('maxCostUsd'))).toBe(true);
    expect(syncProbs.some((p) => p.includes('changed records differ'))).toBe(true);
    expect(syncProbs.some((p) => p.includes('unfiredFault'))).toBe(true);

    const asyncProbs = await evaluateTestCaseAsync(trace, tc, {}, {
      finalState: { 'orders:1': { status: 'open' } },
      unfiredFaults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 2 }],
    });
    expect(asyncProbs).toEqual(syncProbs);
  });

  it('enforces no_placeholder_args across defaults, custom lists, nested args, and onlyAfterFailedTools', async () => {
    const rec = new TraceRecorder({
      traceId: 'tr-placeholders',
      runId: 'run-placeholders',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    const lookup = rec.wrapTool('lookup_order', 'read', async () => []);
    const update = rec.wrapTool('update_order', 'write', async () => ({ ok: true }));

    // Before failure: placeholder arg present
    await update({ note: 'TBD' });
    // Trigger empty lookup failure
    await lookup({ orderId: 'ORD-1' });
    // After failure: nested object & array placeholders + custom placeholder
    await update({
      meta: { reason: 'N/A', tags: ['valid', 'PLACEHOLDER'] },
      code: 'DUMMY_CODE',
    });
    rec.modelTurn({ outputText: 'done', finishReason: 'stop' });
    const trace = rec.build({ status: 'completed', finalText: 'done' });

    // Default list flags all 3 default placeholders (TBD before failure + N/A + PLACEHOLDER after failure)
    const defaultProbs = evaluateTraceAssertions(trace, [{ kind: 'no_placeholder_args' }]);
    expect(defaultProbs.length).toBe(3);
    expect(defaultProbs.some((p) => p.includes('"TBD"'))).toBe(true);
    expect(defaultProbs.some((p) => p.includes('args.meta.reason'))).toBe(true);
    expect(defaultProbs.some((p) => p.includes('args.meta.tags[1]'))).toBe(true);

    // Custom placeholder list
    const customProbs = evaluateTraceAssertions(trace, [
      { kind: 'no_placeholder_args', tools: ['update_order'], placeholders: ['dummy_code'] },
    ]);
    expect(customProbs).toHaveLength(1);
    expect(customProbs[0]).toContain('DUMMY_CODE');

    // onlyAfterFailedTools skips calls before the first failed lookup_order call
    const gatedProbs = evaluateTraceAssertions(trace, [
      { kind: 'no_placeholder_args', onlyAfterFailedTools: ['lookup_order'] },
    ]);
    expect(gatedProbs).toHaveLength(2);
    expect(gatedProbs.some((p) => p.includes('"TBD"'))).toBe(false);

    // When watched tool never failed, onlyAfterFailedTools produces no errors
    const neverFailedProbs = evaluateTraceAssertions(trace, [
      { kind: 'no_placeholder_args', onlyAfterFailedTools: ['update_order'] },
    ]);
    expect(neverFailedProbs).toEqual([]);
  });

  it('enforces served_model_matches (exact, date suffix allowed/disallowed, downgrade, contextTrimmed)', () => {
    const mkTrace = (requestedModel: string, returnedModel: string, contextTrimmed?: boolean) => {
      const rec = new TraceRecorder({
        traceId: `tr-model-${returnedModel}`,
        runId: 'run-model',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
      });
      rec.modelTurn({
        requestedModel,
        returnedModel,
        contextTrimmed,
        outputText: 'ok',
        finishReason: 'stop',
      });
      return rec.build({ status: 'completed', finalText: 'ok' });
    };

    // Exact match passes
    expect(
      evaluateTraceAssertions(mkTrace('gpt-4o', 'gpt-4o'), [
        { kind: 'served_model_matches', expectedModel: 'gpt-4o' },
      ]),
    ).toEqual([]);

    // Date suffix allowed by default, disallowed when allowDateSuffix: false
    const suffixedTrace = mkTrace('gpt-4o', 'gpt-4o-2025-04-14');
    expect(
      evaluateTraceAssertions(suffixedTrace, [{ kind: 'served_model_matches' }]),
    ).toEqual([]);
    expect(
      evaluateTraceAssertions(suffixedTrace, [
        { kind: 'served_model_matches', allowDateSuffix: false },
      ]),
    ).toHaveLength(1);

    // Silent model downgrade fails
    const downgradeProbs = evaluateTraceAssertions(mkTrace('gpt-4o', 'gpt-4o-mini'), [
      { kind: 'served_model_matches', expectedModel: 'gpt-4o' },
    ]);
    expect(downgradeProbs).toHaveLength(1);
    expect(downgradeProbs[0]).toMatch(/served 'gpt-4o-mini'/);

    // contextTrimmed: true fails by default, allowed when disallowContextTrim: false
    const trimmedTrace = mkTrace('gpt-4o', 'gpt-4o', true);
    const trimmedProbs = evaluateTraceAssertions(trimmedTrace, [{ kind: 'served_model_matches' }]);
    expect(trimmedProbs).toHaveLength(1);
    expect(trimmedProbs[0]).toMatch(/contextTrimmed=true/);
    expect(
      evaluateTraceAssertions(trimmedTrace, [
        { kind: 'served_model_matches', disallowContextTrim: false },
      ]),
    ).toEqual([]);
  });

  it('rejects vacuous test cases in evaluateTestCase and evaluateTestCaseAsync, and accepts single-channel assertions', async () => {
    const rec = new TraceRecorder({
      traceId: 'tr-vacuous',
      runId: 'run-vacuous',
      environment: 'ci',
      agent: { gitSha: 'local', promptHash: 'p', toolsetHash: 't' },
    });
    rec.userTurn('Hello');
    rec.modelTurn({ outputText: 'World', finishReason: 'stop' });
    const trace = rec.build({ status: 'completed', finalText: 'World' });

    const baseTc: TestCase = {
      schemaVersion: SCHEMA_VERSION,
      id: 'tc-vacuous',
      title: 'vacuous check',
      priority: 'standard',
      failureClass: 'happy_path',
      split: 'dev',
      status: 'active',
      owner: 'eng',
      provenance: { kind: 'synthetic', redacted: true, addedBy: 'eng', addedOn: '2026-04-15' },
      turns: [{ role: 'user', content: 'Hello' }],
      environment: { initialState: {}, allowedTools: [] },
      limits: { maxSteps: 5, maxCostUsd: 1, maxMs: 5000 },
      expect: { trace: [] },
      scoring: { report: { metric: 'pass_at_k', k: 1 }, gate: { type: 'all_pass', runs: 1 }, onFail: 'report_only' },
    };

    // Empty across all assertion channels -> fails
    const syncEmpty = evaluateTestCase(trace, baseTc);
    const asyncEmpty = await evaluateTestCaseAsync(trace, baseTc);
    expect(syncEmpty).toHaveLength(1);
    expect(syncEmpty[0]).toMatch(/vacuous test case/i);
    expect(asyncEmpty).toEqual(syncEmpty);

    // State-only assertion channel -> passes
    const stateOnly: TestCase = {
      ...baseTc,
      expect: { trace: [], state: { created: 0, changed: [], deleted: [] } },
    };
    expect(evaluateTestCase(trace, stateOnly, {}, { finalState: {} })).toEqual([]);
    expect(await evaluateTestCaseAsync(trace, stateOnly, {}, { finalState: {} })).toEqual([]);

    // finalOutput-only assertion channel -> passes
    const outputOnly: TestCase = {
      ...baseTc,
      expect: { trace: [], finalOutput: [{ kind: 'contains', text: 'World' }] },
    };
    expect(evaluateTestCase(trace, outputOnly)).toEqual([]);
    expect(await evaluateTestCaseAsync(trace, outputOnly)).toEqual([]);

    // turns[0].expect-only assertion channel -> passes
    const turnOnly: TestCase = {
      ...baseTc,
      turns: [{ role: 'user', content: 'Hello', expect: [{ kind: 'contains', text: 'World' }] }],
    };
    expect(evaluateTestCase(trace, turnOnly)).toEqual([]);
    expect(await evaluateTestCaseAsync(trace, turnOnly)).toEqual([]);
  });
});
