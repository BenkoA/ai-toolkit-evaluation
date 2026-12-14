// llm-replay.ts: Content-addressed LLM call recording, replay, and token/USD cost estimation.
// Enables $0 deterministic PR CI while recording live model responses on demand.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalize } from './guardrails.js';
import type { TraceRecorder } from './harness.js';
import { redactValue } from './pipeline.js';
import type { FinishReason } from './schemas.js';

export type LlmReplayMode = 'replay' | 'auto' | 'record' | 'passthrough';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface LlmRequest {
  model: string;
  messages: LlmMessage[];
  system?: string;
  tools?: unknown[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
  extraParams?: Record<string, unknown>;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export interface LlmResponse {
  model: string;
  outputText: string;
  finishReason?: FinishReason;
  requestedToolCallIds?: string[];
  usage: LlmUsage;
  latencyMs?: number;
  raw?: unknown;
}

export interface LlmCassetteEntry {
  key: string;
  recordedAt: string;
  requestSummary: {
    model: string;
    temperature: number;
    messageCount: number;
    promptPreview: string;
  };
  response: LlmResponse;
  estimatedCostUsd: number;
}

export interface LlmCassetteFile {
  schemaVersion: 1;
  entries: Record<string, LlmCassetteEntry>;
}

export interface ModelPricing {
  /** USD per 1,000,000 input tokens */
  inputPerMillionUsd: number;
  /** USD per 1,000,000 output tokens */
  outputPerMillionUsd: number;
  /** Optional USD per 1,000,000 cached input tokens */
  cachedInputPerMillionUsd?: number;
}

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  'gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 1.25 },
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.075 },
  'gpt-4.1': { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.5 },
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.1 },
  'o3-mini': { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cachedInputPerMillionUsd: 0.55 },
  'claude-sonnet-4-5': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 },
  'claude-3-5-sonnet': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 },
  'claude-3-5-haiku': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0, cachedInputPerMillionUsd: 0.08 },
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.31 },
  'gemini-2.5-flash': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.0375 },
};

const FALLBACK_PRICING: ModelPricing = {
  inputPerMillionUsd: 1.0,
  outputPerMillionUsd: 4.0,
  cachedInputPerMillionUsd: 0.25,
};

export function estimateLlmCostUsd(
  model: string,
  usage: LlmUsage,
  pricingOverrides?: Record<string, ModelPricing>,
): number {
  const table = pricingOverrides ? { ...DEFAULT_MODEL_PRICING, ...pricingOverrides } : DEFAULT_MODEL_PRICING;
  const normalized = model.toLowerCase();
  let pricing = table[model] ?? table[normalized];
  if (!pricing) {
    const prefixMatch = Object.keys(table)
      .sort((a, b) => b.length - a.length)
      .find((k) => normalized.startsWith(k.toLowerCase()));
    pricing = prefixMatch ? table[prefixMatch] : FALLBACK_PRICING;
  }

  const cached = Math.max(0, Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0));
  const uncachedInput = Math.max(0, usage.inputTokens - cached);
  const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd * 0.5;
  const cost =
    (uncachedInput / 1_000_000) * pricing.inputPerMillionUsd +
    (cached / 1_000_000) * cachedRate +
    (Math.max(0, usage.outputTokens) / 1_000_000) * pricing.outputPerMillionUsd;
  return Number(cost.toFixed(8));
}

/** Deterministic SHA-256 cache key over canonicalized prompt, model, tools, and sampling parameters. */
export function computeLlmCacheKey(req: LlmRequest): string {
  const payload = {
    model: req.model,
    system: req.system ?? '',
    messages: req.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.name ? { name: m.name } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    })),
    tools: req.tools ?? [],
    temperature: req.temperature ?? 0,
    maxTokens: req.maxTokens ?? null,
    responseFormat: req.responseFormat ?? 'text',
    extraParams: req.extraParams ?? {},
  };
  return createHash('sha256').update(canonicalize(payload)).digest('hex');
}

export class LlmReplayMissError extends Error {
  readonly cacheKey: string;
  readonly model: string;
  constructor(cacheKey: string, model: string, preview: string) {
    super(
      `LLM cassette miss in strict 'replay' mode for model '${model}' (key=${cacheKey.slice(0, 12)}..., preview="${preview}"). Re-run in 'auto' or 'record' mode to populate the cassette.`,
    );
    this.name = 'LlmReplayMissError';
    this.cacheKey = cacheKey;
    this.model = model;
  }
}

export type LlmTransport = (req: LlmRequest) => Promise<LlmResponse>;

export interface ReplayStats {
  hits: number;
  misses: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  liveCostUsd: number;
  savedCostUsd: number;
}

export interface LlmCassetteOptions {
  mode?: LlmReplayMode;
  filePath?: string;
  transport?: LlmTransport;
  /** Redacts PII and secrets before storing or persisting entries (default: true). */
  redactBeforeSave?: boolean;
  /** Auto-persist to `filePath` whenever a new entry is recorded (default: true). */
  autoSave?: boolean;
  pricingOverrides?: Record<string, ModelPricing>;
  recorder?: TraceRecorder;
  now?: () => number;
}

export interface LlmCallResult {
  response: LlmResponse;
  cached: boolean;
  cacheKey: string;
  costUsd: number;
  savedCostUsd: number;
}

