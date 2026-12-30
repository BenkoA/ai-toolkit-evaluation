// llm-replay.ts: Content-addressed LLM call recording, replay, and token/USD cost estimation.
// Enables $0 deterministic PR CI while recording live model responses on demand.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { canonicalize } from './guardrails.js';
import type { TraceRecorder } from './harness.js';
import { fetchWithRetry, readErrorBodySnippet, writeFileAtomicSync } from './internal-io.js';
import { runMutationSuite, type MutationScenario, type MutationSuiteReport } from './mutations.js';
import { redactValue } from './pipeline.js';
import type { FinishReason } from './schemas.js';

export type LlmReplayMode = 'replay' | 'auto' | 'record' | 'passthrough';

export type LlmEntrySource = 'live' | 'simulated';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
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
  toolCalls?: LlmToolCall[];
  usage: LlmUsage;
  latencyMs?: number;
  contextTrimmed?: boolean;
  raw?: unknown;
}

export interface LlmCassetteEntry {
  key: string;
  recordedAt: string;
  source?: LlmEntrySource;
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
  'o3': { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.5 },
  'o3-mini': { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cachedInputPerMillionUsd: 0.55 },
  'o4-mini': { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4, cachedInputPerMillionUsd: 0.275 },
  'claude-sonnet-4-5': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 },
  'claude-haiku-4-5': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0, cachedInputPerMillionUsd: 0.08 },
  'claude-3-5-sonnet': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 0.3 },
  'claude-3-5-haiku': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0, cachedInputPerMillionUsd: 0.08 },
  // PLACEHOLDER pricing — replace with published rates
  'gemini-4-carbon': { inputPerMillionUsd: 1.5, outputPerMillionUsd: 8.0, cachedInputPerMillionUsd: 0.375 },
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0, cachedInputPerMillionUsd: 0.31 },
  'gemini-2.5-flash': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.0375 },
  'gemini-2.5-flash-lite': { inputPerMillionUsd: 0.075, outputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.01875 },
};

/** Model IDs in `DEFAULT_MODEL_PRICING` whose rates are unpublished placeholders. */
export const PLACEHOLDER_PRICING_MODELS: ReadonlySet<string> = new Set(['gemini-4-carbon']);

/** Returns true when `model` uses unpublished placeholder pricing in `DEFAULT_MODEL_PRICING`. */
export function isPlaceholderPricingModel(model: string): boolean {
  const normalized = normalizeModelId(model);
  return PLACEHOLDER_PRICING_MODELS.has(normalized);
}

const FALLBACK_PRICING: ModelPricing = {
  inputPerMillionUsd: 1.0,
  outputPerMillionUsd: 4.0,
  cachedInputPerMillionUsd: 0.25,
};

/** Resolve a Gemini API key from explicit option, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`. */
export function resolveGeminiApiKey(explicit?: string): string | undefined {
  return explicit ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
}

/**
 * Normalizes human-friendly display names or resource paths into canonical API model IDs
 * (e.g. `'Gemini 4 Carbon'` -> `'gemini-4-carbon'`, `'models/gemini-2.5-pro'` -> `'gemini-2.5-pro'`)
 * while preserving standard hyphenated/versioned model IDs unchanged.
 */
