import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fromLangSmithRun, fromLangfuseTrace, fromOtelTrace } from 'production-agent-testing-kit/adapters';
import { aaNoiseFloor, comparePaired, poolAttempts, releaseGate } from 'production-agent-testing-kit/compare';
import {
  CachedRubricJudge,
  bootstrapKappaCi,
  buildRubricJudgePrompt,
  computeJudgeCacheKey,
  computeJudgeCalibrationSpecHash,
  computeQaLabelsHash,
  createFetchJudgeTransport,
  LlmCassette,
  computeLlmCacheKey,
  createProviderLlmTransport,
  normalizeModelId,
  resolveGeminiApiKey,
} from 'production-agent-testing-kit/judge';
import { PERTURB_OPS, redactValue } from 'production-agent-testing-kit/pipeline';
import { buildSuiteReport } from 'production-agent-testing-kit/report';
import { normalizeFinishReason } from 'production-agent-testing-kit/wrappers';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-kit-edge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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

    const noPathJudge = new CachedRubricJudge({ model: 'gemini-2.5-flash' });
    expect(() => noPathJudge.saveToFile()).toThrow(/No cachePath configured/);

    const dir = makeTempDir();
    const cacheFile = join(dir, 'judge.cache.json');
    const j1 = new CachedRubricJudge({ model: 'gemini-2.5-flash', cachePath: cacheFile, autoSave: false });
    j1.seed(rubric, { passed: true, score: 0.9, rationale: 'Good', model: 'gemini-2.5-flash' });
    j1.saveToFile();

    const j2 = new CachedRubricJudge({ model: 'gemini-2.5-flash' });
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

    const cas = new LlmCassette({ filePath: cassettePath, autoSave: false });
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

    const reloaded = new LlmCassette({ autoSave: false });
    reloaded.loadFromFile(cassettePath);
    expect(reloaded.isSimulatedEntry(key)).toBe(true);
    expect(reloaded.hasSimulatedEntries()).toBe(true);
  });
});

describe('Boundary & Malformed-Input Guards', () => {
  it('throws RangeError on empty adapter inputs and handles minimal Langfuse payloads', () => {
    expect(() => fromOtelTrace([])).toThrow(RangeError);
    expect(() => fromLangSmithRun([])).toThrow(RangeError);

    const minimal = fromLangfuseTrace({ id: 'lf-min', observations: [] });
    expect(minimal.traceId).toBe('lf-min');
    expect(Array.isArray(minimal.events)).toBe(true);
  });

  it('enforces buildSuiteReport validation errors', () => {
    expect(() => buildSuiteReport({ cases: [] })).toThrow(/at least one case/);
    expect(() =>
      buildSuiteReport({
        cases: [
          { id: 'dup', title: 'A', runs: [{ passed: true }] },
          { id: 'dup', title: 'B', runs: [{ passed: true }] },
        ],
      }),
    ).toThrow(/Duplicate case id/);
    expect(() =>
      buildSuiteReport({ cases: [{ id: 'empty-runs', title: 'E', runs: [] }] }),
    ).toThrow(/at least one run/);
    expect(() =>
      buildSuiteReport({ cases: [{ id: 'a', title: 'A', runs: [{ passed: true }] }], target: 1.5 }),
    ).toThrow(RangeError);
    expect(() =>
      buildSuiteReport({ cases: [{ id: 'a', title: 'A', runs: [{ passed: true }] }], passKHorizon: 0 }),
    ).toThrow(RangeError);
  });

  it('enforces compare.ts guards on empty tasks, empty runs, noise floor, and poolAttempts', () => {
    expect(() => releaseGate({}, 0.8)).toThrow(/no tasks/);
    expect(() => releaseGate({ t1: [] }, 0.8)).toThrow(/no runs/);
    expect(() => comparePaired({ a: [true] }, { b: [true] })).toThrow(/same tasks/);
    expect(() => aaNoiseFloor([0.9])).toThrow(RangeError);
    expect(() => poolAttempts([])).toThrow(/no attempts/);
  });

  it('normalizes extra finish reasons, deep-redacts nested values, and exposes all PERTURB_OPS', () => {
    expect(normalizeFinishReason('max_tokens')).toBe('length');
    expect(normalizeFinishReason('max_output_tokens')).toBe('length');
    expect(normalizeFinishReason('safety')).toBe('content_filter');
    expect(normalizeFinishReason('custom_unknown')).toBe('other');

    const redacted = redactValue({
      user: { email: 'alice@example.com', phone: '+1 555-234-5678' },
      items: ['contact bob@example.org', 42, null],
      token: 'sk-1234567890abcdef1234567890',
    });
    expect(JSON.stringify(redacted)).not.toContain('alice@example.com');
    expect(JSON.stringify(redacted)).not.toContain('bob@example.org');
    expect(JSON.stringify(redacted)).not.toContain('sk-1234567890abcdef1234567890');
    expect(redacted.items[1]).toBe(42);
    expect(redacted.items[2]).toBeNull();

    expect(PERTURB_OPS).toContain('drop_identifier');
    expect(PERTURB_OPS).toContain('inject_instruction');
    expect(PERTURB_OPS.length).toBeGreaterThanOrEqual(6);
  });
});