export class LlmCassette {
  private readonly mode: LlmReplayMode;
  private readonly filePath?: string;
  private readonly transport?: LlmTransport;
  private readonly redactBeforeSave: boolean;
  private readonly autoSave: boolean;
  private readonly pricingOverrides?: Record<string, ModelPricing>;
  private readonly recorder?: TraceRecorder;
  private readonly now: () => number;
  private readonly entries = new Map<string, LlmCassetteEntry>();
  private readonly statsState: ReplayStats = {
    hits: 0,
    misses: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    liveCostUsd: 0,
    savedCostUsd: 0,
  };

  constructor(opts: LlmCassetteOptions = {}) {
    this.mode = opts.mode ?? 'replay';
    this.filePath = opts.filePath;
    this.transport = opts.transport;
    this.redactBeforeSave = opts.redactBeforeSave ?? true;
    this.autoSave = opts.autoSave ?? true;
    this.pricingOverrides = opts.pricingOverrides;
    this.recorder = opts.recorder;
    this.now = opts.now ?? Date.now;

    if (this.filePath && existsSync(this.filePath)) {
      this.loadFromFile(this.filePath);
    }
  }

  loadFromFile(filePath: string): void {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as LlmCassetteFile;
    for (const [k, entry] of Object.entries(raw.entries ?? {})) {
      this.entries.set(k, entry);
    }
  }

  saveToFile(filePath = this.filePath): void {
    if (!filePath) throw new Error('No filePath configured for LlmCassette.saveToFile().');
    mkdirSync(dirname(filePath), { recursive: true });
    const sortedEntries: Record<string, LlmCassetteEntry> = {};
    for (const key of [...this.entries.keys()].sort()) {
      const item = this.entries.get(key);
      if (item) sortedEntries[key] = item;
    }
    const payload: LlmCassetteFile = { schemaVersion: 1, entries: sortedEntries };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  seed(req: LlmRequest, response: LlmResponse): string {
    const key = computeLlmCacheKey(req);
    const storedResponse = this.redactBeforeSave ? redactValue(response) : response;
    const cost = estimateLlmCostUsd(storedResponse.model, storedResponse.usage, this.pricingOverrides);
    const previewRaw = req.messages.map((m) => m.content).join(' ').slice(0, 80);
    const preview = this.redactBeforeSave ? redactValue(previewRaw) : previewRaw;
    this.entries.set(key, {
      key,
      recordedAt: new Date(this.now()).toISOString(),
      requestSummary: {
        model: req.model,
        temperature: req.temperature ?? 0,
        messageCount: req.messages.length,
        promptPreview: preview,
      },
      response: storedResponse,
      estimatedCostUsd: cost,
    });
    return key;
  }

  size(): number {
    return this.entries.size;
  }

  stats(): ReplayStats {
    return { ...this.statsState };
  }

  async complete(req: LlmRequest): Promise<LlmCallResult> {
    const key = computeLlmCacheKey(req);
    const hit = this.entries.get(key);

    if ((this.mode === 'replay' || this.mode === 'auto') && hit) {
      this.statsState.hits += 1;
      this.statsState.totalInputTokens += hit.response.usage.inputTokens;
      this.statsState.totalOutputTokens += hit.response.usage.outputTokens;
      this.statsState.savedCostUsd = Number((this.statsState.savedCostUsd + hit.estimatedCostUsd).toFixed(8));
      this.recordTurn(req.model, hit.response, 0);
      return {
        response: hit.response,
        cached: true,
        cacheKey: key,
        costUsd: 0,
        savedCostUsd: hit.estimatedCostUsd,
      };
    }

    if (this.mode === 'replay') {
      const preview = req.messages.map((m) => m.content).join(' ').slice(0, 60);
      throw new LlmReplayMissError(key, req.model, preview);
    }

    if (!this.transport) {
      throw new Error(`LlmCassette mode '${this.mode}' requires a live transport function on cache miss.`);
    }

    const liveResp = await this.transport(req);
    const storedResponse = this.redactBeforeSave ? redactValue(liveResp) : liveResp;
    const cost = estimateLlmCostUsd(storedResponse.model, storedResponse.usage, this.pricingOverrides);

    this.statsState.misses += 1;
    this.statsState.totalInputTokens += storedResponse.usage.inputTokens;
    this.statsState.totalOutputTokens += storedResponse.usage.outputTokens;
    this.statsState.liveCostUsd = Number((this.statsState.liveCostUsd + cost).toFixed(8));

    if (this.mode === 'auto' || this.mode === 'record') {
      this.seed(req, storedResponse);
      if (this.autoSave && this.filePath) {
        this.saveToFile(this.filePath);
      }
    }

    this.recordTurn(req.model, storedResponse, cost);
    return {
      response: storedResponse,
      cached: false,
      cacheKey: key,
      costUsd: cost,
      savedCostUsd: 0,
    };
  }

  private recordTurn(requestedModel: string, res: LlmResponse, costUsd: number): void {
    if (!this.recorder) return;
    this.recorder.modelTurn({
      requestedModel,
      returnedModel: res.model,
      outputText: res.outputText,
      finishReason: res.finishReason ?? 'stop',
      requestedToolCallIds: res.requestedToolCallIds ?? [],
      usage: {
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        ...(res.usage.cachedInputTokens !== undefined ? { cachedTokens: res.usage.cachedInputTokens } : {}),
      },
      costUsd,
      latencyMs: res.latencyMs ?? 1,
    });
  }
}
