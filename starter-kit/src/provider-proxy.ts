// provider-proxy.ts: Zero-instrumentation HTTP provider-proxy bridge (`createFetchBridge`
// and ephemeral `startLocalProviderProxy` bound strictly to 127.0.0.1:0).
// Transparently records model_turns, serves LlmCassette replays, detects hosted tools,
// and enforces RunBudget limits for any TS/JS agent framework or CLI subprocess.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { detectHostedToolCalls } from "./framework-wrappers.js";
import type { RunBudget } from "./guardrails.js";
import type { TraceRecorder } from "./harness.js";
import { estimateLlmCostUsd, type LlmCassette, type LlmMessage, type ModelPricing } from "./llm-replay.js";
import type { FinishReason } from "./schemas.js";

export type ProxyProviderKind = "openai" | "anthropic" | "gemini";

export interface ProviderBridgeOptions {
  recorder: TraceRecorder;
  cassette?: LlmCassette;
  budget?: RunBudget;
  baseFetch?: typeof fetch;
  pricingOverrides?: Record<string, ModelPricing>;
  /** Default provider when request URL does not match a known path. */
  defaultProvider?: ProxyProviderKind;
  now?: () => number;
}

export interface ProviderBridgeStats {
  totalRequests: number;
  replayedRequests: number;
  liveRequests: number;
  totalCostUsd: number;
}

function detectProvider(urlStr: string, fallback?: ProxyProviderKind): ProxyProviderKind | undefined {
  const lower = urlStr.toLowerCase();
  if (lower.includes("/v1/messages") || lower.includes("api.anthropic.com")) return "anthropic";
  if (lower.includes(":generatecontent") || lower.includes("generativelanguage.googleapis.com")) return "gemini";
  if (
    lower.includes("/chat/completions") ||
    lower.includes("/v1/responses") ||
    lower.includes("api.openai.com")
  ) {
    return "openai";
  }
  return fallback;
}

function extractRequestMeta(provider: ProxyProviderKind, body: Record<string, unknown>): {
  model: string;
  system?: string;
  messages: LlmMessage[];
  temperature?: number;
} {
  const model = typeof body.model === "string" ? body.model : `${provider}-model`;
  const temperature = typeof body.temperature === "number" ? body.temperature : undefined;

  if (provider === "anthropic") {
    const system = typeof body.system === "string" ? body.system : undefined;
    const rawMsgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
    const messages: LlmMessage[] = rawMsgs.map((m) => ({
      role: (m.role === "assistant" ? "assistant" : "user") as LlmMessage["role"],
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
    }));
    return { model, system, messages, temperature };
  }

  if (provider === "gemini") {
    const rawContents = Array.isArray(body.contents) ? (body.contents as Array<Record<string, unknown>>) : [];
    const messages: LlmMessage[] = rawContents.map((c) => ({
      role: c.role === "model" ? "assistant" : "user",
      content: JSON.stringify(c.parts ?? ""),
    }));
    return { model, messages, temperature };
  }

  // openai chat/completions or responses
  const rawMsgs = Array.isArray(body.messages)
    ? (body.messages as Array<Record<string, unknown>>)
    : typeof body.input === "string"
      ? [{ role: "user", content: body.input }]
      : [];
  const messages: LlmMessage[] = rawMsgs.map((m) => ({
    role:
      m.role === "system" || m.role === "assistant" || m.role === "tool"
        ? m.role
        : "user",
    content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
  }));
  return { model, messages, temperature };
}