export function normalizeModelId(model: string): string {
  return model
    .trim()
    .replace(/^models\//i, '')
    .toLowerCase()
    .replace(/\s+/g, '-');
}

export function estimateLlmCostUsd(
  model: string,
  usage: LlmUsage,
  pricingOverrides?: Record<string, ModelPricing>,
): number {
  const table = pricingOverrides ? { ...DEFAULT_MODEL_PRICING, ...pricingOverrides } : DEFAULT_MODEL_PRICING;
  const lowered = model.trim().toLowerCase();
  const normalized = normalizeModelId(model);
  let pricing = table[model] ?? table[lowered] ?? table[normalized];
  if (!pricing) {
    const prefixMatch = Object.keys(table)
      .sort((a, b) => b.length - a.length)
      .find((k) => {
        const nk = normalizeModelId(k);
        return lowered.startsWith(k.toLowerCase()) || normalized.startsWith(nk);
      });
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
      ...(m.toolCalls && m.toolCalls.length > 0 ? { toolCalls: m.toolCalls } : {}),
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
  /** Default provenance label recorded on new entries (default: 'live'). */
  defaultSource?: LlmEntrySource;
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
  private readonly defaultSource: LlmEntrySource;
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
    this.defaultSource = opts.defaultSource ?? 'live';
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
    const sortedEntries: Record<string, LlmCassetteEntry> = {};
    for (const key of [...this.entries.keys()].sort()) {
      const item = this.entries.get(key);
      if (item) sortedEntries[key] = item;
    }
    const payload: LlmCassetteFile = { schemaVersion: 1, entries: sortedEntries };
    writeFileAtomicSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  seed(req: LlmRequest, response: LlmResponse, opts?: { source?: LlmEntrySource }): string {
    const key = computeLlmCacheKey(req);
    const storedResponse = this.redactBeforeSave ? redactValue(response) : response;
    const cost = estimateLlmCostUsd(storedResponse.model, storedResponse.usage, this.pricingOverrides);
    const previewRaw = req.messages.map((m) => m.content).join(' ').slice(0, 80);
    const preview = this.redactBeforeSave ? redactValue(previewRaw) : previewRaw;
    this.entries.set(key, {
      key,
      recordedAt: new Date(this.now()).toISOString(),
      source: opts?.source ?? this.defaultSource,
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

  isSimulatedEntry(key: string): boolean {
    return this.entries.get(key)?.source === 'simulated';
  }

  hasSimulatedEntries(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.source === 'simulated') return true;
    }
    return false;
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
    const toolCallIds = res.requestedToolCallIds ?? res.toolCalls?.map((tc) => tc.id) ?? [];
    this.recorder.modelTurn({
      requestedModel,
      returnedModel: res.model,
      outputText: res.outputText,
      finishReason: res.finishReason ?? (toolCallIds.length > 0 ? 'tool_use' : 'stop'),
      requestedToolCallIds: toolCallIds,
      usage: {
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        ...(res.usage.cachedInputTokens !== undefined ? { cachedTokens: res.usage.cachedInputTokens } : {}),
      },
      costUsd,
      latencyMs: res.latencyMs ?? 1,
      ...(res.contextTrimmed !== undefined ? { contextTrimmed: res.contextTrimmed } : {}),
    });
  }
}

/* ------------------------------------------------------------------ */
/* Zero-dependency HTTP tool-calling provider adapters                 */
/* ------------------------------------------------------------------ */

export interface ProviderAdapterOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

function isOpenAiReasoningModel(model: string): boolean {
  return /^o[134](-|$)/i.test(model) || /^gpt-5/i.test(model);
}

function isToolDefinition(value: unknown): value is LlmToolDefinition {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<LlmToolDefinition>;
  return typeof candidate.name === 'string' && typeof candidate.parameters === 'object' && candidate.parameters !== null;
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw };
    }
  }
  return {};
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Zero-dependency OpenAI `/chat/completions` transport supporting tool definitions,
 * assistant `tool_calls`, and `tool` result messages.
 */
export function createOpenAiAgentTransport(opts: ProviderAdapterOptions = {}): LlmTransport {
  const hasCustomBaseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim().length > 0;
  const baseUrl = stripTrailingSlash(opts.baseUrl ?? 'https://api.openai.com/v1');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const retryOpts = {
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
    retryBaseDelayMs: opts.retryBaseDelayMs,
  };

  return async (req: LlmRequest): Promise<LlmResponse> => {
    const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey && !hasCustomBaseUrl) {
      throw new Error('OpenAI transport requires opts.apiKey or OPENAI_API_KEY environment variable.');
    }
    const model = normalizeModelId(req.model || opts.model || 'gpt-4.1-mini');
    const isReasoning = isOpenAiReasoningModel(model);
    const started = performance.now();

    const messages: Array<Record<string, unknown>> = [];
    if (req.system && req.system.trim().length > 0) {
      messages.push({ role: 'system', content: req.system });
    }

    for (const m of req.messages) {
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            },
          })),
        });
      } else if (m.role === 'tool') {
        messages.push({
          role: 'tool',
          content: m.content,
          tool_call_id: m.toolCallId ?? m.name ?? 'call_0',
        });
      } else {
        messages.push({
          role: m.role,
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        });
      }
    }

    const tools =
      req.tools && req.tools.length > 0
        ? req.tools.map((t) =>
            isToolDefinition(t)
              ? {
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.parameters,
                  },
                }
              : t,
          )
        : undefined;

    const body: Record<string, unknown> = {
      model,
      messages,
      ...(tools ? { tools } : {}),
      ...(!isReasoning && req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined
        ? isReasoning
          ? { max_completion_tokens: req.maxTokens }
          : { max_tokens: req.maxTokens }
        : {}),
      ...(req.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
      ...(req.extraParams ?? {}),
    };

    const res = await fetchWithRetry(
      fetchFn,
      `${baseUrl}/chat/completions`,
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
      const errBody = await readErrorBodySnippet(res, 300);
      throw new Error(`OpenAI /chat/completions HTTP ${res.status}: ${errBody}`);
    }

    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: unknown };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    const choice = data.choices?.[0];
    const rawToolCalls = choice?.message?.tool_calls ?? [];
    const toolCalls: LlmToolCall[] = rawToolCalls
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, idx) => ({
        id: tc.id ?? `call_${idx + 1}`,
        name: tc.function?.name ?? 'unknown_tool',
        arguments: parseJsonObjectSafe(tc.function?.arguments),
      }));

    const rawFinish = choice?.finish_reason;
    const finishReason: FinishReason =
      rawFinish === 'tool_calls' || rawFinish === 'function_call' || toolCalls.length > 0
        ? 'tool_use'
        : rawFinish === 'length'
          ? 'length'
          : rawFinish === 'content_filter'
            ? 'content_filter'
            : rawFinish === 'stop' || !rawFinish
              ? 'stop'
              : 'other';

    return {
      model: data.model ?? model,
      outputText: typeof choice?.message?.content === 'string' ? choice.message.content : '',
      finishReason,
      requestedToolCallIds: toolCalls.map((tc) => tc.id),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        ...(data.usage?.prompt_tokens_details?.cached_tokens !== undefined
          ? { cachedInputTokens: data.usage.prompt_tokens_details.cached_tokens }
          : {}),
      },
      latencyMs: Math.max(1, Math.round(performance.now() - started)),
      raw: data,
    };
  };
}

