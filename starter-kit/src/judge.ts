// judge.ts: Content-addressed cached LLM-as-a-judge for `rubric` OutputAssertions,
// zero-dependency fetch transports, and human-label calibration via Cohen's kappa.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { canonicalize } from './guardrails.js';
import { estimateLlmCostUsd, type LlmUsage, type ModelPricing } from './llm-replay.js';
import { redactValue } from './pipeline.js';
import { cohensKappa } from './stats.js';

export const JUDGE_PROMPT_VERSION = 'rubric-v1';

export interface RubricInput {
  rubricId: string;
  criteria: string;
  outputText: string;
  inputContext?: string;
  /** Minimum score in [0, 1] required to pass when the judge returns a continuous score (default 0.7). */
  threshold?: number;
  model?: string;
}

export interface RawJudgeResult {
  passed: boolean;
  score: number;
  rationale: string;
  model?: string;
  usage?: LlmUsage;
}

export interface JudgeVerdict {
  passed: boolean;
  score: number;
  rationale: string;
  cached: boolean;
  cacheKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  savedCostUsd: number;
}

export interface JudgeCacheEntry {
  key: string;
  recordedAt: string;
  rubricId: string;
  model: string;
  passed: boolean;
  score: number;
  rationale: string;
  usage: LlmUsage;
  estimatedCostUsd: number;
}

export interface JudgeCacheFile {
  schemaVersion: 1;
  promptVersion: string;
  entries: Record<string, JudgeCacheEntry>;
}

export type JudgeTransport = (input: RubricInput & { model: string; threshold: number }) => Promise<RawJudgeResult>;