function extractResponseMeta(provider: ProxyProviderKind, json: Record<string, unknown>, requestedModel: string): {
  returnedModel: string;
  outputText: string;
  finishReason: FinishReason;
  inputTokens: number;
  outputTokens: number;
  rawBody: Record<string, unknown>;
} {
  if (provider === "anthropic") {
    const content = Array.isArray(json.content) ? (json.content as Array<Record<string, unknown>>) : [];
    const outputText = content
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => String(b.text))
      .join("");
    const stop = String(json.stop_reason ?? "end_turn");
    const finishReason: FinishReason =
      stop === "max_tokens" ? "length" : stop === "tool_use" ? "tool_use" : "stop";
    const usage = (json.usage ?? {}) as Record<string, unknown>;
    return {
      returnedModel: String(json.model ?? requestedModel),
      outputText,
      finishReason,
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
      rawBody: json,
    };
  }

  if (provider === "gemini") {
    const candidates = Array.isArray(json.candidates) ? (json.candidates as Array<Record<string, unknown>>) : [];
    const cand = candidates[0] ?? {};
    const content = (cand.content ?? {}) as Record<string, unknown>;
    const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];
    const outputText = parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("");
    const rawFinish = String(cand.finishReason ?? "STOP").toLowerCase();
    const finishReason: FinishReason = rawFinish.includes("max_tokens") ? "length" : "stop";
    const usage = (json.usageMetadata ?? {}) as Record<string, unknown>;
    return {
      returnedModel: String(json.modelVersion ?? requestedModel),
      outputText,
      finishReason,
      inputTokens: Number(usage.promptTokenCount ?? 0),
      outputTokens: Number(usage.candidatesTokenCount ?? 0),
      rawBody: json,
    };
  }

  // OpenAI chat/completions or responses
  const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0];
  let outputText = "";
  let finishReason: FinishReason = "stop";
  if (first) {
    const msg = (first.message ?? {}) as Record<string, unknown>;
    outputText = typeof msg.content === "string" ? msg.content : "";
    const fr = String(first.finish_reason ?? "stop");
    finishReason =
      fr === "length"
        ? "length"
        : fr === "tool_calls"
          ? "tool_use"
          : fr === "content_filter"
            ? "content_filter"
            : "stop";
  } else if (typeof json.output_text === "string") {
    outputText = json.output_text;
  }
  const usage = (json.usage ?? {}) as Record<string, unknown>;
  return {
    returnedModel: String(json.model ?? requestedModel),
    outputText,
    finishReason,
    inputTokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? 0),
    outputTokens: Number(usage.completion_tokens ?? usage.output_tokens ?? 0),
    rawBody: json,
  };
}

/**
 * Intercepts OpenAI, Anthropic, and Gemini `fetch()` calls in-process, recording
 * `model_turn` events, serving optional `LlmCassette` replays, and enforcing `RunBudget`.
 */
