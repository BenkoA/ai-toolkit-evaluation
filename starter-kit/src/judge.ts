// judge.ts: Content-addressed cached LLM-as-a-judge for `rubric` OutputAssertions,
// zero-dependency fetch transports, and human-label calibration via Cohen's kappa.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { canonicalize } from './guardrails.js';
import { fetchWithRetry, readErrorBodySnippet, writeFileAtomicSync } from './internal-io.js';
import {
  estimateLlmCostUsd,
  resolveGeminiApiKey,
  type LlmUsage,
  type ModelPricing,
} from './llm-replay.js';
import { redactValue } from './pipeline.js';
import { cohensKappa, mean, mulberry32 } from './stats.js';
import {
  checkJudgeVerbosityBias,
  type JudgeVerbosityBiasItem,
  type JudgeVerbosityBiasReport,
} from './judge-bias.js';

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

export interface CalibrationExemplar {
  itemId: string;
  rubricId: string;
  inputContext?: string;
  outputText: string;
  expectedVerdict: 'pass' | 'fail';
  rationale: string;
}

export interface RawJudgeResult {
  passed: boolean;
  score: number;
  rationale: string;
  /** Optional explicit tri-state verdict supporting an `"unknown"` escape hatch. */
  verdictStatus?: 'pass' | 'fail' | 'unknown';
  model?: string;
  usage?: LlmUsage;
  /** Margin (top1 - top2 logprob) on the verdict token when exposed by the provider. */
  logprobMargin?: number;
  /** Lowest token logprob observed across the verdict response when exposed. */
  minTokenLogprob?: number;
}