export function computeJudgeCacheKey(
  input: RubricInput,
  defaults: { model?: string; promptVersion?: string } = {},
): string {
  const payload = {
    promptVersion: defaults.promptVersion ?? JUDGE_PROMPT_VERSION,
    model: input.model ?? defaults.model ?? 'judge-default',
    rubricId: input.rubricId,
    criteria: input.criteria.trim(),
    threshold: input.threshold ?? 0.7,
    outputText: input.outputText.trim(),
    inputContext: (input.inputContext ?? '').trim(),
  };
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

export interface JudgeCacheStats {
  hits: number;
  misses: number;
  liveCostUsd: number;
  savedCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

export interface CachedRubricJudgeOptions {
  model?: string;
  promptVersion?: string;
  cachePath?: string;
  transport?: JudgeTransport;
  /** Strict replay mode throws on cache miss instead of calling live transport (default: false when transport is given, true otherwise). */
  strictReplay?: boolean;
  redactBeforeSave?: boolean;
  autoSave?: boolean;
  pricingOverrides?: Record<string, ModelPricing>;
  now?: () => number;
}

export class CachedRubricJudge {
  readonly defaultModel: string;
  readonly promptVersion: string;
  private readonly cachePath?: string;
  private readonly transport?: JudgeTransport;
  private readonly strictReplay: boolean;
  private readonly redactBeforeSave: boolean;
  private readonly autoSave: boolean;
  private readonly pricingOverrides?: Record<string, ModelPricing>;
  private readonly now: () => number;
  private readonly entries = new Map<string, JudgeCacheEntry>();
  private readonly statsState: JudgeCacheStats = {
    hits: 0,
    misses: 0,
    liveCostUsd: 0,
    savedCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
  };

  constructor(opts: CachedRubricJudgeOptions = {}) {
    this.defaultModel = opts.model ?? 'gpt-4.1-mini';
    this.promptVersion = opts.promptVersion ?? JUDGE_PROMPT_VERSION;
    this.cachePath = opts.cachePath;
    this.transport = opts.transport;
    this.strictReplay = opts.strictReplay ?? opts.transport === undefined;
    this.redactBeforeSave = opts.redactBeforeSave ?? true;
    this.autoSave = opts.autoSave ?? true;
    this.pricingOverrides = opts.pricingOverrides;
    this.now = opts.now ?? Date.now;

    if (this.cachePath && existsSync(this.cachePath)) {
      this.loadFromFile(this.cachePath);
    }
  }

  loadFromFile(filePath: string): void {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as JudgeCacheFile;
    for (const [k, v] of Object.entries(parsed.entries ?? {})) {
      this.entries.set(k, v);
    }
  }

  saveToFile(filePath = this.cachePath): void {
    if (!filePath) throw new Error('No cachePath configured for CachedRubricJudge.saveToFile().');
    mkdirSync(dirname(filePath), { recursive: true });
    const sorted: Record<string, JudgeCacheEntry> = {};
    for (const k of [...this.entries.keys()].sort()) {
      const item = this.entries.get(k);
      if (item) sorted[k] = item;
    }
    const payload: JudgeCacheFile = {
      schemaVersion: 1,
      promptVersion: this.promptVersion,
      entries: sorted,
    };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  seed(input: RubricInput, result: RawJudgeResult): string {
    const model = result.model ?? input.model ?? this.defaultModel;
    const key = computeJudgeCacheKey({ ...input, model }, { model: this.defaultModel, promptVersion: this.promptVersion });
    const usage = result.usage ?? { inputTokens: 180, outputTokens: 35 };
    const rationale = this.redactBeforeSave ? redactValue(result.rationale) : result.rationale;
    const cost = estimateLlmCostUsd(model, usage, this.pricingOverrides);
    this.entries.set(key, {
      key,
      recordedAt: new Date(this.now()).toISOString(),
      rubricId: input.rubricId,
      model,
      passed: result.passed,
      score: result.score,
      rationale,
      usage,
      estimatedCostUsd: cost,
    });
    return key;
  }

  size(): number {
    return this.entries.size;
  }

  stats(): JudgeCacheStats {
    return { ...this.statsState };
  }

  /** Synchronous cache lookup for deterministic $0 PR runs inside synchronous assertion harnesses. */
  evaluateSync(input: RubricInput): JudgeVerdict | undefined {
    const model = input.model ?? this.defaultModel;
    const key = computeJudgeCacheKey({ ...input, model }, { model: this.defaultModel, promptVersion: this.promptVersion });
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.recordHit(hit);
    return this.toCachedVerdict(hit);
  }

  async evaluate(input: RubricInput): Promise<JudgeVerdict> {
    const model = input.model ?? this.defaultModel;
    const threshold = input.threshold ?? 0.7;
    const key = computeJudgeCacheKey(
      { ...input, model, threshold },
      { model: this.defaultModel, promptVersion: this.promptVersion },
    );
    const hit = this.entries.get(key);
    if (hit) {
      this.recordHit(hit);
      return this.toCachedVerdict(hit);
    }

    if (this.strictReplay || !this.transport) {
      throw new Error(
        `Rubric judge cache miss for '${input.rubricId}' (model=${model}, key=${key.slice(0, 12)}...). Provide a live JudgeTransport or seed the judge cassette.`,
      );
    }

    const live = await this.transport({ ...input, model, threshold });
    const usage = live.usage ?? { inputTokens: 180, outputTokens: 35 };
    const returnedModel = live.model ?? model;
    const score = Math.max(0, Math.min(1, live.score));
    const passed = live.passed && score >= threshold;
    const rationale = this.redactBeforeSave ? redactValue(live.rationale) : live.rationale;
    const cost = estimateLlmCostUsd(returnedModel, usage, this.pricingOverrides);

    this.statsState.misses += 1;
    this.statsState.liveCostUsd = Number((this.statsState.liveCostUsd + cost).toFixed(8));
    this.statsState.totalInputTokens += usage.inputTokens;
    this.statsState.totalOutputTokens += usage.outputTokens;

    this.entries.set(key, {
      key,
      recordedAt: new Date(this.now()).toISOString(),
      rubricId: input.rubricId,
      model: returnedModel,
      passed,
      score,
      rationale,
      usage,
      estimatedCostUsd: cost,
    });

    if (this.autoSave && this.cachePath) {
      this.saveToFile(this.cachePath);
    }

    return {
      passed,
      score,
      rationale,
      cached: false,
      cacheKey: key,
      model: returnedModel,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: cost,
      savedCostUsd: 0,
    };
  }

  private recordHit(hit: JudgeCacheEntry): void {
    this.statsState.hits += 1;
    this.statsState.savedCostUsd = Number((this.statsState.savedCostUsd + hit.estimatedCostUsd).toFixed(8));
    this.statsState.totalInputTokens += hit.usage.inputTokens;
    this.statsState.totalOutputTokens += hit.usage.outputTokens;
  }

  private toCachedVerdict(hit: JudgeCacheEntry): JudgeVerdict {
    return {
      passed: hit.passed,
      score: hit.score,
      rationale: hit.rationale,
      cached: true,
      cacheKey: hit.key,
      model: hit.model,
      inputTokens: hit.usage.inputTokens,
      outputTokens: hit.usage.outputTokens,
      costUsd: 0,
      savedCostUsd: hit.estimatedCostUsd,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Zero-dependency HTTP Judge Transport (OpenAI / Anthropic / Gemini)  */
/* ------------------------------------------------------------------ */

const JudgeJsonSchema = z.object({
  passed: z.boolean(),
  score: z.number().min(0).max(1),
  rationale: z.string().min(1),
});

export interface FetchJudgeTransportOptions {
  provider: 'openai' | 'anthropic' | 'gemini';
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function buildRubricJudgePrompt(input: RubricInput & { threshold: number }): string {
  return [
    'You are an impartial evaluation judge grading an AI agent response against a strict rubric.',
    `Rubric ID: ${input.rubricId}`,
    `Pass Threshold: ${input.threshold}`,
    `Rubric Criteria:\n${input.criteria}`,
    input.inputContext ? `Task / Context:\n${input.inputContext}` : '',
    `Candidate Agent Output:\n${input.outputText}`,
    'Respond ONLY with valid JSON matching: {"passed": boolean, "score": number (0..1), "rationale": "concise 1-sentence explanation"}.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function createFetchJudgeTransport(opts: FetchJudgeTransportOptions): JudgeTransport {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  return async (input) => {
    const model = opts.model ?? input.model;
    const prompt = buildRubricJudgePrompt(input);

    if (opts.provider === 'openai') {
      const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error('OPENAI_API_KEY is required for openai judge transport.');
      const url = `${opts.baseUrl ?? 'https://api.openai.com/v1'}/chat/completions`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!res.ok) throw new Error(`OpenAI judge HTTP ${res.status}`);
      const data = (await res.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const parsed = parseJudgeJson(data.choices?.[0]?.message?.content ?? '');
      return {
        ...parsed,
        model: data.model ?? model,
        usage: {
          inputTokens: data.usage?.prompt_tokens ?? 0,
          outputTokens: data.usage?.completion_tokens ?? 0,
        },
      };
    }

    if (opts.provider === 'anthropic') {
      const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for anthropic judge transport.');
      const url = `${opts.baseUrl ?? 'https://api.anthropic.com/v1'}/messages`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 256,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!res.ok) throw new Error(`Anthropic judge HTTP ${res.status}`);
      const data = (await res.json()) as {
        model?: string;
        content?: Array<{ text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const parsed = parseJudgeJson(data.content?.[0]?.text ?? '');
      return {
        ...parsed,
        model: data.model ?? model,
        usage: {
          inputTokens: data.usage?.input_tokens ?? 0,
          outputTokens: data.usage?.output_tokens ?? 0,
        },
      };
    }

    const apiKey = opts.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY is required for gemini judge transport.');
    const base = opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      }),
    });
    if (!res.ok) throw new Error(`Gemini judge HTTP ${res.status}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const parsed = parseJudgeJson(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
    return {
      ...parsed,
      model,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  };
}

function parseJudgeJson(rawText: string): z.infer<typeof JudgeJsonSchema> {
  const trimmed = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JudgeJsonSchema.parse(JSON.parse(trimmed));
}

/* ------------------------------------------------------------------ */
/* Judge Calibration vs Human Labels (Cohen's kappa >= 0.6)            */
/* ------------------------------------------------------------------ */

export interface JudgeCalibrationExample {
  id: string;
  rubricId: string;
  criteria: string;
  inputContext: string;
  outputText: string;
  humanLabel: boolean;
  annotatorNote?: string;
}

export interface JudgeDisagreement {
  id: string;
  humanLabel: boolean;
  judgeLabel: boolean;
  judgeScore?: number;
  judgeRationale?: string;
  annotatorNote?: string;
}

export interface JudgeCalibrationReport {
  totalExamples: number;
  kappa: number;
  minKappa: number;
  passed: boolean;
  agreementRate: number;
  confusionMatrix: {
    tp: number;
    tn: number;
    fp: number;
    fn: number;
  };
  disagreements: JudgeDisagreement[];
  costSummary: {
    liveCostUsd: number;
    savedCostUsd: number;
    cachedCount: number;
    liveCount: number;
  };
}

export interface CalibrateJudgeOptions {
  minKappa?: number;
  model?: string;
  threshold?: number;
}

export async function calibrateJudge(
  examples: JudgeCalibrationExample[],
  judge: CachedRubricJudge | ((ex: JudgeCalibrationExample) => Promise<{ passed: boolean; score?: number; rationale?: string; cached?: boolean; costUsd?: number; savedCostUsd?: number }> | { passed: boolean; score?: number; rationale?: string; cached?: boolean; costUsd?: number; savedCostUsd?: number }),
  opts: CalibrateJudgeOptions = {},
): Promise<JudgeCalibrationReport> {
  if (examples.length === 0) {
    throw new RangeError('calibrateJudge requires at least 1 human-labeled example.');
  }
  const minKappa = opts.minKappa ?? 0.6;
  const humanLabels: boolean[] = [];
  const judgeLabels: boolean[] = [];
  const disagreements: JudgeDisagreement[] = [];

  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  let liveCostUsd = 0;
  let savedCostUsd = 0;
  let cachedCount = 0;
  let liveCount = 0;

  for (const ex of examples) {
    const verdict =
      judge instanceof CachedRubricJudge
        ? await judge.evaluate({
            rubricId: ex.rubricId,
            criteria: ex.criteria,
            inputContext: ex.inputContext,
            outputText: ex.outputText,
            model: opts.model,
            threshold: opts.threshold,
          })
        : await judge(ex);

    humanLabels.push(ex.humanLabel);
    judgeLabels.push(verdict.passed);

    if (ex.humanLabel && verdict.passed) tp += 1;
    else if (!ex.humanLabel && !verdict.passed) tn += 1;
    else if (!ex.humanLabel && verdict.passed) fp += 1;
    else fn += 1;

    if (verdict.passed !== ex.humanLabel) {
      disagreements.push({
        id: ex.id,
        humanLabel: ex.humanLabel,
        judgeLabel: verdict.passed,
        judgeScore: verdict.score,
        judgeRationale: verdict.rationale,
        annotatorNote: ex.annotatorNote,
      });
    }

    if (verdict.cached) cachedCount += 1;
    else liveCount += 1;
    liveCostUsd += verdict.costUsd ?? 0;
    savedCostUsd += verdict.savedCostUsd ?? 0;
  }

  const kappa = cohensKappa(humanLabels, judgeLabels);
  const agreementRate = (tp + tn) / examples.length;

  return {
    totalExamples: examples.length,
    kappa,
    minKappa,
    passed: kappa >= minKappa,
    agreementRate,
    confusionMatrix: { tp, tn, fp, fn },
    disagreements,
    costSummary: {
      liveCostUsd: Number(liveCostUsd.toFixed(8)),
      savedCostUsd: Number(savedCostUsd.toFixed(8)),
      cachedCount,
      liveCount,
    },
  };
}