export function createFetchBridge(opts: ProviderBridgeOptions) {
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  let installed = false;
  let originalFetch: typeof fetch | undefined;
  const state: ProviderBridgeStats = {
    totalRequests: 0,
    replayedRequests: 0,
    liveRequests: 0,
    totalCostUsd: 0,
  };

  const bridgedFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const provider = detectProvider(urlStr, opts.defaultProvider);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!provider || method !== "POST") {
      return baseFetch(input, init);
    }

    const rawBody =
      typeof init?.body === "string"
        ? init.body
        : input instanceof Request
          ? await input.clone().text()
          : "";
    let parsedBody: Record<string, unknown> = {};
    try {
      parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      return baseFetch(input, init);
    }

    const reqMeta = extractRequestMeta(provider, parsedBody);
    const startedAt = now();
    state.totalRequests += 1;

    // Optional RunBudget enforcement and cassette replay
    const execFetch = async (): Promise<Response> => {
      if (opts.cassette) {
        const res = await opts.cassette.complete({
          model: reqMeta.model,
          system: reqMeta.system,
          messages: reqMeta.messages,
          temperature: reqMeta.temperature,
        });
        const latencyMs = Math.max(0, now() - startedAt);
        const resp = res.response;
        const finishReason: FinishReason = resp.finishReason ?? "stop";
        if (res.cached) state.replayedRequests += 1;
        else state.liveRequests += 1;
        state.totalCostUsd += res.costUsd;
        opts.recorder.modelTurn({
          requestedModel: reqMeta.model,
          returnedModel: resp.model,
          finishReason,
          outputText: resp.outputText,
          usage: resp.usage,
          costUsd: res.costUsd,
          latencyMs,
        });
        const synthBody =
          provider === "anthropic"
            ? {
                model: resp.model,
                stop_reason: finishReason === "length" ? "max_tokens" : "end_turn",
                content: [{ type: "text", text: resp.outputText }],
                usage: { input_tokens: resp.usage.inputTokens, output_tokens: resp.usage.outputTokens },
              }
            : provider === "gemini"
              ? {
                  modelVersion: resp.model,
                  candidates: [{ content: { parts: [{ text: resp.outputText }] }, finishReason: "STOP" }],
                  usageMetadata: {
                    promptTokenCount: resp.usage.inputTokens,
                    candidatesTokenCount: resp.usage.outputTokens,
                  },
                }
              : {
                  model: resp.model,
                  choices: [{ message: { role: "assistant", content: resp.outputText }, finish_reason: finishReason }],
                  usage: { prompt_tokens: resp.usage.inputTokens, completion_tokens: resp.usage.outputTokens },
                };
        return new Response(JSON.stringify(synthBody), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-agent-eval-replayed": String(res.cached),
          },
        });
      }

      const upstream = await baseFetch(input, init);
      state.liveRequests += 1;
      const cloned = upstream.clone();
      try {
        const json = (await cloned.json()) as Record<string, unknown>;
        const ext = extractResponseMeta(provider, json, reqMeta.model);
        const hostedToolCalls = detectHostedToolCalls(ext.rawBody);
        const costUsd = estimateLlmCostUsd(
          ext.returnedModel,
          { inputTokens: ext.inputTokens, outputTokens: ext.outputTokens },
          opts.pricingOverrides,
        );
        state.totalCostUsd += costUsd;
        opts.recorder.modelTurn({
          requestedModel: reqMeta.model,
          returnedModel: ext.returnedModel,
          finishReason: ext.finishReason,
          outputText: ext.outputText,
          usage: { inputTokens: ext.inputTokens, outputTokens: ext.outputTokens },
          costUsd,
          latencyMs: Math.max(0, now() - startedAt),
          ...(hostedToolCalls.length > 0 ? { hostedToolCalls } : {}),
        });
      } catch {
        // Non-JSON response: pass through unmodified.
      }
      return upstream;
    };

    if (opts.budget) {
      return opts.budget.modelCall(0, async () => {
        const beforeCost = state.totalCostUsd;
        const result = await execFetch();
        return { result, actualCostUsd: Math.max(0, state.totalCostUsd - beforeCost) };
      });
    }
    return execFetch();
  };

  return {
    fetch: bridgedFetch,
    install(): void {
      if (installed) return;
      originalFetch = globalThis.fetch;
      globalThis.fetch = bridgedFetch;
      installed = true;
    },
    restore(): void {
      if (!installed) return;
      if (originalFetch) globalThis.fetch = originalFetch;
      installed = false;
    },
    stats(): ProviderBridgeStats {
      return { ...state };
    },
  };
}

export interface LocalProviderProxyOptions extends ProviderBridgeOptions {
  provider: ProxyProviderKind;
  upstreamBaseUrl?: string;
}

export interface LocalProviderProxyHandle {
  url: string;
  port: number;
  stats: () => ProviderBridgeStats;
  close: () => Promise<void>;
}

function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Starts an ephemeral localhost HTTP proxy bound strictly to `127.0.0.1:0`
 * for evaluating black-box CLI subprocess agents with zero persistent daemon.
 * Always call `await proxy.close()` in test teardown.
 */
export async function startLocalProviderProxy(
  opts: LocalProviderProxyOptions,
): Promise<LocalProviderProxyHandle> {
  const bridge = createFetchBridge({ ...opts, defaultProvider: opts.provider });
  const defaultUpstream =
    opts.upstreamBaseUrl ??
    (opts.provider === "anthropic"
      ? "https://api.anthropic.com"
      : opts.provider === "gemini"
        ? "https://generativelanguage.googleapis.com"
        : "https://api.openai.com");

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readNodeRequestBody(req);
      const targetUrl = `${defaultUpstream.replace(/\/+$/, "")}${req.url ?? "/"}`;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || k.toLowerCase() === "content-length") continue;
        if (typeof v === "string") headers[k] = v;
      }
      const upstreamRes = await bridge.fetch(targetUrl, {
        method: req.method ?? "POST",
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const resText = await upstreamRes.text();
      res.statusCode = upstreamRes.status;
      res.setHeader("content-type", upstreamRes.headers.get("content-type") ?? "application/json");
      res.end(resText);
    } catch (err) {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    port: addr.port,
    stats: () => bridge.stats(),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