export interface JudgeVerdict {
  passed: boolean;
  score: number;
  rationale: string;
  verdictStatus?: 'pass' | 'fail' | 'unknown';
  cached: boolean;
  cacheKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  savedCostUsd: number;
  /** Margin (top1 - top2 logprob) on the verdict token when exposed by the provider. */
  logprobMargin?: number;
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
  defaults: {
    model?: string;
    promptVersion?: string;
    exemplarsHash?: string;
  } = {},
): string {
  const payload = {
    promptVersion: defaults.promptVersion ?? JUDGE_PROMPT_VERSION,
    model: input.model ?? defaults.model ?? 'judge-default',
    rubricId: input.rubricId,
    criteria: input.criteria.trim(),
    threshold: input.threshold ?? 0.7,
    outputText: input.outputText.trim(),
    inputContext: (input.inputContext ?? '').trim(),
    ...(defaults.exemplarsHash ? { exemplarsHash: defaults.exemplarsHash } : {}),
  };
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

function hashCalibrationExemplars(exemplars?: CalibrationExemplar[]): string | undefined {
  if (!exemplars || exemplars.length === 0) return undefined;
  return createHash('sha256').update(canonicalize(exemplars)).digest('hex');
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
  /** Few-shot human-calibrated exemplars injected into prompts and hashed into cache keys. */
  calibrationExemplars?: CalibrationExemplar[];
  now?: () => number;
}

export class CachedRubricJudge {
  readonly defaultModel: string;
  readonly promptVersion: string;
  readonly calibrationExemplars?: CalibrationExemplar[];
  private readonly exemplarsHash?: string;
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
    this.calibrationExemplars = opts.calibrationExemplars;
    this.exemplarsHash = hashCalibrationExemplars(opts.calibrationExemplars);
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
    writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  seed(input: RubricInput, result: RawJudgeResult): string {
    const model = result.model ?? input.model ?? this.defaultModel;
    const key = computeJudgeCacheKey(
      { ...input, model },
      { model: this.defaultModel, promptVersion: this.promptVersion, exemplarsHash: this.exemplarsHash },
    );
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
    const key = computeJudgeCacheKey(
      { ...input, model },
      { model: this.defaultModel, promptVersion: this.promptVersion, exemplarsHash: this.exemplarsHash },
    );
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
      { model: this.defaultModel, promptVersion: this.promptVersion, exemplarsHash: this.exemplarsHash },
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
    const verdictStatus = live.verdictStatus;
    const passed = verdictStatus === 'unknown' ? false : live.passed && score >= threshold;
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
      ...(verdictStatus ? { verdictStatus } : {}),
      cached: false,
      cacheKey: key,
      model: returnedModel,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: cost,
      savedCostUsd: 0,
      ...(live.logprobMargin !== undefined ? { logprobMargin: live.logprobMargin } : {}),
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
  headers?: Record<string, string>;
  maxTokens?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Request token logprobs on OpenAI-compatible endpoints to compute verdict confidence margins. */
  requestLogprobs?: boolean;
}

interface OpenAiLogprobEntry {
  token?: string;
  logprob?: number;
  top_logprobs?: Array<{ token?: string; logprob?: number }>;
}

/**
 * Extract the decisive verdict token's logprob margin (`top1 - top2`) from
 * OpenAI `choices[0].logprobs.content`. Prefers the `"true"` / `"false"` token
 * immediately following `"passed"`.
 */
export function extractOpenAiVerdictLogprobMargin(
  logprobsContent: unknown,
): { logprobMargin?: number; minTokenLogprob?: number } {
  if (!Array.isArray(logprobsContent) || logprobsContent.length === 0) return {};
  const entries = logprobsContent as OpenAiLogprobEntry[];
  let minTokenLogprob: number | undefined;
  let seenPassedKey = false;
  let verdictEntry: OpenAiLogprobEntry | undefined;
  let fallbackBoolEntry: OpenAiLogprobEntry | undefined;

  for (const entry of entries) {
    if (typeof entry.logprob === 'number' && Number.isFinite(entry.logprob)) {
      if (minTokenLogprob === undefined || entry.logprob < minTokenLogprob) {
        minTokenLogprob = entry.logprob;
      }
    }
    const tok = (entry.token ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '');
    if (tok === 'passed') {
      seenPassedKey = true;
      continue;
    }
    if (tok === 'true' || tok === 'false') {
      if (seenPassedKey && !verdictEntry) {
        verdictEntry = entry;
      } else if (!fallbackBoolEntry) {
        fallbackBoolEntry = entry;
      }
    }
  }

  const chosen = verdictEntry ?? fallbackBoolEntry;
  let logprobMargin: number | undefined;
  if (chosen && Array.isArray(chosen.top_logprobs) && chosen.top_logprobs.length >= 2) {
    const sorted = [...chosen.top_logprobs]
      .filter((t): t is { token?: string; logprob: number } => typeof t.logprob === 'number' && Number.isFinite(t.logprob))
      .sort((a, b) => b.logprob - a.logprob);
    if (sorted.length >= 2) {
      logprobMargin = Number((sorted[0]!.logprob - sorted[1]!.logprob).toFixed(4));
    }
  }

  return {
    ...(logprobMargin !== undefined ? { logprobMargin } : {}),
    ...(minTokenLogprob !== undefined ? { minTokenLogprob: Number(minTokenLogprob.toFixed(4)) } : {}),
  };
}

function isOpenAiReasoningModel(model: string): boolean {
  return /^o[134](-|$)/i.test(model) || /^gpt-5/i.test(model);
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function buildRubricJudgePrompt(
  input: RubricInput & { threshold: number },
  opts: { allowUnknown?: boolean; calibrationExemplars?: CalibrationExemplar[] } = {},
): string {
  const exemplarSection =
    opts.calibrationExemplars && opts.calibrationExemplars.length > 0
      ? [
          'Human-Calibrated Reference Examples:',
          ...opts.calibrationExemplars.map(
            (ex, idx) =>
              `Example ${idx + 1} (${ex.expectedVerdict.toUpperCase()}):\n` +
              (ex.inputContext ? `Context: ${ex.inputContext}\n` : '') +
              `Output: ${ex.outputText}\n` +
              `Verdict: ${ex.expectedVerdict} — ${ex.rationale}`,
          ),
        ].join('\n\n')
      : '';

  const schemaInstruction = opts.allowUnknown
    ? 'Respond ONLY with valid JSON matching: {"passed": boolean, "verdict": "pass" | "fail" | "unknown", "score": number (0..1), "rationale": "concise 1-sentence explanation"}. Use "verdict": "unknown" if the evidence is genuinely insufficient to decide.'
    : 'Respond ONLY with valid JSON matching: {"passed": boolean, "score": number (0..1), "rationale": "concise 1-sentence explanation"}.';

  return [
    'You are an impartial evaluation judge grading an AI agent response against a strict rubric.',
    `Rubric ID: ${input.rubricId}`,
    `Pass Threshold: ${input.threshold}`,
    `Rubric Criteria:\n${input.criteria}`,
    exemplarSection,
    input.inputContext ? `Task / Context:\n${input.inputContext}` : '',
    `Candidate Agent Output:\n${input.outputText}`,
    schemaInstruction,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function createFetchJudgeTransport(opts: FetchJudgeTransportOptions): JudgeTransport {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const hasCustomBaseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim().length > 0;
  const retryOpts = {
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
    retryBaseDelayMs: opts.retryBaseDelayMs,
  };
  return async (input) => {
    const model = opts.model ?? input.model;
    const prompt = buildRubricJudgePrompt(input);

    if (opts.provider === 'openai') {
      const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
      if (!apiKey && !hasCustomBaseUrl) {
        throw new Error('OPENAI_API_KEY is required for openai judge transport.');
      }
      const isReasoning = isOpenAiReasoningModel(model);
      const base = stripTrailingSlash(opts.baseUrl ?? 'https://api.openai.com/v1');
      const url = `${base}/chat/completions`;
      const body: Record<string, unknown> = {
        model,
        ...(!isReasoning ? { temperature: 0 } : {}),
        ...(opts.maxTokens !== undefined
          ? isReasoning
            ? { max_completion_tokens: opts.maxTokens }
            : { max_tokens: opts.maxTokens }
          : {}),
        response_format: { type: 'json_object' },
        ...(opts.requestLogprobs ? { logprobs: true, top_logprobs: 5 } : {}),
        messages: [{ role: 'user', content: prompt }],
      };
      const res = await fetchWithRetry(
        fetchFn,
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            ...(opts.headers ?? {}),
          },
          body: JSON.stringify(body),
        },
        retryOpts,
      );
      if (!res.ok) {
        const detail = await readErrorBodySnippet(res);
        throw new Error(detail ? `OpenAI judge HTTP ${res.status}: ${detail}` : `OpenAI judge HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        model?: string;
        choices?: Array<{
          message?: { content?: string };
          logprobs?: { content?: unknown };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const parsed = parseJudgeJson(data.choices?.[0]?.message?.content ?? '');
      const lp = opts.requestLogprobs
        ? extractOpenAiVerdictLogprobMargin(data.choices?.[0]?.logprobs?.content)
        : {};
      return {
        ...parsed,
        model: data.model ?? model,
        usage: {
          inputTokens: data.usage?.prompt_tokens ?? 0,
          outputTokens: data.usage?.completion_tokens ?? 0,
        },
        ...lp,
      };
    }

    if (opts.provider === 'anthropic') {
      const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for anthropic judge transport.');
      const base = stripTrailingSlash(opts.baseUrl ?? 'https://api.anthropic.com/v1');
      const url = `${base}/messages`;
      const res = await fetchWithRetry(
        fetchFn,
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            ...(opts.headers ?? {}),
          },
          body: JSON.stringify({
            model,
            max_tokens: opts.maxTokens ?? 1024,
            temperature: 0,
            messages: [{ role: 'user', content: prompt }],
          }),
        },
        retryOpts,
      );
      if (!res.ok) {
        const detail = await readErrorBodySnippet(res);
        throw new Error(
          detail ? `Anthropic judge HTTP ${res.status}: ${detail}` : `Anthropic judge HTTP ${res.status}`,
        );
      }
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

    const apiKey = resolveGeminiApiKey(opts.apiKey);
    if (!apiKey) throw new Error('GEMINI_API_KEY (or GOOGLE_API_KEY) is required for gemini judge transport.');
    const base = stripTrailingSlash(opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchWithRetry(
      fetchFn,
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
          ...(opts.headers ?? {}),
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            ...(opts.maxTokens !== undefined ? { maxOutputTokens: opts.maxTokens } : {}),
          },
        }),
      },
      retryOpts,
    );
    if (!res.ok) {
      const detail = await readErrorBodySnippet(res);
      throw new Error(detail ? `Gemini judge HTTP ${res.status}: ${detail}` : `Gemini judge HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      modelVersion?: string;
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const parsed = parseJudgeJson(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
    return {
      ...parsed,
      model: data.modelVersion ?? model,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  };
}

function extractFirstBalancedJsonObject(text: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (start !== -1) inString = true;
      continue;
    }
    if (ch === '{') {
      if (start === -1) start = i;
      depth++;
    } else if (ch === '}' && start !== -1) {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function parseJudgeJson(rawText: string): z.infer<typeof JudgeJsonSchema> {
  const trimmed = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JudgeJsonSchema.parse(JSON.parse(trimmed));
  } catch (directErr) {
    const extracted = extractFirstBalancedJsonObject(rawText);
    if (!extracted || extracted === trimmed) {
      throw directErr;
    }
    return JudgeJsonSchema.parse(JSON.parse(extracted));
  }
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

/* ------------------------------------------------------------------ */
/* Dual-QA Calibration, Hash-Gated Recalibration & HTML Labelling UI   */
/* ------------------------------------------------------------------ */

export interface QaLabellingQueueItem {
  id: string;
  caseId: string;
  category: string;
  rubricId: string;
  criteria: string;
  inputContext: string;
  outputText: string;
  recordingHash: string;
  recordingSource: 'live' | 'simulated';
  sampledAt: string;
}

export interface QaLabellingQueueFile {
  schemaVersion: 1;
  generatedAt: string;
  agentModel: string;
  targetSampleSize: number;
  items: QaLabellingQueueItem[];
}

export interface QaAnnotatorLabelEntry {
  itemId: string;
  label: 'pass' | 'fail' | 'unsure';
  note?: string;
  labelledAt: string;
}

export interface QaAnnotatorLabelFile {
  schemaVersion: 1;
  annotatorId: string;
  submittedAt: string;
  queueHash: string;
  labels: QaAnnotatorLabelEntry[];
}

export interface QaSamplingCandidate {
  id?: string;
  caseId: string;
  category?: string;
  rubricId: string;
  criteria: string;
  inputContext: string;
  outputText: string;
  recordingHash?: string;
  recordingSource: 'live' | 'simulated';
  sampledAt?: string;
}

export interface SampleOutputsOptions {
  targetCount?: number;
  seed?: number;
  agentModel?: string;
  now?: () => number;
}

/**
 * Computes a deterministic SHA-256 content hash over a QA labelling queue's items.
 */
export function computeQaQueueHash(
  queue: Pick<QaLabellingQueueFile, 'items'> | QaLabellingQueueItem[],
): string {
  const items = Array.isArray(queue) ? queue : queue.items;
  const normalized = items.map((item) => ({
    id: item.id,
    caseId: item.caseId,
    category: item.category,
    rubricId: item.rubricId,
    criteria: item.criteria.trim(),
    inputContext: item.inputContext.trim(),
    outputText: item.outputText.trim(),
    recordingHash: item.recordingHash,
    recordingSource: item.recordingSource,
  }));
  return createHash('sha256').update(canonicalize(normalized)).digest('hex');
}

/**
 * Performs deterministic, category-stratified sampling of recorded agent outputs
 * (up to `targetCount = 50`) for blind human Dual-QA annotation.
 */
export function sampleOutputsForQaLabelling(
  candidates: QaSamplingCandidate[],
  opts: SampleOutputsOptions = {},
): QaLabellingQueueFile {
  const targetCount = opts.targetCount ?? 50;
  if (targetCount < 1 || !Number.isInteger(targetCount)) {
    throw new RangeError(`targetCount must be a positive integer, got ${targetCount}`);
  }
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const rng = mulberry32(opts.seed ?? 42);

  // Deduplicate identical (caseId, rubricId, outputText/recordingHash) candidates first.
  const seen = new Set<string>();
  const buckets = new Map<string, QaLabellingQueueItem[]>();

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx]!;
    const recHash =
      c.recordingHash ??
      createHash('sha256')
        .update(canonicalize({ caseId: c.caseId, rubricId: c.rubricId, outputText: c.outputText }))
        .digest('hex')
        .slice(0, 16);
    const dedupKey = `${c.caseId}::${c.rubricId}::${recHash}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const category = (c.category ?? 'general').trim() || 'general';
    const item: QaLabellingQueueItem = {
      id: c.id ?? `qa-item-${String(idx + 1).padStart(3, '0')}-${c.caseId}`,
      caseId: c.caseId,
      category,
      rubricId: c.rubricId,
      criteria: redactValue(c.criteria),
      inputContext: redactValue(c.inputContext),
      outputText: redactValue(c.outputText),
      recordingHash: recHash,
      recordingSource: c.recordingSource,
      sampledAt: c.sampledAt ?? nowIso,
    };

    const list = buckets.get(category);
    if (list) list.push(item);
    else buckets.set(category, [item]);
  }

  const sortedCategories = [...buckets.keys()].sort();
  for (const cat of sortedCategories) {
    const arr = buckets.get(cat)!;
    // Deterministic Fisher-Yates shuffle within each category bucket.
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
  }

  const selected: QaLabellingQueueItem[] = [];
  let cursor = 0;
  while (selected.length < targetCount) {
    let addedInPass = false;
    for (const cat of sortedCategories) {
      if (selected.length >= targetCount) break;
      const arr = buckets.get(cat)!;
      if (cursor < arr.length) {
        selected.push(arr[cursor]!);
        addedInPass = true;
      }
    }
    if (!addedInPass) break;
    cursor += 1;
  }

  return {
    schemaVersion: 1,
    generatedAt: nowIso,
    agentModel: opts.agentModel ?? 'unknown',
    targetSampleSize: targetCount,
    items: selected,
  };
}

/**
 * Computes a deterministic SHA-256 hash over paired QA label files and optional adjudications
 * (excluding volatile timestamps so unchanged human labels keep a stable hash).
 */
export function computeQaLabelsHash(
  qa1: QaAnnotatorLabelFile,
  qa2: QaAnnotatorLabelFile,
  adjudicatedLabels: Record<string, boolean> = {},
): string {
  const normalizeFile = (f: QaAnnotatorLabelFile) => ({
    annotatorId: f.annotatorId.trim(),
    queueHash: f.queueHash.trim(),
    labels: [...f.labels]
      .map((l) => ({ itemId: l.itemId, label: l.label }))
      .sort((a, b) => a.itemId.localeCompare(b.itemId)),
  });
  return createHash('sha256')
    .update(
      canonicalize({
        qa1: normalizeFile(qa1),
        qa2: normalizeFile(qa2),
        adjudicatedLabels,
      }),
    )
    .digest('hex');
}

export interface JudgeCalibrationSpecParams {
  judgeModel: string;
  promptVersion?: string;
  customPrompt?: string;
  labelsHash: string;
}

/**
 * Computes the hash-gate fingerprint for judge calibration. Re-calibration (~50 judge calls)
 * is needed ONLY when `judgeModel`, `promptVersion`, `customPrompt`, or `labelsHash` changes.
 */
export function computeJudgeCalibrationSpecHash(params: JudgeCalibrationSpecParams): string {
  return createHash('sha256')
    .update(
      canonicalize({
        judgeModel: params.judgeModel.trim(),
        promptVersion: (params.promptVersion ?? JUDGE_PROMPT_VERSION).trim(),
        customPrompt: (params.customPrompt ?? '').trim(),
        labelsHash: params.labelsHash.trim(),
      }),
    )
    .digest('hex');
}

export interface DualQaDisagreement {
  id: string;
  caseId: string;
  rubricId: string;
  qa1Label: boolean;
  qa2Label: boolean;
  consensusLabel: boolean;
  adjudicated: boolean;
  judgeLabel: boolean;
  judgeScore?: number;
  judgeRationale?: string;
  qa1Note?: string;
  qa2Note?: string;
}

export interface DualQaCalibrationReport {
  specHash: string;
  recalibrated: boolean;
  qa1AnnotatorId: string;
  qa2AnnotatorId: string;
  totalQueueItems: number;
  pairedCount: number;
  unsureOrSkippedCount: number;
  consensusCount: number;
  humanAgreementRate: number;
  humanInterAnnotatorKappa: number;
  humanKappaCi95: { low: number; high: number };
  humanDisagreementIds: string[];
  /** Theoretical upper bound set by human inter-annotator kappa (`humanInterAnnotatorKappa`). */
  judgeKappaCeiling: number;
  judgeVsQa1Kappa: number;
  judgeVsQa2Kappa: number;
  meanPairwiseJudgeKappa: number;
  judgeConsensusKappa: number;
  judgeConsensusKappaCi95: { low: number; high: number };
  /** Ratio `judgeConsensusKappa / humanInterAnnotatorKappa`, or `null` if `humanInterAnnotatorKappa <= 0`. */
  ceilingAttainmentRatio: number | null;
  minHumanKappa: number;
  effectiveTargetKappa: number;
  passed: boolean;
  simulatedItemCount: number;
  liveItemCount: number;
  confusionMatrix: {
    tp: number;
    tn: number;
    fp: number;
    fn: number;
  };
  disagreements: DualQaDisagreement[];
  costSummary: {
    liveCostUsd: number;
    savedCostUsd: number;
    cachedCount: number;
    liveCount: number;
  };
  verbosityBias?: JudgeVerbosityBiasReport;
}

export interface JudgeCalibrationManifest {
  schemaVersion: 1;
  specHash: string;
  calibratedAt: string;
  judgeModel: string;
  promptVersion: string;
  report: DualQaCalibrationReport;
}

export function needsJudgeRecalibration(
  manifest: Pick<JudgeCalibrationManifest, 'specHash'> | null | undefined,
  currentSpecHash: string,
): boolean {
  if (!manifest || !manifest.specHash) return true;
  return manifest.specHash !== currentSpecHash;
}

export function buildJudgeCalibrationManifest(
  report: DualQaCalibrationReport,
  meta: { judgeModel: string; promptVersion?: string; calibratedAt?: string },
): JudgeCalibrationManifest {
  return {
    schemaVersion: 1,
    specHash: report.specHash,
    calibratedAt: meta.calibratedAt ?? new Date().toISOString(),
    judgeModel: meta.judgeModel,
    promptVersion: meta.promptVersion ?? JUDGE_PROMPT_VERSION,
    report,
  };
}

/**
 * Percentile bootstrap 95% confidence interval for Cohen's kappa using deterministic `mulberry32`.
 */
export function bootstrapKappaCi(
  a: boolean[],
  b: boolean[],
  opts: { resamples?: number; seed?: number } = {},
): { low: number; high: number } {
  if (a.length !== b.length || a.length === 0) {
    throw new RangeError('bootstrapKappaCi requires two equal non-zero length boolean arrays.');
  }
  const point = cohensKappa(a, b);
  if (a.length < 2) {
    return { low: point, high: point };
  }
  const resamples = opts.resamples ?? 1000;
  if (resamples < 10) {
    throw new RangeError(`resamples must be >= 10, got ${resamples}`);
  }
  const rng = mulberry32(opts.seed ?? 2026);
  const n = a.length;
  const draws: number[] = [];

  for (let r = 0; r < resamples; r++) {
    const subA: boolean[] = [];
    const subB: boolean[] = [];
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      subA.push(a[idx]!);
      subB.push(b[idx]!);
    }
    draws.push(cohensKappa(subA, subB));
  }

  draws.sort((x, y) => x - y);
  const loIdx = Math.max(0, Math.floor(0.025 * (draws.length - 1)));
  const hiIdx = Math.min(draws.length - 1, Math.ceil(0.975 * (draws.length - 1)));
  return {
    low: Number(Math.max(-1, draws[loIdx]!).toFixed(4)),
    high: Number(Math.min(1, draws[hiIdx]!).toFixed(4)),
  };
}

export interface DualQaCalibrateOptions {
  minHumanKappa?: number;
  targetJudgeKappa?: number;
  model?: string;
  promptVersion?: string;
  customPrompt?: string;
  threshold?: number;
  /** Optional third-party adjudication (`itemId -> pass/fail`) resolving items where QA 1 and QA 2 disagreed. */
  adjudicatedLabels?: Record<string, boolean>;
  /** Optional cached calibration manifest; skips re-running judge calls if `specHash` matches! */
  previousManifest?: JudgeCalibrationManifest | null;
  bootstrapResamples?: number;
  seed?: number;
}

export type DualQaJudgeEvaluator =
  | CachedRubricJudge
  | ((
      item: QaLabellingQueueItem,
    ) =>
      | Promise<{
          passed: boolean;
          score?: number;
          rationale?: string;
          cached?: boolean;
          costUsd?: number;
          savedCostUsd?: number;
        }>
      | {
          passed: boolean;
          score?: number;
          rationale?: string;
          cached?: boolean;
          costUsd?: number;
          savedCostUsd?: number;
        });

/**
 * Calibrates an LLM judge against two independent blind human QA annotators:
 * 1. Measures human-human agreement (`humanInterAnnotatorKappa`) to establish the true ceiling.
 * 2. Evaluates the judge against consensus (+ optionally adjudicated) labels and both individual QAs.
 * 3. Uses `specHash` gating so unchanged judge model/prompt/labels skip re-running ~50 judge calls.
 */
export async function calibrateJudgeWithDualQa(
  queue: QaLabellingQueueFile,
  qa1: QaAnnotatorLabelFile,
  qa2: QaAnnotatorLabelFile,
  judge: DualQaJudgeEvaluator,
  opts: DualQaCalibrateOptions = {},
): Promise<DualQaCalibrationReport> {
  const id1 = qa1.annotatorId.trim();
  const id2 = qa2.annotatorId.trim();
  if (!id1 || !id2) {
    throw new Error('Both QA label files must specify a non-empty annotatorId.');
  }
  if (id1.toLowerCase() === id2.toLowerCase()) {
    throw new Error(
      `Dual-QA calibration requires two independent annotators, but both files have annotatorId '${id1}'.`,
    );
  }

  const judgeModel =
    opts.model ?? (judge instanceof CachedRubricJudge ? judge.defaultModel : 'custom-judge');
  const promptVersion =
    opts.promptVersion ??
    (judge instanceof CachedRubricJudge ? judge.promptVersion : JUDGE_PROMPT_VERSION);
  const labelsHash = computeQaLabelsHash(qa1, qa2, opts.adjudicatedLabels);
  const specHash = computeJudgeCalibrationSpecHash({
    judgeModel,
    promptVersion,
    customPrompt: opts.customPrompt,
    labelsHash,
  });

  if (opts.previousManifest && !needsJudgeRecalibration(opts.previousManifest, specHash)) {
    const prev = opts.previousManifest.report;
    return {
      ...prev,
      specHash,
      recalibrated: false,
      costSummary: {
        liveCostUsd: 0,
        savedCostUsd: Number(
          (prev.costSummary.liveCostUsd + prev.costSummary.savedCostUsd).toFixed(8),
        ),
        cachedCount: prev.pairedCount,
        liveCount: 0,
      },
    };
  }

  const qa1ById = new Map(qa1.labels.map((l) => [l.itemId, l]));
  const qa2ById = new Map(qa2.labels.map((l) => [l.itemId, l]));

  interface PairedItem {
    item: QaLabellingQueueItem;
    qa1Bool: boolean;
    qa2Bool: boolean;
    qa1Note?: string;
    qa2Note?: string;
  }

  const paired: PairedItem[] = [];
  let unsureOrSkippedCount = 0;

  for (const item of queue.items) {
    const l1 = qa1ById.get(item.id);
    const l2 = qa2ById.get(item.id);
    if (!l1 || !l2 || l1.label === 'unsure' || l2.label === 'unsure') {
      unsureOrSkippedCount += 1;
      continue;
    }
    paired.push({
      item,
      qa1Bool: l1.label === 'pass',
      qa2Bool: l2.label === 'pass',
      qa1Note: l1.note,
      qa2Note: l2.note,
    });
  }

  if (paired.length === 0) {
    throw new RangeError(
      'calibrateJudgeWithDualQa requires at least 1 overlapping pass/fail item labelled by both QA 1 and QA 2.',
    );
  }

  // Step 1: Human-Human Inter-Annotator Agreement -> sets Judge Kappa Ceiling
  const qa1Bools = paired.map((p) => p.qa1Bool);
  const qa2Bools = paired.map((p) => p.qa2Bool);
  const humanAgreeCount = paired.filter((p) => p.qa1Bool === p.qa2Bool).length;
  const humanAgreementRate = humanAgreeCount / paired.length;
  const humanInterAnnotatorKappa = cohensKappa(qa1Bools, qa2Bools);
  const humanKappaCi95 = bootstrapKappaCi(qa1Bools, qa2Bools, {
    resamples: opts.bootstrapResamples,
    seed: opts.seed ?? 2026,
  });
  const humanDisagreementIds = paired
    .filter((p) => p.qa1Bool !== p.qa2Bool)
    .map((p) => p.item.id);
  const judgeKappaCeiling = humanInterAnnotatorKappa;

  // Step 2: Evaluate Judge once per paired item
  const judgeAllBools: boolean[] = [];
  const consensusHumanBools: boolean[] = [];
  const consensusJudgeBools: boolean[] = [];
  const disagreements: DualQaDisagreement[] = [];

  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  let liveCostUsd = 0;
  let savedCostUsd = 0;
  let cachedCount = 0;
  let liveCount = 0;
  const verbositySamples: JudgeVerbosityBiasItem[] = [];

  for (const p of paired) {
    const verdict =
      judge instanceof CachedRubricJudge
        ? await judge.evaluate({
            rubricId: p.item.rubricId,
            criteria: p.item.criteria,
            inputContext: p.item.inputContext,
            outputText: p.item.outputText,
            model: opts.model,
            threshold: opts.threshold,
          })
        : await judge(p.item);

    judgeAllBools.push(verdict.passed);
    if (verdict.cached) cachedCount += 1;
    else liveCount += 1;
    liveCostUsd += verdict.costUsd ?? 0;
    savedCostUsd += verdict.savedCostUsd ?? 0;

    const hasAdjudication =
      opts.adjudicatedLabels !== undefined &&
      Object.prototype.hasOwnProperty.call(opts.adjudicatedLabels, p.item.id);
    const isNaturalConsensus = p.qa1Bool === p.qa2Bool;

    if (!isNaturalConsensus && !hasAdjudication) {
      continue;
    }

    const consensusLabel = hasAdjudication
      ? Boolean(opts.adjudicatedLabels![p.item.id])
      : p.qa1Bool;
    const adjudicated = !isNaturalConsensus && hasAdjudication;

    consensusHumanBools.push(consensusLabel);
    consensusJudgeBools.push(verdict.passed);
    verbositySamples.push({
      id: p.item.id,
      outputText: p.item.outputText,
      score: verdict.score ?? (verdict.passed ? 1 : 0),
      passed: verdict.passed,
      humanPassed: consensusLabel,
    });

    if (consensusLabel && verdict.passed) tp += 1;
    else if (!consensusLabel && !verdict.passed) tn += 1;
    else if (!consensusLabel && verdict.passed) fp += 1;
    else fn += 1;

    if (verdict.passed !== consensusLabel) {
      disagreements.push({
        id: p.item.id,
        caseId: p.item.caseId,
        rubricId: p.item.rubricId,
        qa1Label: p.qa1Bool,
        qa2Label: p.qa2Bool,
        consensusLabel,
        adjudicated,
        judgeLabel: verdict.passed,
        judgeScore: verdict.score,
        judgeRationale: verdict.rationale,
        qa1Note: p.qa1Note,
        qa2Note: p.qa2Note,
      });
    }
  }

  if (consensusHumanBools.length === 0) {
    throw new RangeError(
      'calibrateJudgeWithDualQa found 0 consensus or adjudicated items between QA 1 and QA 2.',
    );
  }

  const judgeVsQa1Kappa = cohensKappa(qa1Bools, judgeAllBools);
  const judgeVsQa2Kappa = cohensKappa(qa2Bools, judgeAllBools);
  const meanPairwiseJudgeKappa = (judgeVsQa1Kappa + judgeVsQa2Kappa) / 2;
  const judgeConsensusKappa = cohensKappa(consensusHumanBools, consensusJudgeBools);
  const judgeConsensusKappaCi95 = bootstrapKappaCi(consensusHumanBools, consensusJudgeBools, {
    resamples: opts.bootstrapResamples,
    seed: (opts.seed ?? 2026) + 1,
  });

  const ceilingAttainmentRatio =
    humanInterAnnotatorKappa > 0
      ? Number((judgeConsensusKappa / humanInterAnnotatorKappa).toFixed(4))
      : null;

  const minHumanKappa = opts.minHumanKappa ?? 0.6;
  const requestedTarget = opts.targetJudgeKappa ?? 0.6;
  const effectiveTargetKappa =
    judgeKappaCeiling > 0 ? Math.min(requestedTarget, judgeKappaCeiling) : requestedTarget;

  const passed =
    humanInterAnnotatorKappa >= minHumanKappa && judgeConsensusKappa >= effectiveTargetKappa;

  const simulatedItemCount = queue.items.filter((i) => i.recordingSource === 'simulated').length;
  const liveItemCount = queue.items.filter((i) => i.recordingSource === 'live').length;

  return {
    specHash,
    recalibrated: true,
    qa1AnnotatorId: id1,
    qa2AnnotatorId: id2,
    totalQueueItems: queue.items.length,
    pairedCount: paired.length,
    unsureOrSkippedCount,
    consensusCount: consensusHumanBools.length,
    humanAgreementRate: Number(humanAgreementRate.toFixed(4)),
    humanInterAnnotatorKappa: Number(humanInterAnnotatorKappa.toFixed(4)),
    humanKappaCi95,
    humanDisagreementIds,
    judgeKappaCeiling: Number(judgeKappaCeiling.toFixed(4)),
    judgeVsQa1Kappa: Number(judgeVsQa1Kappa.toFixed(4)),
    judgeVsQa2Kappa: Number(judgeVsQa2Kappa.toFixed(4)),
    meanPairwiseJudgeKappa: Number(meanPairwiseJudgeKappa.toFixed(4)),
    judgeConsensusKappa: Number(judgeConsensusKappa.toFixed(4)),
    judgeConsensusKappaCi95,
    ceilingAttainmentRatio,
    minHumanKappa,
    effectiveTargetKappa: Number(effectiveTargetKappa.toFixed(4)),
    passed,
    simulatedItemCount,
    liveItemCount,
    confusionMatrix: { tp, tn, fp, fn },
    disagreements,
    costSummary: {
      liveCostUsd: Number(liveCostUsd.toFixed(8)),
      savedCostUsd: Number(savedCostUsd.toFixed(8)),
      cachedCount,
      liveCount,
    },
    ...(verbositySamples.length >= 2
      ? { verbosityBias: checkJudgeVerbosityBias(verbositySamples) }
      : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Few-Shot Judge Alignment from Dual-QA Overrides                     */
/* ------------------------------------------------------------------ */

export interface ExtractExemplarsOptions {
  maxExemplars?: number;
  prioritizeDisagreements?: boolean;
}

/**
 * Selects balanced consensus pass/fail exemplars from Dual-QA human labels
 * (optionally prioritizing items where the current judge disagreed with human consensus).
 */
export function extractCalibrationExemplars(
  queue: QaLabellingQueueFile,
  qa1: QaAnnotatorLabelFile,
  qa2: QaAnnotatorLabelFile,
  judgeVerdicts?: ReadonlyMap<string, boolean>,
  opts: ExtractExemplarsOptions = {},
): CalibrationExemplar[] {
  const maxExemplars = Math.max(0, opts.maxExemplars ?? 6);
  if (maxExemplars === 0) return [];
  const prioritizeDisagreements = opts.prioritizeDisagreements ?? true;

  const qa1ById = new Map(qa1.labels.map((l) => [l.itemId, l]));
  const qa2ById = new Map(qa2.labels.map((l) => [l.itemId, l]));

  interface Candidate {
    exemplar: CalibrationExemplar;
    disagreed: boolean;
    verdict: 'pass' | 'fail';
  }
  const candidates: Candidate[] = [];
  for (const item of queue.items) {
    const l1 = qa1ById.get(item.id);
    const l2 = qa2ById.get(item.id);
    if (!l1 || !l2 || l1.label === 'unsure' || l2.label === 'unsure') continue;
    if (l1.label !== l2.label) continue;
    const verdict = l1.label;
    const expectedBool = verdict === 'pass';
    const judgeBool = judgeVerdicts?.get(item.id);
    const disagreed = judgeBool !== undefined && judgeBool !== expectedBool;
    const rationale =
      l1.note?.trim() ||
      l2.note?.trim() ||
      `Human QA consensus rated this output as ${verdict}.`;
    candidates.push({
      verdict,
      disagreed,
      exemplar: {
        itemId: item.id,
        rubricId: item.rubricId,
        inputContext: item.inputContext,
        outputText: item.outputText,
        expectedVerdict: verdict,
        rationale,
      },
    });
  }

  candidates.sort((a, b) => {
    if (prioritizeDisagreements && a.disagreed !== b.disagreed) {
      return a.disagreed ? -1 : 1;
    }
    return a.exemplar.itemId.localeCompare(b.exemplar.itemId);
  });

  const passes = candidates.filter((c) => c.verdict === 'pass');
  const fails = candidates.filter((c) => c.verdict === 'fail');
  const selected: CalibrationExemplar[] = [];
  let pi = 0;
  let fi = 0;
  while (selected.length < maxExemplars && (pi < passes.length || fi < fails.length)) {
    if (pi < passes.length) {
      selected.push(passes[pi++]!.exemplar);
    }
    if (selected.length < maxExemplars && fi < fails.length) {
      selected.push(fails[fi++]!.exemplar);
    }
  }
  return selected;
}

export interface AlignJudgeFromDualQaOptions {
  holdoutFraction?: number;
  maxExemplars?: number;
  seed?: number;
}

export interface DualQaAlignmentReport {
  exemplars: CalibrationExemplar[];
  beforeKappa: number;
  afterKappa: number;
  kappaDelta: number;
  trainCount: number;
  holdoutCount: number;
  improved: boolean;
}

/**
 * Closes the Dual-QA calibration loop: deterministically splits consensus items into
 * train/holdout, extracts few-shot exemplars from train (prioritizing judge disagreements),
 * and evaluates holdout Cohen's kappa before vs after exemplar injection.
 */
export async function alignJudgeFromDualQa(
  queue: QaLabellingQueueFile,
  qa1: QaAnnotatorLabelFile,
  qa2: QaAnnotatorLabelFile,
  createJudgeWithExemplars: (exemplars: CalibrationExemplar[]) => DualQaJudgeEvaluator,
  opts: AlignJudgeFromDualQaOptions = {},
): Promise<DualQaAlignmentReport> {
  const holdoutFraction = Math.min(0.8, Math.max(0.1, opts.holdoutFraction ?? 0.4));
  const maxExemplars = opts.maxExemplars ?? 6;
  const rng = mulberry32(opts.seed ?? 2026);

  const qa1ById = new Map(qa1.labels.map((l) => [l.itemId, l]));
  const qa2ById = new Map(qa2.labels.map((l) => [l.itemId, l]));

  const consensusItems: Array<{ item: QaLabellingQueueItem; verdict: boolean }> = [];
  for (const item of queue.items) {
    const l1 = qa1ById.get(item.id);
    const l2 = qa2ById.get(item.id);
    if (!l1 || !l2 || l1.label === 'unsure' || l2.label === 'unsure') continue;
    if (l1.label !== l2.label) continue;
    consensusItems.push({ item, verdict: l1.label === 'pass' });
  }

  if (consensusItems.length < 2) {
    throw new RangeError('alignJudgeFromDualQa requires at least 2 consensus-labelled items.');
  }

  const shuffled = [...consensusItems].sort(() => rng() - 0.5);
  const holdoutCount = Math.max(1, Math.min(shuffled.length - 1, Math.round(shuffled.length * holdoutFraction)));
  const holdout = shuffled.slice(0, holdoutCount);
  const train = shuffled.slice(holdoutCount);

  const evalSet = async (
    judge: DualQaJudgeEvaluator,
    items: Array<{ item: QaLabellingQueueItem; verdict: boolean }>,
  ): Promise<{ preds: boolean[]; map: Map<string, boolean> }> => {
    const preds: boolean[] = [];
    const map = new Map<string, boolean>();
    for (const entry of items) {
      const res =
        judge instanceof CachedRubricJudge
          ? await judge.evaluate({
              rubricId: entry.item.rubricId,
              criteria: entry.item.criteria,
              outputText: entry.item.outputText,
              inputContext: entry.item.inputContext,
            })
          : await judge(entry.item);
      preds.push(res.passed);
      map.set(entry.item.id, res.passed);
    }
    return { preds, map };
  };

  const baselineJudge = createJudgeWithExemplars([]);
  const beforeHoldout = await evalSet(baselineJudge, holdout);
  const beforeTrain = await evalSet(baselineJudge, train);
  const holdoutTruth = holdout.map((h) => h.verdict);
  const beforeKappa = cohensKappa(holdoutTruth, beforeHoldout.preds);

  const trainQueue: QaLabellingQueueFile = {
    ...queue,
    items: train.map((t) => t.item),
  };
  const exemplars = extractCalibrationExemplars(trainQueue, qa1, qa2, beforeTrain.map, {
    maxExemplars,
    prioritizeDisagreements: true,
  });

  const alignedJudge = createJudgeWithExemplars(exemplars);
  const afterHoldout = await evalSet(alignedJudge, holdout);
  const afterKappa = cohensKappa(holdoutTruth, afterHoldout.preds);
  const kappaDelta = Number((afterKappa - beforeKappa).toFixed(4));

  return {
    exemplars,
    beforeKappa: Number(beforeKappa.toFixed(4)),
    afterKappa: Number(afterKappa.toFixed(4)),
    kappaDelta,
    trainCount: train.length,
    holdoutCount: holdout.length,
    improved: afterKappa > beforeKappa,
  };
}

export * from './judge-bias.js';
