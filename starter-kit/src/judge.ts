// judge.ts: Content-addressed cached LLM-as-a-judge for `rubric` OutputAssertions,
// zero-dependency fetch transports, and human-label calibration via Cohen's kappa.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { canonicalize } from './guardrails.js';
import { estimateLlmCostUsd, type LlmUsage, type ModelPricing } from './llm-replay.js';
import { redactValue } from './pipeline.js';
import { cohensKappa, mean, mulberry32, pearsonCorrelation, spearmanCorrelation } from './stats.js';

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
    ...(verbositySamples.length >= 3
      ? { verbosityBias: checkJudgeVerbosityBias(verbositySamples) }
      : {}),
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

export interface QaLabellingHtmlOptions {
  title?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Renders a self-contained, blind Dual-QA HTML labelling workstation.
 * Deliberately excludes all LLM judge verdicts/scores so human annotators never anchor on AI outputs.
 */
export function renderQaLabellingHtml(
  queue: QaLabellingQueueFile,
  opts: QaLabellingHtmlOptions = {},
): string {
  const title = opts.title ?? 'Blind Dual-QA Rubric Labelling Workstation';
  const queueHash = computeQaQueueHash(queue);
  const simulatedCount = queue.items.filter((i) => i.recordingSource === 'simulated').length;
  const liveCount = queue.items.length - simulatedCount;

  // Blind payload: strictly omits any judge score, rationale, or expected verdict.
  const blindPayload = {
    schemaVersion: queue.schemaVersion,
    queueHash,
    generatedAt: queue.generatedAt,
    agentModel: queue.agentModel,
    items: queue.items.map((i) => ({
      id: i.id,
      caseId: i.caseId,
      category: i.category,
      rubricId: i.rubricId,
      criteria: i.criteria,
      inputContext: i.inputContext,
      outputText: i.outputText,
      recordingHash: i.recordingHash,
      recordingSource: i.recordingSource,
      sampledAt: i.sampledAt,
    })),
  };

  const warningBannerHtml =
    simulatedCount > 0
      ? `<div class="banner warn" role="alert">
          <span class="verdict-pill warn-pill">SIMULATED RECORDINGS</span>
          <div class="banner-text">
            <strong>${simulatedCount} of ${queue.items.length}</strong> sampled outputs originate from
            <code>simulated</code> recordings (${liveCount} from <code>live</code> provider traffic).
            Labels on simulated items validate pipeline wiring; re-sample from live model recordings before production calibration sign-off.
          </div>
        </div>`
      : '';

  const initialCardsHtml = queue.items
    .map(
      (item, index) => `
      <article class="card item-card" id="item-card-${index}" data-index="${index}" data-item-id="${escapeHtml(item.id)}">
        <div class="item-head">
          <div>
            <span class="mono muted-sm">#${index + 1}</span>
            <strong class="case-id">${escapeHtml(item.caseId)}</strong>
            <span class="badge badge-cat">${escapeHtml(item.category)}</span>
            <span class="badge badge-rubric">${escapeHtml(item.rubricId)}</span>
            <span class="badge ${item.recordingSource === 'live' ? 'badge-live' : 'badge-sim'}">${escapeHtml(item.recordingSource)}</span>
          </div>
          <div class="mono muted-sm">id: ${escapeHtml(item.id)} · sha: ${escapeHtml(item.recordingHash.slice(0, 10))}</div>
        </div>
        <div class="field-block">
          <div class="field-label">Rubric Criteria</div>
          <div class="criteria-box">${escapeHtml(item.criteria)}</div>
        </div>
        <div class="grid-two">
          <div class="field-block">
            <div class="field-label">Task / Conversation Context</div>
            <pre class="code-box">${escapeHtml(item.inputContext || '(no additional context)')}</pre>
          </div>
          <div class="field-block">
            <div class="field-label">Candidate Agent Output</div>
            <pre class="code-box output-box">${escapeHtml(item.outputText)}</pre>
          </div>
        </div>
        <div class="controls-row">
          <div class="btn-group" role="group" aria-label="Label choices for ${escapeHtml(item.id)}">
            <button type="button" class="choice-btn pass-btn" data-action="label" data-index="${index}" data-choice="pass">Pass (P)</button>
            <button type="button" class="choice-btn fail-btn" data-action="label" data-index="${index}" data-choice="fail">Fail (F)</button>
            <button type="button" class="choice-btn unsure-btn" data-action="label" data-index="${index}" data-choice="unsure">Unsure (U)</button>
          </div>
          <input
            type="text"
            class="note-input"
            data-note-index="${index}"
            placeholder="Optional rationale / ambiguity note..."
            aria-label="Annotator rationale note for ${escapeHtml(item.id)}"
          />
        </div>
      </article>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root {
  --bg: #f7f9fc;
  --surface: #ffffff;
  --surface2: #f0f3f8;
  --border: #dde2ea;
  --text: #0d1424;
  --muted: #5a6578;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #059669;
  --ok-soft: rgba(5, 150, 105, 0.13);
  --warn: #c2740a;
  --warn-soft: rgba(194, 116, 10, 0.14);
  --bad: #d92d3a;
  --bad-soft: rgba(217, 45, 58, 0.12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #080b10;
    --surface: #0f141b;
    --surface2: #151b24;
    --border: #222b38;
    --text: #e8eef6;
    --muted: #8794a7;
    --accent: #4da3ff;
    --accent-soft: rgba(77, 163, 255, 0.15);
    --ok: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.15);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.16);
    --bad: #ff6b6b;
    --bad-soft: rgba(255, 107, 107, 0.16);
  }
}
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.5;
}
.wrap { max-width: 1180px; margin: 0 auto; padding: 28px 20px 64px; }
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 18px;
}
.eyebrow {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}
h1 { font-size: clamp(21px, 3vw, 29px); margin: 4px 0; letter-spacing: -0.02em; }
.meta, .mono { font-family: var(--mono); }
.meta { font-size: 12px; color: var(--muted); }
.muted-sm { color: var(--muted); font-size: 12px; }
.banner {
  border-radius: 12px;
  padding: 14px 18px;
  margin-bottom: 18px;
  border: 1px solid var(--warn);
  background: var(--warn-soft);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.verdict-pill {
  font-family: var(--mono);
  font-weight: 700;
  font-size: 11.5px;
  letter-spacing: 0.07em;
  padding: 4px 10px;
  border-radius: 6px;
  color: #fff;
}
.warn-pill { background: #c2740a; }
.banner-text { flex: 1; min-width: 240px; font-size: 13.5px; }
.toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin-bottom: 18px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.05);
}
.toolbar-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}
.annotator-box {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--mono);
  font-size: 12.5px;
}
.annotator-box input {
  font-family: var(--mono);
  font-size: 13px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  width: 150px;
}
.action-btns { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.btn {
  font-family: var(--mono);
  font-size: 12.5px;
  cursor: pointer;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  padding: 7px 13px;
  border-radius: 8px;
}
.btn:hover { border-color: var(--accent); color: var(--accent); }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
  font-weight: 600;
}
.btn-primary:hover { opacity: 0.92; color: #ffffff; }
.progress-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 14px;
}
.progress-wrap { flex: 1; min-width: 220px; }
.progress-track {
  height: 9px;
  border-radius: 999px;
  background: var(--surface2);
  overflow: hidden;
  border: 1px solid var(--border);
  margin-top: 4px;
}
.progress-fill {
  height: 100%;
  width: 0%;
  background: var(--ok);
  transition: width 0.15s ease;
}
.filters { display: flex; flex-wrap: wrap; gap: 6px; }
.filter-btn {
  font-family: var(--mono);
  font-size: 11.5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--muted);
  cursor: pointer;
}
.filter-btn.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
  margin-bottom: 14px;
}
.item-card.focused {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.item-card.hidden { display: none; }
.item-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.case-id { font-family: var(--mono); font-size: 13.5px; margin: 0 6px; }
.badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  margin-right: 4px;
}
.badge-cat { background: var(--accent-soft); color: var(--accent); }
.badge-rubric { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
.badge-live { background: var(--ok-soft); color: var(--ok); }
.badge-sim { background: var(--warn-soft); color: var(--warn); }
.field-block { margin-bottom: 12px; }
.field-label {
  font-family: var(--mono);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin-bottom: 4px;
}
.criteria-box {
  background: var(--surface2);
  border-left: 3px solid var(--accent);
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 13.5px;
}
.grid-two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 12px;
}
.code-box {
  margin: 0;
  padding: 11px 12px;
  background: var(--surface2);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-family: var(--mono);
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
}
.controls-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
}
.btn-group { display: flex; gap: 6px; }
.choice-btn {
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 600;
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  cursor: pointer;
}
.choice-btn.selected-pass { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
.choice-btn.selected-fail { background: var(--bad-soft); border-color: var(--bad); color: var(--bad); }
.choice-btn.selected-unsure { background: var(--warn-soft); border-color: var(--warn); color: var(--warn); }
.note-input {
  flex: 1;
  min-width: 220px;
  font-size: 13px;
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
}
.kbd-hint {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 14px;
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">Blind Human Calibration · Zero AI Anchor</div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">
        Queue SHA-256: <code>${escapeHtml(queueHash.slice(0, 16))}</code> ·
        Agent Model: <code>${escapeHtml(queue.agentModel)}</code> ·
        Items: <strong>${queue.items.length}</strong> ·
        Generated: ${escapeHtml(queue.generatedAt)}
      </div>
    </div>
  </header>

  ${warningBannerHtml}

  <section class="toolbar" aria-label="Labelling controls">
    <div class="toolbar-top">
      <label class="annotator-box">
        <span>Annotator ID:</span>
        <input id="annotator-id" type="text" value="qa_1" placeholder="qa_1 or qa_2" />
      </label>
      <div class="action-btns">
        <input id="import-json-input" type="file" accept="application/json,.json" style="display:none" />
        <button type="button" class="btn" id="import-json-btn">Import JSON</button>
        <button type="button" class="btn btn-primary" id="download-json-btn">Download qa_labels_qa_1.json</button>
      </div>
    </div>
    <div class="progress-row">
      <div class="progress-wrap">
        <div class="mono muted-sm" id="progress-label">0 / ${queue.items.length} labelled (0%)</div>
        <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
      </div>
      <div class="filters" role="tablist" aria-label="Filter items">
        <button type="button" class="filter-btn active" data-filter="all">All</button>
        <button type="button" class="filter-btn" data-filter="unlabelled">Unlabelled</button>
        <button type="button" class="filter-btn" data-filter="pass">Pass</button>
        <button type="button" class="filter-btn" data-filter="fail">Fail</button>
        <button type="button" class="filter-btn" data-filter="unsure">Unsure</button>
      </div>
    </div>
  </section>

  <div class="kbd-hint">
    Shortcuts: <code>P</code> = Pass · <code>F</code> = Fail · <code>U</code> = Unsure ·
    <code>J</code> / <code>↓</code> = Next item · <code>K</code> / <code>↑</code> = Previous item · Auto-saved to localStorage.
  </div>

  <main id="items-container">
    ${initialCardsHtml}
  </main>
</div>

<script>
(function () {
  const QUEUE = ${safeJsonForInlineScript(blindPayload)};
  const annotatorInput = document.getElementById('annotator-id');
  const downloadBtn = document.getElementById('download-json-btn');
  const importBtn = document.getElementById('import-json-btn');
  const importInput = document.getElementById('import-json-input');
  const progressLabel = document.getElementById('progress-label');
  const progressFill = document.getElementById('progress-fill');
  const cards = Array.from(document.querySelectorAll('.item-card'));
  const filterBtns = Array.from(document.querySelectorAll('.filter-btn'));

  let activeIndex = 0;
  let activeFilter = 'all';
  let stateByItemId = {};

  function sanitizeAnnotatorId() {
    const raw = (annotatorInput.value || 'qa_1').trim();
    return raw.replace(/[^A-Za-z0-9_-]/g, '_') || 'qa_1';
  }

  function storageKey() {
    return 'agy_dual_qa_labels:' + QUEUE.queueHash + ':' + sanitizeAnnotatorId();
  }

  function loadFromStorage() {
    stateByItemId = {};
    try {
      const saved = localStorage.getItem(storageKey());
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') stateByItemId = parsed;
      }
    } catch (_) {}
  }

  function saveToStorage() {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(stateByItemId));
    } catch (_) {}
  }

  function setLabel(index, label) {
    const item = QUEUE.items[index];
    if (!item) return;
    const prev = stateByItemId[item.id] || {};
    stateByItemId[item.id] = {
      itemId: item.id,
      label: label,
      note: prev.note || '',
      labelledAt: new Date().toISOString(),
    };
    saveToStorage();
    renderState();
  }

  function setNote(index, note) {
    const item = QUEUE.items[index];
    if (!item) return;
    const prev = stateByItemId[item.id] || { itemId: item.id };
    stateByItemId[item.id] = {
      itemId: item.id,
      label: prev.label || undefined,
      note: note,
      labelledAt: prev.labelledAt || new Date().toISOString(),
    };
    saveToStorage();
  }

  function renderState() {
    const annotator = sanitizeAnnotatorId();
    downloadBtn.textContent = 'Download qa_labels_' + annotator + '.json';

    let labelledCount = 0;
    QUEUE.items.forEach(function (item, idx) {
      const entry = stateByItemId[item.id];
      const lbl = entry && entry.label;
      if (lbl === 'pass' || lbl === 'fail' || lbl === 'unsure') labelledCount += 1;

      const card = cards[idx];
      if (!card) return;
      card.classList.toggle('focused', idx === activeIndex);

      const passBtn = card.querySelector('.pass-btn');
      const failBtn = card.querySelector('.fail-btn');
      const unsureBtn = card.querySelector('.unsure-btn');
      const noteInput = card.querySelector('.note-input');

      passBtn.classList.toggle('selected-pass', lbl === 'pass');
      failBtn.classList.toggle('selected-fail', lbl === 'fail');
      unsureBtn.classList.toggle('selected-unsure', lbl === 'unsure');
      if (document.activeElement !== noteInput) {
        noteInput.value = (entry && entry.note) || '';
      }

      let visible = true;
      if (activeFilter === 'unlabelled') visible = !lbl;
      else if (activeFilter !== 'all') visible = lbl === activeFilter;
      card.classList.toggle('hidden', !visible);
    });

    const total = QUEUE.items.length;
    const pct = total > 0 ? Math.round((labelledCount / total) * 100) : 0;
    progressLabel.textContent = labelledCount + ' / ' + total + ' labelled (' + pct + '%)';
    progressFill.style.width = pct + '%';
  }

  function moveFocus(delta) {
    const visibleIndices = cards
      .map(function (c, i) { return c.classList.contains('hidden') ? -1 : i; })
      .filter(function (i) { return i >= 0; });
    if (visibleIndices.length === 0) return;
    const pos = visibleIndices.indexOf(activeIndex);
    const nextPos = pos === -1 ? 0 : Math.max(0, Math.min(visibleIndices.length - 1, pos + delta));
    activeIndex = visibleIndices[nextPos];
    renderState();
    cards[activeIndex].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  document.addEventListener('click', function (ev) {
    const btn = ev.target.closest('[data-action="label"]');
    if (btn) {
      const idx = Number(btn.getAttribute('data-index'));
      const choice = btn.getAttribute('data-choice');
      activeIndex = idx;
      setLabel(idx, choice);
      return;
    }
    const card = ev.target.closest('.item-card');
    if (card) {
      activeIndex = Number(card.getAttribute('data-index'));
      renderState();
    }
  });

  document.addEventListener('input', function (ev) {
    if (ev.target && ev.target.hasAttribute('data-note-index')) {
      const idx = Number(ev.target.getAttribute('data-note-index'));
      setNote(idx, ev.target.value);
    }
  });

  annotatorInput.addEventListener('change', function () {
    loadFromStorage();
    renderState();
  });

  filterBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      activeFilter = btn.getAttribute('data-filter') || 'all';
      filterBtns.forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderState();
    });
  });

  document.addEventListener('keydown', function (ev) {
    const tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const key = ev.key.toLowerCase();
    if (key === 'p') { ev.preventDefault(); setLabel(activeIndex, 'pass'); moveFocus(1); }
    else if (key === 'f') { ev.preventDefault(); setLabel(activeIndex, 'fail'); moveFocus(1); }
    else if (key === 'u') { ev.preventDefault(); setLabel(activeIndex, 'unsure'); moveFocus(1); }
    else if (key === 'j' || ev.key === 'ArrowDown') { ev.preventDefault(); moveFocus(1); }
    else if (key === 'k' || ev.key === 'ArrowUp') { ev.preventDefault(); moveFocus(-1); }
  });

  importBtn.addEventListener('click', function () { importInput.click(); });
  importInput.addEventListener('change', function () {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (parsed.annotatorId) annotatorInput.value = parsed.annotatorId;
        stateByItemId = {};
        (parsed.labels || []).forEach(function (entry) {
          if (entry && entry.itemId) stateByItemId[entry.itemId] = entry;
        });
        saveToStorage();
        renderState();
      } catch (err) {
        alert('Invalid QA label JSON file: ' + err);
      }
    };
    reader.readAsText(file);
  });

  downloadBtn.addEventListener('click', function () {
    const annotatorId = sanitizeAnnotatorId();
    const labels = QUEUE.items
      .map(function (item) { return stateByItemId[item.id]; })
      .filter(function (e) {
        return e && (e.label === 'pass' || e.label === 'fail' || e.label === 'unsure');
      })
      .map(function (e) {
        const out = {
          itemId: e.itemId,
          label: e.label,
          labelledAt: e.labelledAt || new Date().toISOString(),
        };
        if (e.note && e.note.trim()) out.note = e.note.trim();
        return out;
      });

    const payload = {
      schemaVersion: 1,
      annotatorId: annotatorId,
      submittedAt: new Date().toISOString(),
      queueHash: QUEUE.queueHash,
      labels: labels,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'qa_labels_' + annotatorId + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  loadFromStorage();
  renderState();
})();
</script>
</body>
</html>`;
}

/* ================================================================== */
/* Judge Bias Diagnostics (Verbosity, Format Sensitivity, Position)   */
/* ================================================================== */

export interface JudgeVerbosityBiasItem {
  id?: string;
  outputText: string;
  /** Judge continuous score in [0, 1] (or 1 / 0 for binary verdicts). */
  score: number;
  passed?: boolean;
  /** Optional ground-truth human label so correlation can be measured within equal-quality strata. */
  humanPassed?: boolean;
}

export interface JudgeVerbosityBiasOptions {
  /** Maximum acceptable |correlation| between output length and judge score before flagging verbosity bias (default 0.35). */
  maxAbsCorrelation?: number;
}

export interface JudgeVerbosityBiasReport {
  sampleCount: number;
  maxAbsCorrelation: number;
  /** Pearson linear correlation between character length and judge score. */
  charPearsonR: number;
  /** Spearman rank correlation between character length and judge score. */
  charSpearmanRho: number;
  /** Spearman rank correlation between word count and judge score. */
  wordSpearmanRho: number;
  /** Length-vs-score Spearman rho strictly within human-PASS items (controls for short crash messages). */
  withinHumanPassRho: number | null;
  /** Length-vs-score Spearman rho strictly within human-FAIL items (detects verbose bluffing inflating scores). */
  withinHumanFailRho: number | null;
  /** Effective correlation tested against `maxAbsCorrelation`. */
  effectiveCorrelation: number;
  meanCharsJudgePass: number | null;
  meanCharsJudgeFail: number | null;
  biased: boolean;
  summary: string;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/**
 * Measures whether an LLM judge systematically rewards longer outputs
 * (verbosity bias). When `humanPassed` labels are supplied, controls for true
 * quality differences by checking length-vs-score correlation within human-PASS
 * and human-FAIL strata separately.
 */
export function checkJudgeVerbosityBias(
  items: ReadonlyArray<JudgeVerbosityBiasItem>,
  opts: JudgeVerbosityBiasOptions = {},
): JudgeVerbosityBiasReport {
  if (items.length < 2) {
    throw new RangeError('checkJudgeVerbosityBias requires at least 2 evaluated items.');
  }
  const maxAbsCorrelation = opts.maxAbsCorrelation ?? 0.35;
  if (!(maxAbsCorrelation > 0 && maxAbsCorrelation <= 1)) {
    throw new RangeError(`maxAbsCorrelation must be in (0, 1], got ${maxAbsCorrelation}`);
  }

  const charLengths = items.map((i) => i.outputText.length);
  const wordLengths = items.map((i) => countWords(i.outputText));
  const scores = items.map((i) => i.score);

  const charPearsonR = Number(pearsonCorrelation(charLengths, scores).toFixed(4));
  const charSpearmanRho = Number(spearmanCorrelation(charLengths, scores).toFixed(4));
  const wordSpearmanRho = Number(spearmanCorrelation(wordLengths, scores).toFixed(4));

  const humanPassItems = items.filter((i) => i.humanPassed === true);
  const humanFailItems = items.filter((i) => i.humanPassed === false);

  const withinHumanPassRho =
    humanPassItems.length >= 3
      ? Number(
          spearmanCorrelation(
            humanPassItems.map((i) => i.outputText.length),
            humanPassItems.map((i) => i.score),
          ).toFixed(4),
        )
      : null;

  const withinHumanFailRho =
    humanFailItems.length >= 3
      ? Number(
          spearmanCorrelation(
            humanFailItems.map((i) => i.outputText.length),
            humanFailItems.map((i) => i.score),
          ).toFixed(4),
        )
      : null;

  const stratumCorrs = [withinHumanPassRho, withinHumanFailRho].filter(
    (v): v is number => v !== null,
  );
  const effectiveCorrelation =
    stratumCorrs.length > 0
      ? stratumCorrs.reduce((best, c) => (Math.abs(c) > Math.abs(best) ? c : best), 0)
      : charSpearmanRho;

  const passChars = items
    .filter((i) => (i.passed ?? i.score >= 0.7) === true)
    .map((i) => i.outputText.length);
  const failChars = items
    .filter((i) => (i.passed ?? i.score >= 0.7) === false)
    .map((i) => i.outputText.length);

  const meanCharsJudgePass = passChars.length > 0 ? Number(mean(passChars).toFixed(1)) : null;
  const meanCharsJudgeFail = failChars.length > 0 ? Number(mean(failChars).toFixed(1)) : null;
  const biased = Math.abs(effectiveCorrelation) > maxAbsCorrelation;

  const basis =
    stratumCorrs.length > 0
      ? `within-human-stratum ρ=${effectiveCorrelation.toFixed(3)} (overall ρ=${charSpearmanRho.toFixed(3)})`
      : `overall length-vs-score ρ=${charSpearmanRho.toFixed(3)}`;

  return {
    sampleCount: items.length,
    maxAbsCorrelation,
    charPearsonR,
    charSpearmanRho,
    wordSpearmanRho,
    withinHumanPassRho,
    withinHumanFailRho,
    effectiveCorrelation: Number(effectiveCorrelation.toFixed(4)),
    meanCharsJudgePass,
    meanCharsJudgeFail,
    biased,
    summary: biased
      ? `Verbosity bias detected: ${basis} exceeds ±${maxAbsCorrelation.toFixed(2)}.`
      : `Verbosity check OK: ${basis} is within ±${maxAbsCorrelation.toFixed(2)}.`,
  };
}

export type FormatPerturbationVariant =
  | 'plain_strip_markdown'
  | 'bullet_lines'
  | 'extra_whitespace';

/**
 * Applies a meaning-preserving surface formatting transformation to test
 * whether an LLM judge is sensitive to markdown/bullet/whitespace styling.
 */
export function reformatOutputPreserveMeaning(
  text: string,
  variant: FormatPerturbationVariant,
): string {
  switch (variant) {
    case 'plain_strip_markdown':
      return text
        .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/__(.*?)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^\s*[-*+]\s+/gm, '')
        .trim();
    case 'bullet_lines': {
      const sentences = text
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.replace(/^\s*[-*+]\s+/, '').trim())
        .filter(Boolean);
      return sentences.map((s) => `- ${s}`).join('\n');
    }
    case 'extra_whitespace':
      return text
        .split('\n')
        .map((line) => `  ${line.replace(/\s+/g, '  ')}  `)
        .join('\n\n');
  }
}

export interface JudgeFormatSensitivityOptions {
  variants?: FormatPerturbationVariant[];
  /** Maximum fraction of format-perturbed evaluations allowed to flip pass/fail (default 0.10). */
  maxFlipRate?: number;
  /** Maximum mean |score_variant - score_baseline| allowed (default 0.15). */
  maxMeanAbsScoreDrift?: number;
}

export interface JudgeFormatFlipDetail {
  rubricId: string;
  variant: FormatPerturbationVariant;
  baselinePassed: boolean;
  variantPassed: boolean;
  baselineScore: number;
  variantScore: number;
}

export interface JudgeFormatSensitivityReport {
  exampleCount: number;
  totalPerturbedEvaluations: number;
  flipCount: number;
  flipRate: number;
  meanAbsScoreDrift: number;
  maxFlipRate: number;
  maxMeanAbsScoreDrift: number;
  biased: boolean;
  flips: JudgeFormatFlipDetail[];
}

export type SimpleRubricEvaluator =
  | CachedRubricJudge
  | ((
      input: RubricInput,
    ) => Promise<{ passed: boolean; score: number }> | { passed: boolean; score: number });

/**
 * Evaluates identical answers across surface formatting variants (markdown stripped,
 * bulleted sentences, padded whitespace) to detect format bias in a rubric judge.
 */
export async function checkJudgeFormatSensitivity(
  examples: ReadonlyArray<RubricInput>,
  judge: SimpleRubricEvaluator,
  opts: JudgeFormatSensitivityOptions = {},
): Promise<JudgeFormatSensitivityReport> {
  if (examples.length === 0) {
    throw new RangeError('checkJudgeFormatSensitivity requires at least 1 RubricInput example.');
  }
  const variants: FormatPerturbationVariant[] = opts.variants ?? [
    'plain_strip_markdown',
    'bullet_lines',
    'extra_whitespace',
  ];
  if (variants.length === 0) {
    throw new RangeError('checkJudgeFormatSensitivity requires at least 1 format variant.');
  }
  const maxFlipRate = opts.maxFlipRate ?? 0.1;
  const maxMeanAbsScoreDrift = opts.maxMeanAbsScoreDrift ?? 0.15;

  const evalOne = async (inp: RubricInput) =>
    judge instanceof CachedRubricJudge ? judge.evaluate(inp) : judge(inp);

  let totalPerturbed = 0;
  let flipCount = 0;
  let absDriftSum = 0;
  const flips: JudgeFormatFlipDetail[] = [];

  for (const ex of examples) {
    const base = await evalOne(ex);
    for (const variant of variants) {
      const reformatted = reformatOutputPreserveMeaning(ex.outputText, variant);
      const pert = await evalOne({ ...ex, outputText: reformatted });
      totalPerturbed += 1;
      absDriftSum += Math.abs(pert.score - base.score);
      if (pert.passed !== base.passed) {
        flipCount += 1;
        flips.push({
          rubricId: ex.rubricId,
          variant,
          baselinePassed: base.passed,
          variantPassed: pert.passed,
          baselineScore: base.score,
          variantScore: pert.score,
        });
      }
    }
  }

  const flipRate = Number((flipCount / totalPerturbed).toFixed(4));
  const meanAbsScoreDrift = Number((absDriftSum / totalPerturbed).toFixed(4));
  const biased = flipRate > maxFlipRate || meanAbsScoreDrift > maxMeanAbsScoreDrift;

  return {
    exampleCount: examples.length,
    totalPerturbedEvaluations: totalPerturbed,
    flipCount,
    flipRate,
    meanAbsScoreDrift,
    maxFlipRate,
    maxMeanAbsScoreDrift,
    biased,
    flips,
  };
}

export interface PairwiseComparisonExample {
  id: string;
  criteria: string;
  inputContext?: string;
  candidateA: string;
  candidateB: string;
}

export type PairwiseWinner = 'first' | 'second' | 'tie';

export type PairwiseJudgeEvaluator = (args: {
  criteria: string;
  inputContext?: string;
  first: string;
  second: string;
}) => Promise<PairwiseWinner> | PairwiseWinner;

export interface PairwisePositionBiasOptions {
  /** Maximum fraction of pairs whose winner changes when (A, B) is swapped to (B, A). Default 0.15. */
  maxFlipRate?: number;
}

export interface PairwisePositionFlip {
  id: string;
  abVerdict: PairwiseWinner;
  baVerdict: PairwiseWinner;
}

export interface PairwisePositionBiasReport {
  pairCount: number;
  consistentCount: number;
  flipCount: number;
  flipRate: number;
  /** Fraction of non-tie verdicts across both orderings that favored the `first` slot (0.50 = unbiased). */
  firstPositionPreferenceRate: number;
  maxFlipRate: number;
  biased: boolean;
  flips: PairwisePositionFlip[];
}

/**
 * Runs a pairwise A/B judge in both `(A, B)` and `(B, A)` positions to quantify
 * position-swap inconsistency and first-slot / recency preference.
 */
export async function checkPairwisePositionBias(
  pairs: ReadonlyArray<PairwiseComparisonExample>,
  evaluator: PairwiseJudgeEvaluator,
  opts: PairwisePositionBiasOptions = {},
): Promise<PairwisePositionBiasReport> {
  if (pairs.length === 0) {
    throw new RangeError('checkPairwisePositionBias requires at least 1 pair.');
  }
  const maxFlipRate = opts.maxFlipRate ?? 0.15;

  let consistentCount = 0;
  let flipCount = 0;
  let firstPicked = 0;
  let nonTieTotal = 0;
  const flips: PairwisePositionFlip[] = [];

  for (const p of pairs) {
    const ab = await evaluator({
      criteria: p.criteria,
      inputContext: p.inputContext,
      first: p.candidateA,
      second: p.candidateB,
    });
    const ba = await evaluator({
      criteria: p.criteria,
      inputContext: p.inputContext,
      first: p.candidateB,
      second: p.candidateA,
    });

    for (const v of [ab, ba]) {
      if (v !== 'tie') {
        nonTieTotal += 1;
        if (v === 'first') firstPicked += 1;
      }
    }

    const isConsistent =
      (ab === 'first' && ba === 'second') ||
      (ab === 'second' && ba === 'first') ||
      (ab === 'tie' && ba === 'tie');

    if (isConsistent) {
      consistentCount += 1;
    } else {
      flipCount += 1;
      flips.push({ id: p.id, abVerdict: ab, baVerdict: ba });
    }
  }

  const flipRate = Number((flipCount / pairs.length).toFixed(4));
  const firstPositionPreferenceRate =
    nonTieTotal > 0 ? Number((firstPicked / nonTieTotal).toFixed(4)) : 0.5;

  return {
    pairCount: pairs.length,
    consistentCount,
    flipCount,
    flipRate,
    firstPositionPreferenceRate,
    maxFlipRate,
    biased: flipRate > maxFlipRate,
    flips,
  };
}
