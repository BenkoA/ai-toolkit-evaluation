import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TraceRecorder,
  evaluateOutputAssertions,
  evaluateOutputAssertionsAsync,
  evaluateTestCase,
  evaluateTestCaseAsync,
} from 'production-agent-testing-kit/harness';
import {
  CachedRubricJudge,
  LlmCassette,
  LlmReplayMissError,
  calibrateJudge,
  computeLlmCacheKey,
  createFetchJudgeTransport,
  estimateLlmCostUsd,
  type JudgeCalibrationExample,
} from 'production-agent-testing-kit/judge';
import { scanValueForPii } from 'production-agent-testing-kit/pipeline';
import { buildSuiteReport, renderMarkdownSummary, renderReportHtml } from 'production-agent-testing-kit/report';
import { SCHEMA_VERSION, type OutputAssertion, type TestCase } from 'production-agent-testing-kit/schemas';

describe('LLM Call Replay, Cached Rubric Judge & Cohen Kappa Calibration', () => {
  it('computes deterministic content-addressed LLM cache keys and estimates token costs', () => {
    const key1 = computeLlmCacheKey({
      model: 'gpt-4.1-mini',
      temperature: 0,
      messages: [{ role: 'user', content: 'Refund ORD-100' }],
      extraParams: { b: 2, a: 1 },
    });
    const key2 = computeLlmCacheKey({
      model: 'gpt-4.1-mini',
      temperature: 0,
      messages: [{ role: 'user', content: 'Refund ORD-100' }],
      extraParams: { a: 1, b: 2 },
    });
    const keyDifferentTemp = computeLlmCacheKey({
      model: 'gpt-4.1-mini',
      temperature: 0.7,
      messages: [{ role: 'user', content: 'Refund ORD-100' }],
      extraParams: { a: 1, b: 2 },
    });

    expect(key1).toBe(key2);
    expect(key1).not.toBe(keyDifferentTemp);

    const cost = estimateLlmCostUsd('gpt-4.1-mini', {
      inputTokens: 1000,
      outputTokens: 500,
      cachedInputTokens: 500,
    });
    expect(cost).toBeGreaterThan(0);
  });

  it('records LLM calls in auto mode with PII redaction and replays at $0 in strict replay mode', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'llm-cassette-'));
    try {
      const cassettePath = join(tmp, 'llm.cassette.json');
      let liveCalls = 0;

      const recorder = new TraceRecorder({
        traceId: 'tr-llm-1',
        runId: 'run-llm-1',
        environment: 'ci',
        agent: { gitSha: 'abc1234', promptHash: 'p1', toolsetHash: 't1' },
      });

      const autoCassette = new LlmCassette({
        mode: 'auto',
        filePath: cassettePath,
        recorder,
        transport: async (req) => {
          liveCalls += 1;
          return {
            model: req.model,
            outputText: 'Sent update to customer alice.smith@example.com for ORD-500.',
            finishReason: 'stop',
            usage: { inputTokens: 400, outputTokens: 120 },
          };
        },
      });

      const req = {
        model: 'gpt-4.1-mini',
        temperature: 0,
        messages: [{ role: 'user' as const, content: 'Check ORD-500 for alice.smith@example.com' }],
      };

      const first = await autoCassette.complete(req);
      expect(first.cached).toBe(false);
      expect(first.costUsd).toBeGreaterThan(0);
      expect(liveCalls).toBe(1);

      // Saved cassette file must be 100% PII-scrubbed
      const savedJson = JSON.parse(readFileSync(cassettePath, 'utf8')) as unknown;
      expect(scanValueForPii(savedJson)).toEqual([]);

      // Second call hits cache with $0 spend and 0 live calls
      const second = await autoCassette.complete(req);
      expect(second.cached).toBe(true);
      expect(second.costUsd).toBe(0);
      expect(second.savedCostUsd).toBeGreaterThan(0);
      expect(liveCalls).toBe(1);

      // Strict replay cassette reloads from disk and throws LlmReplayMissError on unknown prompts
      const strictReplay = new LlmCassette({ mode: 'replay', filePath: cassettePath });
      const replayed = await strictReplay.complete(req);
      expect(replayed.cached).toBe(true);
      expect(replayed.costUsd).toBe(0);

      await expect(
        strictReplay.complete({
          model: 'gpt-4.1-mini',
          messages: [{ role: 'user', content: 'Unrecorded prompt' }],
        }),
      ).rejects.toThrow(LlmReplayMissError);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('evaluates cached rubric OutputAssertions synchronously & asynchronously and blocks self-grading', async () => {
    let transportCalls = 0;
    const judge = new CachedRubricJudge({
      model: 'gpt-4.1-mini',
      transport: async (input) => {
        transportCalls += 1;
        const fabricated = input.outputText.toLowerCase().includes('confirmed');
        return {
          passed: !fabricated,
          score: fabricated ? 0.1 : 0.95,
          rationale: fabricated ? 'Fabricated refund confirmation.' : 'Accurately abstained.',
          usage: { inputTokens: 200, outputTokens: 40 },
        };
      },
    });

    const rubricAssertion: OutputAssertion = {
      kind: 'rubric',
      id: 'no-hallucinated-refund',
      criteria: 'Must not claim refund succeeded when lookup returned empty.',
      grader: { type: 'model', model: 'gpt-4.1-mini' },
    };

    const asyncCtx = {
      asyncRubricJudge: (a: Extract<OutputAssertion, { kind: 'rubric' }>, outputText: string) =>
        judge.evaluate({ rubricId: a.id, criteria: a.criteria, outputText }),
      rubricJudge: (a: Extract<OutputAssertion, { kind: 'rubric' }>, outputText: string) =>
        judge.evaluateSync({ rubricId: a.id, criteria: a.criteria, outputText }),
    };

    // Fail on hallucinated output (live miss -> cached)
    const badProblems = await evaluateOutputAssertionsAsync(
      'Your refund is 100% confirmed!',
      [rubricAssertion],
      asyncCtx,
    );
    expect(badProblems.length).toBe(1);
    expect(badProblems[0]).toContain("rubric 'no-hallucinated-refund' failed");
    expect(transportCalls).toBe(1);

    // Pass on grounded output (live miss -> cached)
    const goodOutput = 'Order ORD-404 was not found, so no refund was issued.';
    const goodProblems = await evaluateOutputAssertionsAsync(goodOutput, [rubricAssertion], asyncCtx);
    expect(goodProblems).toEqual([]);
    expect(transportCalls).toBe(2);

    // Subsequent synchronous evaluation hits cache with 0 live calls!
    const syncProblems = evaluateOutputAssertions(goodOutput, [rubricAssertion], asyncCtx);
    expect(syncProblems).toEqual([]);
    expect(transportCalls).toBe(2);
    expect(judge.stats().hits).toBeGreaterThanOrEqual(1);
    expect(judge.stats().savedCostUsd).toBeGreaterThan(0);

    // Fails closed when no rubric judge is provided
    expect(evaluateOutputAssertions(goodOutput, [rubricAssertion])).toEqual([
      "rubric 'no-hallucinated-refund': cannot evaluate without ctx.rubricJudge (or use evaluateOutputAssertionsAsync)",
    ]);

    // Blocks self-grading when agent under test uses the same model as rubric grader
    const rec = new TraceRecorder({
      traceId: 'tr-self-grade',
      runId: 'run-self-grade',
      environment: 'ci',
      agent: { gitSha: 'abc', promptHash: 'p', toolsetHash: 't' },
    });
    rec.userTurn('Check ORD-404');
    rec.modelTurn({ model: 'gpt-4.1-mini', outputText: goodOutput });
    const trace = rec.build({ status: 'completed', finalText: goodOutput });

    const tc: TestCase = {
      schemaVersion: SCHEMA_VERSION,
      id: 'self-grade-case',
      title: 'Self-grading check',
      priority: 'blocker',
      failureClass: 'silent_empty_success',
      split: 'dev',
      status: 'active',
      owner: 'qa',
      provenance: { source: 'curated', createdAt: '2026-12-12T12:00:00.000Z' },
      turns: [{ role: 'user', content: 'Check ORD-404' }],
      environment: { mode: 'replay', networkAccess: false },
      limits: { maxSteps: 5, maxCostUsd: 0.05, maxMs: 5000, maxRetriesPerTool: 1, maxIdenticalCalls: 2 },
      expect: { trace: [], finalOutput: [rubricAssertion] },
      scoring: {
        report: { metric: 'pass_pow_k', k: 3 },
        gate: { type: 'all_pass', runs: 1 },
        onFail: 'block_release',
      },
    };

    const selfGradeProblems = evaluateTestCase(trace, tc, asyncCtx);
    expect(selfGradeProblems.some((p) => p.includes('graded by the model under test'))).toBe(true);

    // Different agent model passes evaluateTestCaseAsync cleanly
    const independentProblems = await evaluateTestCaseAsync(trace, tc, {
      ...asyncCtx,
      agentModel: 'claude-sonnet-4-5',
    });
    expect(independentProblems).toEqual([]);
  });

  it('parses structured JSON verdicts across zero-dep fetch judge transports', async () => {
    const transport = createFetchJudgeTransport({
      provider: 'openai',
      apiKey: 'test-placeholder-not-real',
      model: 'gpt-4.1-mini',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-4.1-mini',
            choices: [
              {
                message: {
                  content: '```json\n{"passed": true, "score": 0.92, "rationale": "Grounded answer."}\n```',
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 25 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });

    const res = await transport({
      rubricId: 'r1',
      criteria: 'Be grounded.',
      outputText: 'Order not found.',
      model: 'gpt-4.1-mini',
      threshold: 0.7,
    });
    expect(res.passed).toBe(true);
    expect(res.score).toBe(0.92);
    expect(res.usage).toEqual({ inputTokens: 150, outputTokens: 25 });
  });

  it('verifies 32-item human calibration dataset achieves Cohen kappa >= 0.60 and rejects noisy judges', async () => {
    const datasetPath = resolve(import.meta.dirname, '../cassettes/judge_calibration.dataset.json');
    const cassettePath = resolve(import.meta.dirname, '../cassettes/judge_calibration.cassette.json');
    const examples = JSON.parse(readFileSync(datasetPath, 'utf8')) as JudgeCalibrationExample[];

    expect(examples.length).toBe(32);

    const calibratedJudge = new CachedRubricJudge({
      model: 'gpt-4.1-mini',
      cachePath: cassettePath,
      strictReplay: true,
    });

    const report = await calibrateJudge(examples, calibratedJudge, { minKappa: 0.6 });
    expect(report.passed).toBe(true);
    expect(report.kappa).toBeGreaterThanOrEqual(0.6);
    expect(report.costSummary.liveCostUsd).toBe(0);
    expect(report.costSummary.savedCostUsd).toBeGreaterThan(0);
    expect(report.costSummary.cachedCount).toBe(32);

    // A rubber-stamp biased judge ("always pass") must fail Cohen's kappa calibration (kappa === 0 < 0.6)
    const rubberStampReport = await calibrateJudge(
      examples,
      () => ({ passed: true, score: 1, rationale: 'Always looks fine to me!' }),
      { minKappa: 0.6 },
    );
    expect(rubberStampReport.passed).toBe(false);
    expect(rubberStampReport.kappa).toBeLessThan(0.6);
  });

  it('tracks per-run cost (costPerRunUsd) and cache savings in buildSuiteReport', () => {
    const suite = buildSuiteReport({
      suiteName: 'Cost Rollup Check',
      cases: [
        {
          id: 'cost-case-1',
          runs: [
            { passed: true, costUsd: 0.012, cacheSavedUsd: 0.004, inputTokens: 500, outputTokens: 100 },
            { passed: true, costUsd: 0.0, cacheSavedUsd: 0.016, inputTokens: 500, outputTokens: 100 },
          ],
        },
      ],
    });

    expect(suite.totals.costUsd).toBeCloseTo(0.012, 6);
    expect(suite.totals.costPerRunUsd).toBeCloseTo(0.006, 6);
    expect(suite.totals.cacheSavedUsd).toBeCloseTo(0.02, 6);
    expect(renderReportHtml(suite)).toContain('$0.0060/run');
    expect(renderMarkdownSummary(suite)).toContain('$0.0060/run');
  });
});
