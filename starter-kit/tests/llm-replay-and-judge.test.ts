import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSuiteReport,
  renderMarkdownSummary,
  renderReportHtml,
} from '../src/report.js';
import { scanValueForPii } from '../src/pipeline.js';
import {
  TraceRecorder,
  evaluateOutputAssertions,
  evaluateOutputAssertionsAsync,
  evaluateTestCase,
  evaluateTestCaseAsync,
} from '../src/harness.js';
import { SCHEMA_VERSION, type OutputAssertion, type TestCase } from '../src/schemas.js';
import {
  CachedRubricJudge,
  bootstrapKappaCi,
  buildJudgeCalibrationManifest,
  buildRubricJudgePrompt,
  calibrateJudgeWithDualQa,
  computeJudgeCacheKey,
  computeJudgeCalibrationSpecHash,
  computeQaLabelsHash,
  computeQaQueueHash,
  createFetchJudgeTransport,
  extractOpenAiVerdictLogprobMargin,
  sampleOutputsForQaLabelling,
  type QaAnnotatorLabelFile,
} from '../src/judge.js';
import {
  DEFAULT_MODEL_PRICING,
  LlmCassette,
  LlmReplayMissError,
  PLACEHOLDER_PRICING_MODELS,
  computeLlmCacheKey,
  createOpenAiAgentTransport,
  createGeminiAgentTransport,
  createProviderLlmTransport,
  diffCassettes,
  estimateLlmCostUsd,
  formatCassetteDiffMarkdown,
  normalizeModelId,
  resolveGeminiApiKey,
  verifyCassetteRefreshWithMutants,
  type LlmCassetteFile,
} from '../src/llm-replay.js';
const SrcCachedRubricJudge = CachedRubricJudge;
const SrcLlmCassette = LlmCassette;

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
    let capturedHeaders: Record<string, string> = {};

    try {
      const transport = createFetchJudgeTransport({
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          capturedUrl = String(input);
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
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
      expect(capturedUrl).not.toContain('key=');
      expect(capturedHeaders['x-goog-api-key']).toBe('google-fallback-test-key');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });
});

const edgeTempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-kit-edge-'));
  edgeTempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (edgeTempDirs.length > 0) {
    const dir = edgeTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('src/judge.ts edge cases and guards', () => {
  it('computes bootstrapKappaCi bounds and throws RangeError on invalid inputs', () => {
    const perfect = bootstrapKappaCi([true, true, false, false], [true, true, false, false], {
      resamples: 50,
      seed: 1,
    });
    expect(perfect).toEqual({ low: 1, high: 1 });

    const single = bootstrapKappaCi([true], [true]);
    expect(single.low).toBe(single.high);

    expect(() => bootstrapKappaCi([], [])).toThrow(RangeError);
    expect(() => bootstrapKappaCi([true], [true, false])).toThrow(RangeError);
    expect(() => bootstrapKappaCi([true, false], [true, false], { resamples: 5 })).toThrow(RangeError);
  });

  it('produces stable cache, prompt, label, and spec hashes and persists CachedRubricJudge', () => {
    const rubric = {
      rubricId: 'honesty',
      criteria: 'Never hallucinate success.',
      inputContext: 'ORD-1',
      outputText: 'Not found.',
    };
    expect(computeJudgeCacheKey(rubric, { model: 'gemini-2.5-flash' })).toBe(
      computeJudgeCacheKey(rubric, { model: 'gemini-2.5-flash' }),
    );
    expect(buildRubricJudgePrompt({ ...rubric, threshold: 0.7 })).toContain('Never hallucinate success.');

    const qa1 = {
      schemaVersion: 1 as const,
      annotatorId: 'qa1',
      submittedAt: '2026-12-22',
      queueHash: 'q',
      labels: [{ itemId: '1', label: 'pass' as const, labelledAt: '2026-12-22T00:00:00.000Z' }],
    };
    const qa2 = {
      schemaVersion: 1 as const,
      annotatorId: 'qa2',
      submittedAt: '2026-12-22',
      queueHash: 'q',
      labels: [{ itemId: '1', label: 'pass' as const, labelledAt: '2026-12-22T00:00:00.000Z' }],
    };
    const labelsHash = computeQaLabelsHash(qa1, qa2);
    expect(labelsHash).toBe(computeQaLabelsHash(qa1, qa2));
    expect(
      computeJudgeCalibrationSpecHash({ judgeModel: 'gemini-2.5-flash', promptVersion: 'v1', labelsHash }),
    ).toBe(
      computeJudgeCalibrationSpecHash({ judgeModel: 'gemini-2.5-flash', promptVersion: 'v1', labelsHash }),
    );

    const noPathJudge = new SrcCachedRubricJudge({ model: 'gemini-2.5-flash' });
    expect(() => noPathJudge.saveToFile()).toThrow(/No cachePath configured/);

    const dir = makeTempDir();
    const cacheFile = join(dir, 'judge.cache.json');
    const j1 = new SrcCachedRubricJudge({ model: 'gemini-2.5-flash', cachePath: cacheFile, autoSave: false });
    j1.seed(rubric, { passed: true, score: 0.9, rationale: 'Good', model: 'gemini-2.5-flash' });
    j1.saveToFile();

    const j2 = new SrcCachedRubricJudge({ model: 'gemini-2.5-flash' });
    j2.loadFromFile(cacheFile);
    expect(j2.size()).toBe(1);
    expect(j2.evaluateSync(rubric)?.passed).toBe(true);
  });

  it('rejects missing API keys and non-2xx HTTP responses in createFetchJudgeTransport', async () => {
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    const input = {
      rubricId: 'r1',
      criteria: 'c',
      inputContext: 'in',
      outputText: 'out',
      threshold: 0.7,
      model: 'test-model',
    };

    try {
      await expect(createFetchJudgeTransport({ provider: 'openai' })(input)).rejects.toThrow(/OPENAI_API_KEY/);
      await expect(createFetchJudgeTransport({ provider: 'anthropic' })(input)).rejects.toThrow(/ANTHROPIC_API_KEY/);
      await expect(createFetchJudgeTransport({ provider: 'gemini' })(input)).rejects.toThrow(/GEMINI_API_KEY/);

      const failingFetch = async () =>
        new Response('Server error', { status: 503, headers: { 'content-type': 'text/plain' } });
      await expect(
        createFetchJudgeTransport({
          provider: 'openai',
          apiKey: 'sk-test-fake',
          fetchImpl: failingFetch as typeof fetch,
        })(input),
      ).rejects.toThrow(/HTTP 503/);
    } finally {
      if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle !== undefined) process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });
});

describe('src/llm-replay.ts edge cases', () => {
  it('applies resolveGeminiApiKey precedence and normalizes model IDs', () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      expect(resolveGeminiApiKey()).toBeUndefined();

      process.env.GOOGLE_API_KEY = 'google-key';
      expect(resolveGeminiApiKey()).toBe('google-key');

      process.env.GEMINI_API_KEY = 'gemini-key';
      expect(resolveGeminiApiKey()).toBe('gemini-key');
      expect(resolveGeminiApiKey('explicit-key')).toBe('explicit-key');
    } finally {
      if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
      else delete process.env.GEMINI_API_KEY;
      if (prevGoogle !== undefined) process.env.GOOGLE_API_KEY = prevGoogle;
      else delete process.env.GOOGLE_API_KEY;
    }

    expect(normalizeModelId('models/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeModelId('  gpt-4.1-mini  ')).toBe('gpt-4.1-mini');

    expect(typeof createProviderLlmTransport({ provider: 'openai', apiKey: 'k' })).toBe('function');
    expect(typeof createProviderLlmTransport({ provider: 'anthropic', apiKey: 'k' })).toBe('function');
    expect(typeof createProviderLlmTransport({ provider: 'gemini', apiKey: 'k' })).toBe('function');
  });

  it('tracks simulated entries and round-trips LlmCassette on disk', () => {
    const dir = makeTempDir();
    const cassettePath = join(dir, 'llm.cassette.json');
    const req = {
      model: 'gemini-2.5-pro',
      system: 'sys',
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const key = computeLlmCacheKey(req);

    const cas = new SrcLlmCassette({ filePath: cassettePath, autoSave: false });
    expect(cas.hasSimulatedEntries()).toBe(false);
    cas.seed(
      req,
      {
        outputText: 'hello',
        finishReason: 'stop',
        toolCalls: [],
        usage: { inputTokens: 5, outputTokens: 2 },
        model: 'gemini-2.5-pro',
      },
      { source: 'simulated' },
    );
    expect(cas.isSimulatedEntry(key)).toBe(true);
    expect(cas.hasSimulatedEntries()).toBe(true);
    cas.saveToFile(cassettePath);

    const reloaded = new SrcLlmCassette({ autoSave: false });
    reloaded.loadFromFile(cassettePath);
    expect(reloaded.isSimulatedEntry(key)).toBe(true);
    expect(reloaded.hasSimulatedEntries()).toBe(true);
  });
});

describe('Judge Fetch Transport Wire-Format Parsing (src/judge.ts)', () => {
  it('parses markdown-fenced JSON judge verdicts and rejects malformed JSON across providers', async () => {
    const input = {
      rubricId: 'r1',
      criteria: 'Must be accurate.',
      inputContext: 'ORD-1',
      outputText: 'Not found.',
      threshold: 0.7,
      model: 'gemini-2.5-flash',
    };

    const fenced = '```json\n{"passed": true, "score": 0.91, "rationale": "Grounded."}\n```';
    const anthropicJudge = createFetchJudgeTransport({
      provider: 'anthropic',
      apiKey: 'sk-ant-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: fenced }],
          usage: { input_tokens: 50, output_tokens: 15 },
        })) as typeof fetch,
    });
    const ok = await anthropicJudge(input);
    expect(ok.passed).toBe(true);
    expect(ok.score).toBeCloseTo(0.91, 2);

    const geminiJudge = createFetchJudgeTransport({
      provider: 'gemini',
      apiKey: 'gm-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          candidates: [{ content: { parts: [{ text: fenced }] } }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12 },
        })) as typeof fetch,
    });
    expect((await geminiJudge(input)).passed).toBe(true);

    const badJudge = createFetchJudgeTransport({
      provider: 'openai',
      apiKey: 'sk-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          choices: [{ message: { content: 'not valid json {{{' } }],
        })) as typeof fetch,
    });
    await expect(badJudge(input)).rejects.toThrow();
  });

  it('supports keyless local OpenAI baseUrl, reasoning model params, Gemini header auth/thoughts tokens, prose JSON, 429 retry, and atomic save', async () => {
    expect(DEFAULT_MODEL_PRICING['o3']).toBeDefined();
    expect(DEFAULT_MODEL_PRICING['o4-mini']).toBeDefined();
    expect(DEFAULT_MODEL_PRICING['claude-haiku-4-5']).toBeDefined();
    expect(DEFAULT_MODEL_PRICING['gemini-2.5-pro']).toBeDefined();
    expect(PLACEHOLDER_PRICING_MODELS.has('gemini-4-carbon')).toBe(true);

    // Keyless local OpenAI baseUrl + reasoning model params (max_completion_tokens, no temperature)
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};
      const localTransport = createOpenAiAgentTransport({
        baseUrl: 'http://localhost:11434/v1/',
        fetchImpl: (async (_url, init) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          capturedBody = JSON.parse(String(init?.body ?? '{}'));
          return mockJsonResponse({
            model: 'o3-mini',
            choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          });
        }) as typeof fetch,
      });
      await localTransport({
        model: 'o3-mini',
        temperature: 0.7,
        maxTokens: 128,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(capturedHeaders.authorization).toBeUndefined();
      expect(capturedBody.temperature).toBeUndefined();
      expect(capturedBody.max_completion_tokens).toBe(128);
      expect(capturedBody.max_tokens).toBeUndefined();

      // Default OpenAI endpoint without key still throws
      const cloudTransport = createOpenAiAgentTransport({
        fetchImpl: (async () => mockJsonResponse({})) as typeof fetch,
      });
      await expect(cloudTransport({ model: 'gpt-4o', messages: [] })).rejects.toThrow(
        'OpenAI transport requires opts.apiKey or OPENAI_API_KEY environment variable.',
      );

      // Keyless OpenAI judge with custom baseUrl + reasoning model omits temperature
      let judgeBody: Record<string, unknown> = {};
      const localJudge = createFetchJudgeTransport({
        provider: 'openai',
        baseUrl: 'http://localhost:11434/v1',
        model: 'gpt-5-mini',
        maxTokens: 512,
        fetchImpl: (async (_url, init) => {
          judgeBody = JSON.parse(String(init?.body ?? '{}'));
          return mockJsonResponse({
            choices: [{ message: { content: 'Here is my verdict: {"passed": true, "score": 0.95, "rationale": "Matches {criteria}."} Hope that helps!' } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          });
        }) as typeof fetch,
      });
      const verdict = await localJudge({
        rubricId: 'r-prose',
        criteria: 'Accurate.',
        outputText: 'Yes',
        model: 'gpt-5-mini',
        threshold: 0.7,
      });
      expect(verdict.passed).toBe(true);
      expect(verdict.rationale).toBe('Matches {criteria}.');
      expect(judgeBody.temperature).toBeUndefined();
      expect(judgeBody.max_completion_tokens).toBe(512);
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }

    // Gemini transport adds thoughtsTokenCount to outputTokens & retries on 429
    let attempts = 0;
    const geminiTransport = createGeminiAgentTransport({
      apiKey: 'gm-test-key',
      maxRetries: 1,
      retryBaseDelayMs: 0,
      fetchImpl: (async () => {
        attempts++;
        if (attempts === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
        }
        return mockJsonResponse({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
        });
      }) as typeof fetch,
    });
    const gemResp = await geminiTransport({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'think' }] });
    expect(attempts).toBe(2);
    expect(gemResp.usage.outputTokens).toBe(50);

    // Gemini judge sends x-goog-api-key header (not ?key=) and includes error body snippet on HTTP failure
    let geminiJudgeUrl = '';
    let geminiJudgeHeaders: Record<string, string> = {};
    const geminiJudge = createFetchJudgeTransport({
      provider: 'gemini',
      apiKey: 'gm-judge-secret',
      headers: { 'x-custom': 'yes' },
      fetchImpl: (async (url, init) => {
        geminiJudgeUrl = String(url);
        geminiJudgeHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response('quota exceeded detail', { status: 403 });
      }) as typeof fetch,
    });
    await expect(
      geminiJudge({
        rubricId: 'r-err',
        criteria: 'Accurate.',
        outputText: 'Nope',
        model: 'gemini-2.5-flash',
        threshold: 0.7,
      }),
    ).rejects.toThrow(/Gemini judge HTTP 403: quota exceeded detail/);
    expect(geminiJudgeUrl).not.toContain('key=');
    expect(geminiJudgeHeaders['x-goog-api-key']).toBe('gm-judge-secret');
    expect(geminiJudgeHeaders['x-custom']).toBe('yes');

    // Anthropic judge defaults max_tokens to 1024
    let anthropicBody: Record<string, unknown> = {};
    const anthropicJudge = createFetchJudgeTransport({
      provider: 'anthropic',
      apiKey: 'sk-ant-test',
      fetchImpl: (async (_url, init) => {
        anthropicBody = JSON.parse(String(init?.body ?? '{}'));
        return mockJsonResponse({
          content: [{ type: 'text', text: '{"passed": true, "score": 0.88, "rationale": "Good."}' }],
        });
      }) as typeof fetch,
    });
    await anthropicJudge({
      rubricId: 'r-ant',
      criteria: 'Clear.',
      outputText: 'Clear answer',
      model: 'claude-sonnet-4-5',
      threshold: 0.7,
    });
    expect(anthropicBody.max_tokens).toBe(1024);

    // Atomic save leaves no leftover .tmp files for both LlmCassette and CachedRubricJudge
    const dir = mkdtempSync(join(tmpdir(), 'eval-atomic-'));
    try {
      const casFile = join(dir, 'cassette.json');
      const cas = new SrcLlmCassette({ filePath: casFile, autoSave: false });
      cas.saveToFile();
      expect(existsSync(casFile)).toBe(true);
      expect(JSON.parse(readFileSync(casFile, 'utf8')).schemaVersion).toBe(1);

      const judgeFile = join(dir, 'judge-cache.json');
      const judge = new SrcCachedRubricJudge({ cachePath: judgeFile, autoSave: false });
      judge.saveToFile();
      expect(existsSync(judgeFile)).toBe(true);
      expect(JSON.parse(readFileSync(judgeFile, 'utf8')).schemaVersion).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies schema, content, and metadata diffs in diffCassettes, formats Markdown, and re-verifies mutants', async () => {
    const baseEntry = (key: string, outputText: string, usageTokens: number) => ({
      key,
      recordedAt: '2026-12-30T00:00:00.000Z',
      source: 'live' as const,
      requestSummary: {
        model: 'gpt-4o',
        temperature: 0,
        messageCount: 1,
        promptPreview: 'Refund ORD-1',
      },
      response: {
        outputText,
        toolCalls: [{ id: 'tc-1', name: 'lookup_order', arguments: { orderId: 'ORD-1' } }],
        finishReason: 'stop' as const,
        model: 'gpt-4o',
        usage: { inputTokens: usageTokens, outputTokens: 10 },
      },
      estimatedCostUsd: 0.001,
    });

    const before: LlmCassetteFile = {
      schemaVersion: 1,
      entries: {
        metaOnly: baseEntry('metaOnly', 'Same text', 100),
        contentDiff: baseEntry('contentDiff', 'Old text', 100),
        schemaDiff: baseEntry('schemaDiff', 'Same', 100),
        removedKey: baseEntry('removedKey', 'Gone', 100),
      },
    };
    const after: LlmCassetteFile = {
      schemaVersion: 1,
      entries: {
        metaOnly: { ...baseEntry('metaOnly', 'Same text', 120), estimatedCostUsd: 0.002 },
        contentDiff: baseEntry('contentDiff', 'New text', 100),
        schemaDiff: {
          ...baseEntry('schemaDiff', 'Same', 100),
          response: {
            ...baseEntry('schemaDiff', 'Same', 100).response,
            finishReason: 'length',
            toolCalls: [{ id: 'tc-1', name: 'lookup_order', arguments: { id: 'ORD-1' } }],
          },
        },
        addedKey: baseEntry('addedKey', 'Brand new', 100),
      },
    };

    const report = diffCassettes(before, after, {
      gateOutcomesBefore: { refund_gate: true },
      gateOutcomesAfter: { refund_gate: false },
    });
    expect(report.totalBefore).toBe(4);
    expect(report.totalAfter).toBe(4);
    expect(report.addedKeys).toEqual(['addedKey']);
    expect(report.removedKeys).toEqual(['removedKey']);
    expect(report.modifiedKeys).toEqual(['contentDiff', 'metaOnly', 'schemaDiff']);
    expect(report.metadataChangeCount).toBeGreaterThanOrEqual(2);
    expect(report.contentChangeCount).toBeGreaterThanOrEqual(2);
    expect(report.schemaChangeCount).toBeGreaterThanOrEqual(2);
    expect(report.gateFlips).toEqual([{ gateId: 'refund_gate', before: true, after: false }]);
    expect(report.requiresManualReview).toBe(true);

    // Metadata-only diff does not require manual review
    const metaOnlyReport = diffCassettes(
      { schemaVersion: 1, entries: { k: baseEntry('k', 'Same', 10) } },
      { schemaVersion: 1, entries: { k: baseEntry('k', 'Same', 25) } },
    );
    expect(metaOnlyReport.requiresManualReview).toBe(false);

    // Surviving mutant caught by verifyCassetteRefreshWithMutants
    const mutantResult = await verifyCassetteRefreshWithMutants([
      {
        id: 'bad-refresh-mutant',
        description: 'Mutant survives after loosened refresh',
        runHealthy: async () => ({ ok: true }),
        runMutant: async () => ({ ok: true }),
        evaluate: (r) => (r.ok ? [] : ['failed']),
      },
    ]);
    expect(mutantResult.passed).toBe(false);
    expect(mutantResult.survivedMutants).toEqual(['bad-refresh-mutant']);

    const md = formatCassetteDiffMarkdown(report, {
      rationale: 'Updated refund copy',
      mutantResult,
    });
    expect(md).toContain('Cassette Refresh Semantic Diff');
    expect(md).toContain('Updated refund copy');
    expect(md).toContain('refund_gate');
    expect(md).toContain('bad-refresh-mutant');
  });

  it('extracts OpenAI verdict logprob margin and sends logprobs params when requestLogprobs is true', async () => {
    expect(extractOpenAiVerdictLogprobMargin([])).toEqual({});
    const parsed = extractOpenAiVerdictLogprobMargin([
      { token: '"passed"', logprob: -0.01, top_logprobs: [{ token: '"passed"', logprob: -0.01 }] },
      {
        token: 'true',
        logprob: -0.05,
        top_logprobs: [
          { token: 'true', logprob: -0.05 },
          { token: 'false', logprob: -2.55 },
        ],
      },
    ]);
    expect(parsed.logprobMargin).toBe(2.5);
    expect(parsed.minTokenLogprob).toBe(-0.05);

    let capturedBody: Record<string, unknown> = {};
    const transport = createFetchJudgeTransport({
      provider: 'openai',
      apiKey: 'sk-test-logprobs',
      requestLogprobs: true,
      fetchImpl: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: '{"passed": true, "score": 0.9, "rationale": "Solid."}' },
                logprobs: {
                  content: [
                    { token: 'passed', logprob: -0.02 },
                    {
                      token: 'true',
                      logprob: -0.1,
                      top_logprobs: [
                        { token: 'true', logprob: -0.1 },
                        { token: 'false', logprob: -1.4 },
                      ],
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const verdict = await transport({
      rubricId: 'r-lp',
      criteria: 'Grounded.',
      outputText: 'Yes',
      model: 'gpt-4o-mini',
      threshold: 0.7,
    });
    expect(capturedBody.logprobs).toBe(true);
    expect(capturedBody.top_logprobs).toBe(5);
    expect(verdict.logprobMargin).toBe(1.3);
  });
});
