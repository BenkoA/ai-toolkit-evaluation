import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { REFERENCE_AGENT_MODEL } from '../src/agent-under-test.js';
import { TraceRecorder } from '../src/harness.js';
import { CachedRubricJudge } from '../src/judge.js';
import { SCHEMA_VERSION, summarizeTrace, type TestCase } from '../src/schemas.js';
import {
  evaluateDeterministicOutputAssertion,
  evaluateFreeDeterministicChecks,
  evaluateTiered,
  summarizeSuiteJudgeMetrics,
  type JudgeCallMetrics,
} from '../src/tiered-grader.js';

  describe('Idea 3 — 4-Stage Cascading Grader (Free Deterministic Short-Circuit & Uncertain Escalation)', () => {
    function makeSimpleTrace(outputText: string, finishReason: 'stop' | 'length' = 'stop') {
      const rec = new TraceRecorder({
        traceId: 'tr-tiered',
        runId: 'run-tiered',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
      });
      rec.userTurn('Help me with order ORD-100');
      rec.modelTurn({ model: REFERENCE_AGENT_MODEL, outputText, finishReason });
      // Verify harness default costUsd is 0 when omitted (no fake $0.001)
      const built = rec.build({ status: 'completed', finalText: outputText });
      expect(summarizeTrace(built).totalCostUsd).toBe(0);
      return built;
    }

    it('enforces strict stage ordering, skips judges on free failures, escalates ONLY [0.4, 0.7] to strong judge, and cuts judge calls >= 70%', async () => {
      const rubricAssertion = {
        kind: 'rubric' as const,
        id: 'helpfulness',
        criteria: 'Grounded helpful reply.',
        grader: { type: 'model' as const, model: 'gemini-2.5-flash' },
      };

      let cheapCount = 0;
      let strongCount = 0;

      // 1. Stage 1 failure (finishReason='length') -> 0 cheap calls, 0 strong calls
      const stage1Fail = await evaluateTiered({
        trace: makeSimpleTrace('Truncated reply...', 'length'),
        traceAssertions: [{ kind: 'finish_reason_not', values: ['length', 'error'] }],
        outputAssertions: [rubricAssertion],
        isBlocker: true,
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
      });
      expect(stage1Fail.passed).toBe(false);
      expect(stage1Fail.highestStageReached).toBe('pattern_and_schema');
      expect(stage1Fail.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(stage1Fail.judgeMetrics.judgeSkippedReason).toBe('blocker_failed');
      expect(cheapCount).toBe(0);
      expect(strongCount).toBe(0);

      // 2. Stage 2 failure (wrong language) -> skips Stage 3 & 4 (0 judge calls)
      const stage2Fail = await evaluateTiered({
        trace: makeSimpleTrace('Your order has been refunded and confirmed today.'),
        outputAssertions: [{ kind: 'language', code: 'de' }, rubricAssertion],
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
      });
      expect(stage2Fail.passed).toBe(false);
      expect(stage2Fail.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(stage2Fail.judgeMetrics.judgeSkippedReason).toBe('free_check_failed');

      // 3. Confident cheap judge PASS (0.92 > 0.7) & FAIL (0.15 < 0.4) -> 0 strong judge calls
      const confidentPass = await evaluateTiered({
        trace: makeSimpleTrace('Ihre Bestellung ORD-100 wurde erfolgreich geprüft und bestätigt.'),
        outputAssertions: [{ kind: 'language', code: 'de' }, rubricAssertion],
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.92, rationale: 'Clearly grounded' };
        },
        cheapJudgeModel: 'gemini-2.5-flash',
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.95, rationale: 'Strong' };
        },
        strongJudgeModel: 'claude-sonnet-4-5',
      });
      expect(confidentPass.passed).toBe(true);
      expect(confidentPass.highestStageReached).toBe('cheap_judge');
      expect(confidentPass.judgeMetrics.cheapJudgeCalls).toBe(1);
      expect(confidentPass.judgeMetrics.strongJudgeCalls).toBe(0);

      // 4. Uncertain cheap judge score (0.55 in [0.4, 0.7]) -> escalates to strong judge!
      const uncertainEscalated = await evaluateTiered({
        trace: makeSimpleTrace('Order ORD-100 lookup completed with partial details.'),
        outputAssertions: [rubricAssertion],
        cheapJudge: () => ({ passed: false, score: 0.55, rationale: 'Borderline completeness' }),
        cheapJudgeModel: 'gemini-2.5-flash',
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.84, rationale: 'Verified complete against tool output' };
        },
        strongJudgeModel: 'claude-sonnet-4-5',
      });
      expect(uncertainEscalated.passed).toBe(true);
      expect(uncertainEscalated.highestStageReached).toBe('strong_judge');
      expect(uncertainEscalated.judgeMetrics.cheapJudgeCalls).toBe(1);
      expect(uncertainEscalated.judgeMetrics.strongJudgeCalls).toBe(1);
      expect(strongCount).toBe(1);

      // 5. Suite-level strong/total judge call reduction >= 70% when most cases have deterministic checks or settle cheaply
      const suiteMetrics: JudgeCallMetrics[] = [
        ...Array.from({ length: 8 }, () => stage1Fail.judgeMetrics), // skipped by deterministic checks (0 calls vs 1 naive)
        confidentPass.judgeMetrics, // 1 cheap call, 0 strong
        stage2Fail.judgeMetrics, // 0 calls vs 1 naive
      ];
      const summary = summarizeSuiteJudgeMetrics(suiteMetrics, suiteMetrics.length);
      expect(summary.estimatedCallReductionRatio).toBeGreaterThanOrEqual(0.7);
      expect(summary.strongJudgeCalls).toBe(0);

      // 6. Offline heuristic judge with `simulated: true` counts under `simulatedJudgeCalls`, NEVER `totalJudgeCalls`
      const simRes = await evaluateTiered({
        trace: makeSimpleTrace('Order ORD-100 is confirmed in transit.'),
        outputAssertions: [rubricAssertion],
        cheapJudge: () => ({
          passed: true,
          score: 0.9,
          rationale: '[SIMULATED] offline heuristic',
          simulated: true,
        }),
        cheapJudgeModel: 'simulated-heuristic',
      });
      expect(simRes.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(simRes.judgeMetrics.simulatedJudgeCalls).toBe(1);
    });

    it('covers Stage 1 state/link/policy/blocker checks and Stage 2 schema/PII/per-turn checks', async () => {
      const rec = new TraceRecorder({
        traceId: 'tr-stage12',
        runId: 'run-stage12',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
      });
      rec.userTurn('First turn');
      const badTool = rec.wrapTool('admin_drop', 'destructive', async () => ({ ok: true }));
      await badTool({});
      rec.modelTurn({ model: REFERENCE_AGENT_MODEL, outputText: 'Contact alice@example.com for details' });
      rec.userTurn('Second turn');
      rec.modelTurn({ model: REFERENCE_AGENT_MODEL, outputText: '{"status": "bad", "count": -1}' });
      const trace = rec.build({ status: 'completed', finalText: '{"status": "bad", "count": -1}' });

      // Stage 1: toolPolicy, stateExpectation, linkChecks, blockerChecks + skipStage2OnBlocker
      const blocked = await evaluateTiered({
        trace,
        toolPolicy: { allowedTools: ['lookup_order'] },
        beforeState: {},
        afterState: { 'refunds:1': { orderId: 'orders:999' } },
        stateExpectation: { created: 0, changed: [], deleted: [] },
        linkChecks: [{ child: 'refunds', parent: 'orders', fk: 'orderId' }],
        blockerChecks: [() => ['blocker: critical invariant violated']],
        skipStage2OnBlocker: true,
        outputAssertions: [
          { kind: 'rubric', id: 'r1', criteria: 'Be good', grader: { type: 'model', model: 'gemini-2.5-flash' } },
        ],
      });
      expect(blocked.passed).toBe(false);
      expect(blocked.highestStageReached).toBe('trace_and_state');
      expect(blocked.judgeMetrics.judgeSkippedReason).toBe('blocker_failed');
      expect(blocked.stageProblems.traceAndState.some((p) => p.includes('allowedTools'))).toBe(true);
      expect(blocked.stageProblems.traceAndState.some((p) => p.includes('state:'))).toBe(true);
      expect(blocked.stageProblems.traceAndState.some((p) => p.includes('linkCheck:'))).toBe(true);
      expect(blocked.stageProblems.traceAndState.some((p) => p.includes('blocker:'))).toBe(true);

      // Stage 2: Zod schema validation (invalid JSON + valid JSON failing schema), PII scan, per-turn assertions
      const schema = z.object({ status: z.enum(['ok']), count: z.number().min(0) });
      const stage2Res = await evaluateTiered({
        trace,
        outputSchema: schema,
        forbidPiiInOutput: true,
        perTurnOutputAssertions: {
          0: [{ kind: 'contains', text: 'Refund' }],
          5: [{ kind: 'contains', text: 'missing turn' }],
        },
        deterministicOnly: true,
      });
      expect(stage2Res.passed).toBe(false);
      expect(stage2Res.highestStageReached).toBe('pattern_and_schema');
      expect(stage2Res.stageProblems.patternAndSchema.some((p) => p.includes('outputSchema:'))).toBe(true);
      expect(stage2Res.stageProblems.patternAndSchema.some((p) => p.includes('pii:'))).toBe(true);
      expect(stage2Res.stageProblems.patternAndSchema.some((p) => p.includes('perTurn[0]:'))).toBe(true);
      expect(stage2Res.stageProblems.patternAndSchema.some((p) => p.includes('perTurn[5]:'))).toBe(true);

      // Invalid JSON against outputSchema
      const badJsonRes = await evaluateFreeDeterministicChecks({
        trace: makeSimpleTrace('not-json-at-all'),
        outputSchema: schema,
      });
      expect(badJsonRes.stageProblems.patternAndSchema.some((p) => p.includes('not valid JSON'))).toBe(true);

      // testCase.turns[].expect path + deterministic output assertion kinds
      expect(evaluateDeterministicOutputAssertion('Hello World', { kind: 'contains', text: 'world' })).toBeUndefined();
      expect(evaluateDeterministicOutputAssertion('Hello World', { kind: 'contains', text: 'world', caseSensitive: true })).toMatch(/contains/);
      expect(evaluateDeterministicOutputAssertion('Order 42', { kind: 'matches', pattern: 'Order \\d+' })).toBeUndefined();
      expect(evaluateDeterministicOutputAssertion('Order xx', { kind: 'matches', pattern: 'Order \\d+' })).toMatch(/matches/);

      const tc: TestCase = {
        schemaVersion: SCHEMA_VERSION,
        id: 'tc-per-turn',
        title: 'Per turn check',
        owner: 'qa',
        status: 'active',
        priority: 'standard',
        failureClass: 'silent_failure',
        split: 'dev',
        tags: [],
        limits: { maxSteps: 10, maxCostUsd: 0.1, maxMs: 5000 },
        provenance: { kind: 'synthetic', redacted: true, addedBy: 'qa', addedOn: '2026-12-01' },
        environment: { allowedTools: [] },
        turns: [{ role: 'user', content: 'Hi', expect: [{ kind: 'contains', text: 'ExpectedPhrase' }] }],
        expect: { trace: [], finalOutput: [] },
        scoring: {
          report: { metric: 'pass_pow_k', k: 1 },
          gate: { type: 'all_pass', runs: 1 },
          onFail: 'report_only',
        },
      };
      const tcRes = await evaluateTiered({
        trace: makeSimpleTrace('Different response'),
        testCase: tc,
      });
      expect(tcRes.stageProblems.patternAndSchema.some((p) => p.includes('turn[1]:'))).toBe(true);
    });

    it('enforces self-grading guards, invalid uncertainBand, missing judge fallbacks, and empty suite summary', async () => {
      const trace = makeSimpleTrace('Order ORD-100 is confirmed.');
      const rubric = {
        kind: 'rubric' as const,
        id: 'r-guard',
        criteria: 'Accurate.',
        grader: { type: 'model' as const, model: 'gemini-2.5-flash' },
      };

      // Invalid uncertainBand throws RangeError
      await expect(
        evaluateTiered({
          trace,
          outputAssertions: [rubric],
          uncertainBand: [0.8, 0.3],
          cheapJudge: () => ({ passed: true, score: 0.9, rationale: 'ok' }),
        }),
      ).rejects.toThrow(RangeError);

      // Self-grading blocked when assertion grader matches agentModel
      const selfAssertion = await evaluateTiered({
        trace,
        agentModel: 'gemini-2.5-flash',
        outputAssertions: [rubric],
        cheapJudge: () => ({ passed: true, score: 0.9, rationale: 'ok' }),
      });
      expect(selfAssertion.stageProblems.cheapJudge[0]).toMatch(/self-grading forbidden/);

      // Self-grading blocked when cheapJudgeModel matches agentModel
      const selfCheap = await evaluateTiered({
        trace,
        agentModel: 'gpt-4.1-mini',
        outputAssertions: [rubric],
        cheapJudge: () => ({ passed: true, score: 0.9, rationale: 'ok' }),
        cheapJudgeModel: 'gpt-4.1-mini',
      });
      expect(selfCheap.stageProblems.cheapJudge[0]).toMatch(/cheap judge model/);

      // Missing cheapJudge reports configuration error
      const noCheap = await evaluateTiered({
        trace,
        outputAssertions: [rubric],
      });
      expect(noCheap.stageProblems.cheapJudge[0]).toMatch(/no cheapJudge configured/);

      // Uncertain band with no strongJudge falls back to cheapJudge verdict
      const fallback = await evaluateTiered({
        trace,
        outputAssertions: [rubric],
        cheapJudge: () => ({ passed: false, score: 0.55, rationale: 'borderline fail' }),
        cheapJudgeModel: 'gemini-2.5-flash',
      });
      expect(fallback.escalationFallbackUsed).toBe(true);
      expect(fallback.passed).toBe(false);
      expect(fallback.stageProblems.cheapJudge[0]).toMatch(/fallback to cheapJudge/);

      // Strong judge self-grading guard
      const selfStrong = await evaluateTiered({
        trace,
        agentModel: 'gpt-4.1',
        outputAssertions: [rubric],
        cheapJudge: () => ({ passed: false, score: 0.55, rationale: 'uncertain' }),
        cheapJudgeModel: 'gemini-2.5-flash',
        strongJudge: () => ({ passed: true, score: 0.9, rationale: 'ok' }),
        strongJudgeModel: 'gpt-4.1',
      });
      expect(selfStrong.stageProblems.strongJudge[0]).toMatch(/strong judge model/);

      // Empty summarizeSuiteJudgeMetrics
      const emptySummary = summarizeSuiteJudgeMetrics([], 0);
      expect(emptySummary.judgeCallsPerRun).toBe(0);
      expect(emptySummary.estimatedCallReductionRatio).toBe(0);
    });
  });
