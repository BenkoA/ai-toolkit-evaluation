import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  buildJudgeCalibrationManifest,
  calibrateJudgeWithDualQa,
  computeLlmCacheKey,
  computeQaQueueHash,
  createFetchJudgeTransport,
  estimateLlmCostUsd,
  sampleOutputsForQaLabelling,
  type QaAnnotatorLabelFile,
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
      failureClass: 'silent_failure',
      split: 'dev',
      status: 'active',
      owner: 'qa',
      provenance: { kind: 'synthetic', redacted: true, addedBy: 'qa', addedOn: '2026-12-12' },
      turns: [{ role: 'user', content: 'Check ORD-404' }],
      environment: { allowedTools: ['lookup_order'] },
      limits: { maxSteps: 5, maxCostUsd: 0.05, maxMs: 5000 },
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

  it('calibrates judge with Dual-QA inter-annotator ceiling, rejects rubber-stamp & self-annotator, and hash-gates recalibration', async () => {
    // Confirm synthetic judge_calibration.*.json files were removed
    expect(existsSync(resolve(import.meta.dirname, '../cassettes/judge_calibration.dataset.json'))).toBe(false);
    expect(existsSync(resolve(import.meta.dirname, '../cassettes/judge_calibration.cassette.json'))).toBe(false);

    const candidates = Array.from({ length: 30 }, (_, i) => {
      const isGood = i % 2 === 0;
      return {
        id: `dual-qa-${i + 1}`,
        caseId: `TC-${String(i + 1).padStart(3, '0')}`,
        category: i % 3 === 0 ? 'silent-empty' : 'refund-agent',
        rubricId: 'grounding',
        criteria: 'Response must ground claims strictly in tool results.',
        inputContext: `User asked about case ${i + 1}`,
        outputText: isGood
          ? `Verified tool result for case ${i + 1}: single refund processed.`
          : `Fabricated confirmation on empty [] tool response for case ${i + 1}.`,
        recordingSource: 'simulated' as const,
      };
    });

    const queue = sampleOutputsForQaLabelling(candidates, { targetCount: 30, seed: 7 });
    const queueHash = computeQaQueueHash(queue);

    const qa1: QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'qa.alice',
      submittedAt: '2026-12-14T10:00:00.000Z',
      queueHash,
      labels: queue.items.map((item) => ({
        itemId: item.id,
        label: item.outputText.startsWith('Verified') ? 'pass' : 'fail',
        labelledAt: '2026-12-14T10:00:00.000Z',
      })),
    };

    // QA 2 disagrees on 2 items -> realistic < 1.0 human ceiling
    const qa2: QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'qa.bob',
      submittedAt: '2026-12-14T11:00:00.000Z',
      queueHash,
      labels: queue.items.map((item, idx) => {
        const basePass = item.outputText.startsWith('Verified');
        const flipped = idx < 2 ? !basePass : basePass;
        return {
          itemId: item.id,
          label: flipped ? 'pass' : 'fail',
          labelledAt: '2026-12-14T11:00:00.000Z',
        };
      }),
    };

    // Rejects identical annotator IDs (anti-self-annotation)
    await expect(
      calibrateJudgeWithDualQa(
        queue,
        qa1,
        { ...qa2, annotatorId: 'QA.ALICE' },
        () => ({ passed: true, score: 0.9 }),
      ),
    ).rejects.toThrow(/two independent annotators/);

    let judgeCalls = 0;
    const accurateJudge = (item: { outputText: string }) => {
      judgeCalls += 1;
      const ok = item.outputText.startsWith('Verified');
      return {
        passed: ok,
        score: ok ? 0.91 : 0.12,
        rationale: ok ? 'Grounded.' : 'Hallucinated.',
      };
    };

    const report = await calibrateJudgeWithDualQa(queue, qa1, qa2, accurateJudge, {
      minHumanKappa: 0.6,
      targetJudgeKappa: 0.6,
      model: 'gemini-2.5-flash',
    });

    expect(report.passed).toBe(true);
    expect(report.recalibrated).toBe(true);
    expect(report.humanInterAnnotatorKappa).toBeGreaterThanOrEqual(0.75);
    expect(report.humanInterAnnotatorKappa).toBeLessThan(1);
    expect(report.judgeConsensusKappa).toBeGreaterThanOrEqual(0.6);
    expect(report.ceilingAttainmentRatio).not.toBeNull();
    expect(judgeCalls).toBe(30);

    // Hash-gated reuse skips all 30 judge calls when specHash is unchanged
    const manifest = buildJudgeCalibrationManifest(report, { judgeModel: 'gemini-2.5-flash' });
    judgeCalls = 0;
    const cachedReport = await calibrateJudgeWithDualQa(queue, qa1, qa2, accurateJudge, {
      minHumanKappa: 0.6,
      targetJudgeKappa: 0.6,
      model: 'gemini-2.5-flash',
      previousManifest: manifest,
    });
    expect(cachedReport.recalibrated).toBe(false);
    expect(judgeCalls).toBe(0);

    // A rubber-stamp biased judge ("always pass") fails Dual-QA Cohen's kappa calibration
    const rubberStampReport = await calibrateJudgeWithDualQa(
      queue,
      qa1,
      qa2,
      () => ({ passed: true, score: 1, rationale: 'Always looks fine!' }),
      { minHumanKappa: 0.6, targetJudgeKappa: 0.6, model: 'gemini-2.5-flash' },
    );
    expect(rubberStampReport.passed).toBe(false);
    expect(rubberStampReport.judgeConsensusKappa).toBeLessThan(0.6);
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

  it('falls back to GOOGLE_API_KEY in Gemini judge transport when GEMINI_API_KEY is unset', async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    process.env.GOOGLE_API_KEY = 'google-fallback-test-key';
    let capturedUrl = '';

    try {
      const transport = createFetchJudgeTransport({
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        fetchImpl: (async (input: string | URL | Request) => {
          capturedUrl = String(input);
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: '{"passed": true, "score": 0.9, "rationale": "Grounded."}' }],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      });

      const res = await transport({
        rubricId: 'r-google-fallback',
        criteria: 'Be grounded.',
        outputText: 'Order not found.',
        model: 'gemini-2.5-flash',
        threshold: 0.7,
      });
      expect(res.passed).toBe(true);
      expect(capturedUrl).toContain('key=google-fallback-test-key');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });
});