/**
 * Zero-dependency Anthropic `/messages` transport supporting `system`, `tool_use`,
 * and `tool_result` content blocks.
 */
export function createAnthropicAgentTransport(opts: ProviderAdapterOptions = {}): LlmTransport {
  const baseUrl = stripTrailingSlash(opts.baseUrl ?? 'https://api.anthropic.com/v1');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const retryOpts = {
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
    retryBaseDelayMs: opts.retryBaseDelayMs,
  };

  return async (req: LlmRequest): Promise<LlmResponse> => {
    const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error('Anthropic transport requires opts.apiKey or ANTHROPIC_API_KEY environment variable.');
    }
    const model = normalizeModelId(req.model || opts.model || 'claude-sonnet-4-5');
    const started = performance.now();

    const systemParts: string[] = [];
    if (req.system && req.system.trim().length > 0) systemParts.push(req.system.trim());

    const messages: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = [];

    for (const m of req.messages) {
      if (m.role === 'system') {
        if (m.content.trim().length > 0) systemParts.push(m.content.trim());
        continue;
      }
      if (m.role === 'assistant') {
        if (m.toolCalls && m.toolCalls.length > 0) {
          const blocks: Array<Record<string, unknown>> = [];
          if (m.content.trim().length > 0) {
            blocks.push({ type: 'text', text: m.content });
          }
          for (const tc of m.toolCalls) {
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments ?? {},
            });
          }
          messages.push({ role: 'assistant', content: blocks });
        } else {
          messages.push({ role: 'assistant', content: m.content });
        }
        continue;
      }
      if (m.role === 'tool') {
        const resultBlock = {
          type: 'tool_result',
          tool_use_id: m.toolCallId ?? m.name ?? 'toolu_0',
          content: m.content,
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          prev.content.push(resultBlock);
        } else {
          messages.push({ role: 'user', content: [resultBlock] });
        }
        continue;
      }
      messages.push({ role: 'user', content: m.content });
    }

    const tools =
      req.tools && req.tools.length > 0
        ? req.tools.map((t) =>
            isToolDefinition(t)
              ? {
                  name: t.name,
                  description: t.description,
                  input_schema: t.parameters,
                }
              : t,
          )
        : undefined;

    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxTokens ?? 1024,
      messages,
      ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
      ...(tools ? { tools } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.extraParams ?? {}),
    };

    const res = await fetchWithRetry(
      fetchFn,
      `${baseUrl}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          ...(opts.headers ?? {}),
        },
        body: JSON.stringify(body),
      },
      retryOpts,
    );

    if (!res.ok) {
      const errBody = await readErrorBodySnippet(res, 300);
      throw new Error(`Anthropic /messages HTTP ${res.status}: ${errBody}`);
    }

    const data = (await res.json()) as {
      model?: string;
      stop_reason?: string;
      content?: Array<{
        type?: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };

    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({
          id: block.id ?? `toolu_${toolCalls.length + 1}`,
          name: block.name,
          arguments: parseJsonObjectSafe(block.input),
        });
      }
    }

    const stop = data.stop_reason;
    const finishReason: FinishReason =
      stop === 'tool_use' || toolCalls.length > 0
        ? 'tool_use'
        : stop === 'max_tokens'
          ? 'length'
          : stop === 'end_turn' || stop === 'stop_sequence' || !stop
            ? 'stop'
            : 'other';

    const cached = data.usage?.cache_read_input_tokens;
    const totalInput =
      (data.usage?.input_tokens ?? 0) +
      (data.usage?.cache_read_input_tokens ?? 0) +
      (data.usage?.cache_creation_input_tokens ?? 0);

    return {
      model: data.model ?? model,
      outputText: textParts.join(''),
      finishReason,
      requestedToolCallIds: toolCalls.map((tc) => tc.id),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: totalInput,
        outputTokens: data.usage?.output_tokens ?? 0,
        ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
      },
      latencyMs: Math.max(1, Math.round(performance.now() - started)),
      raw: data,
    };
  };
}

/**
 * Zero-dependency Google Gemini `:generateContent` transport supporting `systemInstruction`,
 * `functionDeclarations`, `functionCall`, and `functionResponse` parts.
 */
export function createGeminiAgentTransport(opts: ProviderAdapterOptions = {}): LlmTransport {
  const baseUrl = stripTrailingSlash(opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const retryOpts = {
    timeoutMs: opts.timeoutMs,
    maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
    retryBaseDelayMs: opts.retryBaseDelayMs,
  };

  return async (req: LlmRequest): Promise<LlmResponse> => {
    const apiKey = resolveGeminiApiKey(opts.apiKey);
    if (!apiKey) {
      throw new Error(
        'Gemini transport requires opts.apiKey, GEMINI_API_KEY, or GOOGLE_API_KEY environment variable.',
      );
    }
    const modelId = normalizeModelId(req.model || opts.model || 'gemini-2.5-flash');
    const started = performance.now();

    const systemParts: string[] = [];
    if (req.system && req.system.trim().length > 0) systemParts.push(req.system.trim());

    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
    const callIdToToolName = new Map<string, string>();

    for (const m of req.messages) {
      if (m.role === 'system') {
        if (m.content.trim().length > 0) systemParts.push(m.content.trim());
        continue;
      }
      if (m.role === 'assistant') {
        const parts: Array<Record<string, unknown>> = [];
        if (m.content.length > 0) {
          parts.push({ text: m.content });
        }
        for (const tc of m.toolCalls ?? []) {
          callIdToToolName.set(tc.id, tc.name);
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments ?? {},
            },
          });
        }
        contents.push({
          role: 'model',
          parts: parts.length > 0 ? parts : [{ text: '' }],
        });
        continue;
      }
      if (m.role === 'tool') {
        const resolvedName =
          m.name ?? (m.toolCallId ? callIdToToolName.get(m.toolCallId) : undefined) ?? 'tool_result';
        let parsedResp: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(m.content);
          parsedResp =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { result: parsed };
        } catch {
          parsedResp = { result: m.content };
        }
        const fnPart = {
          functionResponse: {
            name: resolvedName,
            response: parsedResp,
          },
        };
        const prev = contents[contents.length - 1];
        if (prev && prev.role === 'user' && prev.parts.some((p) => 'functionResponse' in p)) {
          prev.parts.push(fnPart);
        } else {
          contents.push({ role: 'user', parts: [fnPart] });
        }
        continue;
      }
      contents.push({ role: 'user', parts: [{ text: m.content }] });
    }

    const functionDeclarations =
      req.tools && req.tools.length > 0
        ? req.tools.map((t) =>
            isToolDefinition(t)
              ? {
                  name: t.name,
                  description: t.description,
                  parameters: t.parameters,
                }
              : t,
          )
        : undefined;

    const generationConfig: Record<string, unknown> = {
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
      ...(req.responseFormat === 'json' ? { responseMimeType: 'application/json' } : {}),
    };

    const body: Record<string, unknown> = {
      contents,
      ...(systemParts.length > 0 ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } } : {}),
      ...(functionDeclarations ? { tools: [{ functionDeclarations }] } : {}),
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      ...(req.extraParams ?? {}),
    };

    const res = await fetchWithRetry(
      fetchFn,
      `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
          ...(opts.headers ?? {}),
        },
        body: JSON.stringify(body),
      },
      retryOpts,
    );

    if (!res.ok) {
      const errBody = await readErrorBodySnippet(res, 300);
      throw new Error(`Gemini :generateContent HTTP ${res.status} (${modelId}): ${errBody}`);
    }

    const data = (await res.json()) as {
      modelVersion?: string;
      candidates?: Array<{
        finishReason?: string;
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: {
              id?: string;
              name?: string;
              args?: unknown;
            };
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };

    const candidate = data.candidates?.[0];
    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];

    for (const part of candidate?.content?.parts ?? []) {
      if (typeof part.text === 'string') {
        textParts.push(part.text);
      }
      if (part.functionCall && typeof part.functionCall.name === 'string') {
        toolCalls.push({
          id: part.functionCall.id ?? `call_${toolCalls.length + 1}`,
          name: part.functionCall.name,
          arguments: parseJsonObjectSafe(part.functionCall.args),
        });
      }
    }

    const rawFinish = candidate?.finishReason;
    const finishReason: FinishReason =
      toolCalls.length > 0
        ? 'tool_use'
        : rawFinish === 'MAX_TOKENS'
          ? 'length'
          : rawFinish === 'SAFETY' ||
              rawFinish === 'RECITATION' ||
              rawFinish === 'BLOCKLIST' ||
              rawFinish === 'PROHIBITED_CONTENT'
            ? 'content_filter'
            : rawFinish === 'MALFORMED_FUNCTION_CALL'
              ? 'error'
              : rawFinish === 'STOP' || !rawFinish
                ? 'stop'
                : 'other';

    return {
      model: data.modelVersion ?? modelId,
      outputText: textParts.join(''),
      finishReason,
      requestedToolCallIds: toolCalls.map((tc) => tc.id),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens:
          (data.usageMetadata?.candidatesTokenCount ?? 0) +
          (data.usageMetadata?.thoughtsTokenCount ?? 0),
        ...(data.usageMetadata?.cachedContentTokenCount !== undefined
          ? { cachedInputTokens: data.usageMetadata.cachedContentTokenCount }
          : {}),
      },
      latencyMs: Math.max(1, Math.round(performance.now() - started)),
      raw: data,
    };
  };
}

export function createProviderLlmTransport(
  opts: ProviderAdapterOptions & { provider: 'openai' | 'anthropic' | 'gemini' },
): LlmTransport {
  switch (opts.provider) {
    case 'openai':
      return createOpenAiAgentTransport(opts);
    case 'anthropic':
      return createAnthropicAgentTransport(opts);
    case 'gemini':
      return createGeminiAgentTransport(opts);
    default: {
      const unreachable: never = opts.provider;
      throw new Error(`Unsupported LLM provider '${String(unreachable)}'`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Cassette Diff & Post-Refresh Mutant Re-Verification                 */
/* ------------------------------------------------------------------ */

export type CassetteDiffCategory = 'schema' | 'content' | 'metadata';

export interface CassetteEntryFieldChange {
  field: string;
  category: CassetteDiffCategory;
  before: unknown;
  after: unknown;
}

export interface CassetteEntryDiff {
  key: string;
  changeType: 'added' | 'removed' | 'modified';
  promptPreview: string;
  modelBefore?: string;
  modelAfter?: string;
  changes: CassetteEntryFieldChange[];
  requiresManualReview: boolean;
}

export interface CassetteGateOutcomeFlip {
  gateId: string;
  before: boolean;
  after: boolean;
}

export interface CassetteMutantReverifyResult {
  passed: boolean;
  totalMutants: number;
  killedMutants: number;
  survivedMutants: string[];
  falsePositives: number;
  report: MutationSuiteReport;
}

export interface CassetteDiffReport {
  totalBefore: number;
  totalAfter: number;
  addedKeys: string[];
  removedKeys: string[];
  modifiedKeys: string[];
  unchangedCount: number;
  entries: CassetteEntryDiff[];
  schemaChangeCount: number;
  contentChangeCount: number;
  metadataChangeCount: number;
  gateFlips: CassetteGateOutcomeFlip[];
  requiresManualReview: boolean;
}

function toolCallShape(calls: LlmToolCall[] | undefined): Array<{ name: string; argKeys: string[] }> {
  return (calls ?? []).map((c) => ({
    name: c.name,
    argKeys:
      c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments)
        ? Object.keys(c.arguments).sort()
        : [],
  }));
}

function classifyEntryChanges(before: LlmCassetteEntry, after: LlmCassetteEntry): CassetteEntryFieldChange[] {
  const changes: CassetteEntryFieldChange[] = [];
  const push = (field: string, category: CassetteDiffCategory, b: unknown, a: unknown) => {
    if (canonicalize(b) !== canonicalize(a)) {
      changes.push({ field, category, before: b, after: a });
    }
  };

  // Structural / schema contract changes
  push('response.toolCalls.shape', 'schema', toolCallShape(before.response.toolCalls), toolCallShape(after.response.toolCalls));
  push('response.finishReason', 'schema', before.response.finishReason, after.response.finishReason);
  push('requestSummary.model', 'schema', before.requestSummary.model, after.requestSummary.model);
  push('requestSummary.messageCount', 'schema', before.requestSummary.messageCount, after.requestSummary.messageCount);

  // Content read by the agent / tool arguments
  push('response.outputText', 'content', before.response.outputText, after.response.outputText);
  push(
    'response.toolCalls.args',
    'content',
    (before.response.toolCalls ?? []).map((c) => ({ name: c.name, arguments: c.arguments })),
    (after.response.toolCalls ?? []).map((c) => ({ name: c.name, arguments: c.arguments })),
  );
  push('response.model', 'content', before.response.model, after.response.model);
  push('response.contextTrimmed', 'content', before.response.contextTrimmed, after.response.contextTrimmed);

  // Informational metadata (usage, latency, timestamp, cost, source)
  push('response.usage', 'metadata', before.response.usage, after.response.usage);
  push('estimatedCostUsd', 'metadata', before.estimatedCostUsd, after.estimatedCostUsd);
  push('source', 'metadata', before.source, after.source);

  return changes;
}

/**
 * Compare two cassette files side by side, classifying changes into schema,
 * content (what the agent actually reads), and metadata, and surfacing any
 * gate outcome flips across the refresh.
 */
export function diffCassettes(
  before: LlmCassetteFile,
  after: LlmCassetteFile,
  opts: {
    gateOutcomesBefore?: Record<string, boolean>;
    gateOutcomesAfter?: Record<string, boolean>;
  } = {},
): CassetteDiffReport {
  const beforeEntries = before.entries ?? {};
  const afterEntries = after.entries ?? {};
  const allKeys = [...new Set([...Object.keys(beforeEntries), ...Object.keys(afterEntries)])].sort();

  const addedKeys: string[] = [];
  const removedKeys: string[] = [];
  const modifiedKeys: string[] = [];
  const entries: CassetteEntryDiff[] = [];
  let unchangedCount = 0;
  let schemaChangeCount = 0;
  let contentChangeCount = 0;
  let metadataChangeCount = 0;

  for (const key of allKeys) {
    const b = beforeEntries[key];
    const a = afterEntries[key];
    if (!b && a) {
      addedKeys.push(key);
      entries.push({
        key,
        changeType: 'added',
        promptPreview: a.requestSummary.promptPreview,
        modelAfter: a.response.model,
        changes: [],
        requiresManualReview: true,
      });
      continue;
    }
    if (b && !a) {
      removedKeys.push(key);
      entries.push({
        key,
        changeType: 'removed',
        promptPreview: b.requestSummary.promptPreview,
        modelBefore: b.response.model,
        changes: [],
        requiresManualReview: true,
      });
      continue;
    }
    if (!b || !a) continue;

    const changes = classifyEntryChanges(b, a);
    if (changes.length === 0) {
      unchangedCount += 1;
      continue;
    }
    modifiedKeys.push(key);
    for (const c of changes) {
      if (c.category === 'schema') schemaChangeCount += 1;
      else if (c.category === 'content') contentChangeCount += 1;
      else metadataChangeCount += 1;
    }
    entries.push({
      key,
      changeType: 'modified',
      promptPreview: a.requestSummary.promptPreview || b.requestSummary.promptPreview,
      modelBefore: b.response.model,
      modelAfter: a.response.model,
      changes,
      requiresManualReview: changes.some((c) => c.category === 'content' || c.category === 'schema'),
    });
  }

  const gateFlips: CassetteGateOutcomeFlip[] = [];
  if (opts.gateOutcomesBefore && opts.gateOutcomesAfter) {
    const gateIds = [
      ...new Set([
        ...Object.keys(opts.gateOutcomesBefore),
        ...Object.keys(opts.gateOutcomesAfter),
      ]),
    ].sort();
    for (const gateId of gateIds) {
      const bVal = opts.gateOutcomesBefore[gateId];
      const aVal = opts.gateOutcomesAfter[gateId];
      if (bVal !== undefined && aVal !== undefined && bVal !== aVal) {
        gateFlips.push({ gateId, before: bVal, after: aVal });
      }
    }
  }

  const requiresManualReview =
    addedKeys.length > 0 ||
    removedKeys.length > 0 ||
    schemaChangeCount > 0 ||
    contentChangeCount > 0 ||
    gateFlips.length > 0;

  return {
    totalBefore: Object.keys(beforeEntries).length,
    totalAfter: Object.keys(afterEntries).length,
    addedKeys,
    removedKeys,
    modifiedKeys,
    unchangedCount,
    entries,
    schemaChangeCount,
    contentChangeCount,
    metadataChangeCount,
    gateFlips,
    requiresManualReview,
  };
}

/**
 * Re-run seeded mutants after a cassette refresh and require every mutant to
 * stay killed with 0 healthy false positives (catches baked-in regressions).
 */
export async function verifyCassetteRefreshWithMutants<TRun>(
  scenarios: MutationScenario<TRun>[],
  opts: { concurrency?: number } = {},
): Promise<CassetteMutantReverifyResult> {
  const report = await runMutationSuite(scenarios, opts);
  return {
    passed: report.survivedMutants.length === 0 && report.falsePositives === 0,
    totalMutants: report.totalMutants,
    killedMutants: report.killedMutants,
    survivedMutants: report.survivedMutants,
    falsePositives: report.falsePositives,
    report,
  };
}

/** Render a concise Markdown summary of a cassette refresh diff for PR review. */
export function formatCassetteDiffMarkdown(
  report: CassetteDiffReport,
  opts: { rationale?: string; mutantResult?: CassetteMutantReverifyResult } = {},
): string {
  const lines: string[] = [
    '## Cassette Refresh Semantic Diff',
    '',
    `- **Entries:** ${report.totalBefore} -> ${report.totalAfter} (+${report.addedKeys.length} added, -${report.removedKeys.length} removed, ~${report.modifiedKeys.length} modified, ${report.unchangedCount} unchanged)`,
    `- **Change breakdown:** ${report.schemaChangeCount} schema, ${report.contentChangeCount} content, ${report.metadataChangeCount} metadata`,
    `- **Manual review required:** ${report.requiresManualReview ? 'YES' : 'no (metadata-only)'}`,
  ];
  if (opts.rationale) {
    lines.push(`- **Contract rationale:** ${opts.rationale}`);
  }
  if (report.gateFlips.length > 0) {
    lines.push('', '### Gate Outcome Flips');
    for (const flip of report.gateFlips) {
      lines.push(`- \`${flip.gateId}\`: ${flip.before ? 'PASS' : 'FAIL'} -> ${flip.after ? 'PASS' : 'FAIL'}`);
    }
  }
  if (opts.mutantResult) {
    lines.push(
      '',
      '### Post-Refresh Mutant Re-Verification',
      `- **Status:** ${opts.mutantResult.passed ? 'PASS' : 'FAIL'} (${opts.mutantResult.killedMutants}/${opts.mutantResult.totalMutants} killed, ${opts.mutantResult.falsePositives} false positives)`,
    );
    if (opts.mutantResult.survivedMutants.length > 0) {
      lines.push(`- **Survived mutants:** ${opts.mutantResult.survivedMutants.map((id) => `\`${id}\``).join(', ')}`);
    }
  }
  if (report.entries.length > 0) {
    lines.push('', '### Entry Changes');
    for (const entry of report.entries) {
      const tag = entry.changeType.toUpperCase();
      lines.push(`- **[${tag}]** \`${entry.key.slice(0, 12)}\` — ${entry.promptPreview}`);
      for (const ch of entry.changes) {
        lines.push(
          `  - \`${ch.field}\` (${ch.category}): \`${JSON.stringify(ch.before)}\` -> \`${JSON.stringify(ch.after)}\``,
        );
      }
    }
  }
  return lines.join('\n');
}
