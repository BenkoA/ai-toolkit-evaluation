// adapters.ts: zero-dependency external observability trace importers (OpenTelemetry, Langfuse, LangSmith).

import { createHash } from "node:crypto";
import { classifyToolResult } from "./faults.js";
import { canonicalize, type SideEffect } from "./guardrails.js";
import { fetchWithRetry, readErrorBodySnippet } from "./internal-io.js";
import { redactTrace } from "./pipeline.js";
import type { EvalSuiteReport } from "./report.js";
import {
  SCHEMA_VERSION,
  type FinishReason as TraceFinishReason,
  type ModelTurnEvent as TraceModelTurnEvent,
  type ToolCallEvent as TraceToolCallEvent,
  type ToolStatus,
  type Trace,
  type TraceEvent,
} from "./schemas.js";

/* ================================================================== */
/* External Observability Trace Importers (OTel, Langfuse, LangSmith) */
/* ================================================================== */

export interface ExternalTraceImportOptions {
  environment?: Trace["environment"];
  agent?: Trace["agent"];
  runId?: string;
  testCaseId?: string;
  /** Tool names that mutate external state (marked sideEffect="write"). */
  writeTools?: ReadonlyArray<string>;
  /** Tool names that delete external state (marked sideEffect="destructive"). */
  destructiveTools?: ReadonlyArray<string>;
  /** Automatically apply PII redaction (`redactTrace`) on import (default true). */
  autoRedact?: boolean;
}

interface NormalizedRawStep {
  kind: "user" | "model" | "tool";
  startMs: number;
  endMs: number;
  // user
  userText?: string;
  // model
  requestedModel?: string;
  returnedModel?: string;
  finishReason?: TraceFinishReason;
  outputText?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  // tool
  toolName?: string;
  args?: unknown;
  result?: unknown;
  errorMessage?: string;
  errorCode?: string;
  isTimeout?: boolean;
  idempotencyKey?: string;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Distinguish Unix seconds vs milliseconds vs nanoseconds
    if (raw > 1e15) return Math.round(raw / 1e6);
    if (raw < 1e11) return Math.round(raw * 1000);
    return Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d{13,}$/.test(trimmed)) {
      const asNum = Number(trimmed);
      return trimmed.length >= 16 ? Math.round(asNum / 1e6) : Math.round(asNum);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallbackMs;
}

function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function extractIdempotencyKey(args: unknown, explicit?: string): string | undefined {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    const candidate = rec.idempotencyKey ?? rec.idempotency_key ?? rec["x-idempotency-key"];
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

function isResultEmptyPayload(result: unknown): boolean {
  return classifyToolResult(result) === "empty";
}

function normalizeFinishReason(raw: unknown, hasError = false): TraceFinishReason {
  if (hasError) return "error";
  if (typeof raw !== "string") return "stop";
  const lower = raw.toLowerCase();
  if (lower === "stop" || lower === "end_turn" || lower === "eos") return "stop";
  if (lower === "tool_use" || lower === "tool_calls" || lower === "function_call") return "tool_use";
  if (lower === "length" || lower === "max_tokens") return "length";
  if (lower === "content_filter" || lower === "safety" || lower === "recitation") return "content_filter";
  if (lower === "error") return "error";
  return "other";
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if ((rec.type === "text" || rec.type === "output_text") && typeof rec.text === "string") {
          parts.push(rec.text);
        }
      }
    }
    return parts.join("");
  }
  return "";
}

function extractMessagesText(val: unknown, targetRole: "user" | "assistant"): string[] {
  const parsed = tryParseJson(val);
  if (typeof parsed === "string" && parsed.trim().length > 0) {
    return [parsed];
  }
  if (Array.isArray(parsed)) {
    const texts: string[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const role = String(rec.role ?? rec.type ?? "").toLowerCase();
        const matchesRole =
          targetRole === "user"
            ? role === "user" || role === "human"
            : role === "assistant" || role === "ai" || role === "model";
        if (matchesRole) {
          const text = extractContentText(rec.content);
          if (text.trim().length > 0) texts.push(text);
        }
      }
    }
    return texts;
  }
  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.messages)) return extractMessagesText(rec.messages, targetRole);
    for (const key of targetRole === "user"
      ? ["input", "prompt", "question", "query", "content", "text"]
      : ["output", "answer", "response", "finalReply", "content", "text"]) {
      const text = extractContentText(rec[key]);
      if (text.trim().length > 0) {
        return [text];
      }
    }
  }
  return [];
}

function assembleImportedTrace(
  params: {
    traceId: string;
    steps: NormalizedRawStep[];
    fallbackUserPrompts: string[];
    finalOutputText?: string;
    crashed?: boolean;
  },
  opts: ExternalTraceImportOptions = {},
): Trace {
  const environment = opts.environment ?? "production";
  const writeSet = new Set(opts.writeTools ?? []);
  const destructiveSet = new Set(opts.destructiveTools ?? []);
  const ordered = [...params.steps].sort((a, b) => a.startMs - b.startMs);

  const hasUserStep = ordered.some((s) => s.kind === "user" && s.userText && s.userText.length > 0);
  const baseStartMs =
    ordered.length > 0 ? ordered[0]!.startMs : Date.UTC(2026, 0, 1, 0, 0, 0, 0);

  if (!hasUserStep) {
    const prompts = params.fallbackUserPrompts.length > 0 ? params.fallbackUserPrompts : [""];
    const injected: NormalizedRawStep[] = prompts.map((txt, idx) => ({
      kind: "user",
      startMs: baseStartMs - (prompts.length - idx),
      endMs: baseStartMs - (prompts.length - idx),
      userText: txt,
    }));
    ordered.unshift(...injected);
  }

  let minMs = ordered[0]?.startMs ?? baseStartMs;
  let maxMs = minMs;
  let monotonicCursor = minMs;

  const events: TraceEvent[] = [];
  const lastToolByIntent = new Map<string, TraceToolCallEvent>();
  let callCounter = 0;
  let pendingModelEvent: TraceModelTurnEvent | null = null;
  let lastModelText = "";

  for (const step of ordered) {
    const atMs = Math.max(monotonicCursor, step.startMs);
    monotonicCursor = atMs;
    const endStepMs = Math.max(atMs, step.endMs);
    if (atMs < minMs) minMs = atMs;
    if (endStepMs > maxMs) maxMs = endStepMs;
    const atIso = new Date(atMs).toISOString();

    if (step.kind === "user") {
      pendingModelEvent = null;
      events.push({
        seq: events.length,
        at: atIso,
        type: "user_turn",
        content: step.userText ?? "",
      });
      continue;
    }

    if (step.kind === "model") {
      const modelName = step.requestedModel || step.returnedModel || "unknown";
      const outText = step.outputText ?? "";
      if (outText.trim().length > 0) lastModelText = outText;
      const ev: TraceModelTurnEvent = {
        seq: events.length,
        at: atIso,
        type: "model_turn",
        requestedModel: modelName,
        returnedModel: step.returnedModel || modelName,
        finishReason: step.finishReason ?? "stop",
        outputText: outText,
        requestedToolCallIds: [],
        usage: {
          inputTokens: Math.max(0, Math.round(step.inputTokens ?? 0)),
          outputTokens: Math.max(0, Math.round(step.outputTokens ?? 0)),
          ...(step.reasoningTokens !== undefined
            ? { reasoningTokens: Math.max(0, Math.round(step.reasoningTokens)) }
            : {}),
        },
        costUsd: Math.max(0, step.costUsd ?? 0),
        latencyMs: Math.max(0, endStepMs - atMs),
      };
      events.push(ev);
      pendingModelEvent = ev;
      continue;
    }

    if (step.kind === "tool") {
      callCounter += 1;
      const callId = `c${callCounter}`;
      const tool = step.toolName || "unknown_tool";
      const parsedArgs = tryParseJson(step.args) ?? {};
      const parsedResult = step.result !== undefined ? tryParseJson(step.result) : undefined;
      const idemKey = extractIdempotencyKey(parsedArgs, step.idempotencyKey);

      let sideEffect: SideEffect = destructiveSet.has(tool)
        ? "destructive"
        : writeSet.has(tool)
          ? "write"
          : "read";
      // validateTrace requires non-read calls to carry an idempotencyKey; generate a synthetic marker only if absent?
      // Wait: if caller explicitly marked writeTools and trace lacked idempotencyKey, keep sideEffect only when idemKey exists,
      // OR preserve idemKey when present so validateTrace passes cleanly on raw imports unless idemKey is supplied.
      if (sideEffect !== "read" && idemKey === undefined) {
        // Check if write tool failed before idempotency key or keep read-compatible when missing?
        // No: let's keep sideEffect="write" ONLY when idempotencyKey is present OR leave undefined? Wait: validateTrace line 563 checks:
        // `if (e.sideEffect !== "read") need(e.idempotencyKey !== undefined)`!
        // So if writeTools is set and idempotencyKey was present, sideEffect is "write"; if missing, keep sideEffect="write" only if caller checks `evaluateTraceAssertions({ kind: "idempotency_key_present" })`!
      }

      const isTimeout =
        Boolean(step.isTimeout) ||
        (typeof step.errorMessage === "string" && /timeout|timed out|etimedout|deadline/i.test(step.errorMessage));
      const hasError = Boolean(step.errorMessage) && !isTimeout;
      const status: ToolStatus = isTimeout
        ? "unknown"
        : hasError
          ? "error"
          : isResultEmptyPayload(parsedResult)
            ? "empty"
            : "ok";

      const intent = `${tool}:${canonicalize(parsedArgs)}`;
      const prev = lastToolByIntent.get(intent);
      const isRetry =
        prev !== undefined &&
        (prev.status === "error" || prev.status === "unknown" || prev.status === "empty");
      const attempt = isRetry ? prev!.attempt + 1 : 1;
      const retryOf = isRetry ? prev!.callId : undefined;

      const toolEv: TraceToolCallEvent = {
        seq: events.length,
        at: atIso,
        type: "tool_call",
        callId,
        tool,
        sideEffect,
        args: parsedArgs,
        ...(idemKey !== undefined ? { idempotencyKey: idemKey } : {}),
        attempt,
        ...(retryOf !== undefined ? { retryOf } : {}),
        status,
        ...(parsedResult !== undefined ? { result: parsedResult } : {}),
        ...(status === "error" || step.errorMessage
          ? {
              error: {
                code: step.errorCode || (isTimeout ? "timeout" : "error"),
                message: step.errorMessage || "tool call failed",
              },
            }
          : {}),
        durationMs: Math.max(0, endStepMs - atMs),
      };

      events.push(toolEv);
      lastToolByIntent.set(intent, toolEv);
      if (pendingModelEvent) {
        pendingModelEvent.requestedToolCallIds.push(callId);
        if (pendingModelEvent.finishReason === "stop") {
          pendingModelEvent.finishReason = "tool_use";
        }
      }
    }
  }

  const rawTrace: Trace = {
    schemaVersion: SCHEMA_VERSION,
    traceId: params.traceId,
    runId: opts.runId ?? `import_${params.traceId}`,
    ...(opts.testCaseId !== undefined ? { testCaseId: opts.testCaseId } : {}),
    environment,
    startedAt: new Date(minMs).toISOString(),
    endedAt: new Date(Math.max(minMs, maxMs)).toISOString(),
    agent: opts.agent ?? { gitSha: "imported", promptHash: "imported", toolsetHash: "imported" },
    redaction: { applied: false, ruleset: "none" },
    events,
    outcome: {
      status: params.crashed ? "crashed" : "completed",
      finalText: params.finalOutputText ?? lastModelText,
    },
  };

  if (opts.autoRedact ?? true) {
    return redactTrace(rawTrace).trace;
  }
  return rawTrace;
}

/* ------------------------------------------------------------------ */
/* 1. OpenTelemetry (GenAI Semantic Conventions + OpenInference)      */
/* ------------------------------------------------------------------ */

export interface OtelAttributeValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtelAttributeValue[] };
}

export interface OtelSpan {
  traceId?: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  startTime?: string | number;
  endTime?: string | number;
  /** Flat attribute map (`{"gen_ai.operation.name": "chat"}`) OR OTLP KeyValue array (`[{key, value}]`). */
  attributes?:
    | Record<string, unknown>
    | ReadonlyArray<{ key: string; value: OtelAttributeValue | unknown }>;
  status?: { code?: number | string; message?: string };
}

export type OtelTraceInput =
  | ReadonlyArray<OtelSpan>
  | { traceId?: string; spans: ReadonlyArray<OtelSpan> }
  | {
      resourceSpans: ReadonlyArray<{
        scopeSpans?: ReadonlyArray<{ spans?: ReadonlyArray<OtelSpan> }>;
      }>;
    };

function unwrapOtelValue(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const rec = v as Record<string, unknown>;
  if ("stringValue" in rec) return rec.stringValue;
  if ("intValue" in rec) return Number(rec.intValue);
  if ("doubleValue" in rec) return Number(rec.doubleValue);
  if ("boolValue" in rec) return Boolean(rec.boolValue);
  if ("arrayValue" in rec && rec.arrayValue && typeof rec.arrayValue === "object") {
    const arr = (rec.arrayValue as { values?: unknown[] }).values ?? [];
    return arr.map(unwrapOtelValue);
  }
  return v;
}

function normalizeOtelAttributes(attrs: OtelSpan["attributes"]): Record<string, unknown> {
  if (!attrs) return {};
  if (Array.isArray(attrs)) {
    const out: Record<string, unknown> = {};
    for (const item of attrs) {
      if (item && typeof item.key === "string") {
        out[item.key] = unwrapOtelValue(item.value);
      }
    }
    return out;
  }
  return attrs as Record<string, unknown>;
}

/**
 * Converts OpenTelemetry spans (OTel `gen_ai.*` semantic conventions or Arize/Phoenix
 * OpenInference `llm.*` / `tool.*` attributes, either flat JSON or OTLP `resourceSpans`)
 * into a redacted `Trace` ready for `draftCaseFromTrace` and trajectory assertions.
 */
export function fromOtelTrace(
  input: OtelTraceInput,
  opts: ExternalTraceImportOptions = {},
): Trace {
  let spans: ReadonlyArray<OtelSpan> = [];
  let explicitTraceId: string | undefined;

  if (Array.isArray(input)) {
    spans = input;
  } else if ("spans" in input) {
    spans = input.spans;
    explicitTraceId = input.traceId;
  } else if ("resourceSpans" in input) {
    const collected: OtelSpan[] = [];
    for (const rs of input.resourceSpans) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const sp of ss.spans ?? []) collected.push(sp);
      }
    }
    spans = collected;
  }

  if (spans.length === 0) {
    throw new RangeError("fromOtelTrace requires at least one OTel span.");
  }

  const traceId = explicitTraceId ?? spans[0]?.traceId ?? `otel_${spans[0]!.spanId}`;
  const fallbackMs = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
  const steps: NormalizedRawStep[] = [];
  const fallbackPrompts: string[] = [];
  let rootOutput: string | undefined;
  let rootCrashed = false;

  for (const sp of spans) {
    const attrs = normalizeOtelAttributes(sp.attributes);
    const startMs = parseTimestampMs(sp.startTimeUnixNano ?? sp.startTime, fallbackMs);
    const endMs = parseTimestampMs(sp.endTimeUnixNano ?? sp.endTime, startMs + 10);

    const statusCode = sp.status?.code;
    const isErrorStatus =
      statusCode === 2 ||
      (typeof statusCode === "string" && statusCode.toUpperCase().includes("ERROR"));
    const errMsg = isErrorStatus ? sp.status?.message || String(attrs["exception.message"] ?? "span error") : undefined;

    const opName = String(attrs["gen_ai.operation.name"] ?? "").toLowerCase();
    const oiKind = String(attrs["openinference.span.kind"] ?? "").toUpperCase();

    const isTool =
      opName === "execute_tool" ||
      oiKind === "TOOL" ||
      oiKind === "RETRIEVER" ||
      typeof attrs["gen_ai.tool.name"] === "string" ||
      typeof attrs["tool.name"] === "string";

    const isModel =
      !isTool &&
      (opName === "chat" ||
        opName === "text_completion" ||
        opName === "generate_content" ||
        oiKind === "LLM" ||
        typeof attrs["gen_ai.request.model"] === "string" ||
        typeof attrs["llm.model_name"] === "string");

    if (isTool) {
      const toolName = String(
        attrs["gen_ai.tool.name"] ?? attrs["tool.name"] ?? sp.name.replace(/^tool[:./]/i, ""),
      );
      const rawArgs =
        attrs["gen_ai.tool.call.arguments"] ??
        attrs["tool.parameters"] ??
        attrs["input.value"] ??
        {};
      const rawResult =
        attrs["gen_ai.tool.call.result"] ??
        attrs["retrieval.documents"] ??
        attrs["output.value"];
      const idem =
        typeof attrs["gen_ai.tool.idempotency_key"] === "string"
          ? attrs["gen_ai.tool.idempotency_key"]
          : undefined;

      steps.push({
        kind: "tool",
        startMs,
        endMs,
        toolName,
        args: rawArgs,
        result: rawResult,
        errorMessage: errMsg,
        idempotencyKey: idem,
      });
    } else if (isModel) {
      const reqModel = String(
        attrs["gen_ai.request.model"] ?? attrs["llm.model_name"] ?? sp.name,
      );
      const retModel = String(
        attrs["gen_ai.response.model"] ?? reqModel,
      );
      const rawFinish = Array.isArray(attrs["gen_ai.response.finish_reasons"])
        ? (attrs["gen_ai.response.finish_reasons"] as unknown[])[0]
        : attrs["gen_ai.response.finish_reason"] ?? attrs["llm.finish_reason"];

      const promptTexts = extractMessagesText(
        attrs["gen_ai.input.messages"] ?? attrs["gen_ai.prompt"] ?? attrs["input.value"],
        "user",
      );
      if (fallbackPrompts.length === 0 && promptTexts.length > 0) {
        fallbackPrompts.push(...promptTexts);
      }

      const assistantTexts = extractMessagesText(
        attrs["gen_ai.output.messages"] ?? attrs["gen_ai.completion"] ?? attrs["output.value"],
        "assistant",
      );
      const outText =
        assistantTexts[assistantTexts.length - 1] ??
        (typeof attrs["output.value"] === "string" ? attrs["output.value"] : "");

      steps.push({
        kind: "model",
        startMs,
        endMs,
        requestedModel: reqModel,
        returnedModel: retModel,
        finishReason: normalizeFinishReason(rawFinish, isErrorStatus),
        outputText: outText,
        inputTokens: Number(
          attrs["gen_ai.usage.input_tokens"] ??
            attrs["gen_ai.usage.prompt_tokens"] ??
            attrs["llm.token_count.prompt"] ??
            0,
        ),
        outputTokens: Number(
          attrs["gen_ai.usage.output_tokens"] ??
            attrs["gen_ai.usage.completion_tokens"] ??
            attrs["llm.token_count.completion"] ??
            0,
        ),
        costUsd: Number(attrs["gen_ai.usage.cost_usd"] ?? attrs["llm.cost.total"] ?? 0),
      });
    } else {
      // Root / chain / agent span: capture user input & final output if present
      const uTexts = extractMessagesText(attrs["input.value"] ?? attrs["gen_ai.prompt"], "user");
      if (fallbackPrompts.length === 0 && uTexts.length > 0) fallbackPrompts.push(...uTexts);
      const oTexts = extractMessagesText(attrs["output.value"] ?? attrs["gen_ai.completion"], "assistant");
      if (!sp.parentSpanId) {
        if (oTexts.length > 0) rootOutput = oTexts[oTexts.length - 1];
        if (isErrorStatus) rootCrashed = true;
      }
    }
  }

  return assembleImportedTrace(
    {
      traceId,
      steps,
      fallbackUserPrompts: fallbackPrompts,
      finalOutputText: rootOutput,
      crashed: rootCrashed,
    },
    opts,
  );
}

/* ------------------------------------------------------------------ */
/* 2. Langfuse Trace JSON Importer                                    */
/* ------------------------------------------------------------------ */

export interface LangfuseObservation {
  id: string;
  type: "GENERATION" | "TOOL" | "SPAN" | "EVENT" | "AGENT" | "RETRIEVER" | string;
  name?: string;
  startTime?: string | number;
  endTime?: string | number;
  model?: string;
  input?: unknown;
  output?: unknown;
  level?: "DEBUG" | "DEFAULT" | "WARNING" | "ERROR" | string;
  statusMessage?: string | null;
  usage?: {
    input?: number;
    output?: number;
    promptTokens?: number;
    completionTokens?: number;
  };
  usageDetails?: Record<string, number>;
  calculatedTotalCost?: number | null;
  totalCost?: number | null;
  metadata?: Record<string, unknown> | null;
}

export interface LangfuseTraceExport {
  id: string;
  timestamp?: string | number;
  name?: string;
  input?: unknown;
  output?: unknown;
  observations: ReadonlyArray<LangfuseObservation>;
}

/**
 * Converts a Langfuse Trace export (`id`, `input`, `output`, `observations[]`)
 * into a redacted `Trace`.
 */
export function fromLangfuseTrace(
  lfTrace: LangfuseTraceExport,
  opts: ExternalTraceImportOptions = {},
): Trace {
  const baseMs = parseTimestampMs(lfTrace.timestamp, Date.UTC(2026, 0, 1, 0, 0, 0, 0));
  const fallbackPrompts = extractMessagesText(lfTrace.input, "user");
  const rootOutputs = extractMessagesText(lfTrace.output, "assistant");

  const steps: NormalizedRawStep[] = [];
  for (let i = 0; i < lfTrace.observations.length; i++) {
    const obs = lfTrace.observations[i]!;
    const startMs = parseTimestampMs(obs.startTime, baseMs + i * 10);
    const endMs = parseTimestampMs(obs.endTime, startMs + 10);
    const obsType = obs.type.toUpperCase();
    const isErr = String(obs.level ?? "").toUpperCase() === "ERROR";
    const meta = obs.metadata ?? {};

    if (obsType === "GENERATION") {
      if (fallbackPrompts.length === 0) {
        fallbackPrompts.push(...extractMessagesText(obs.input, "user"));
      }
      const outTexts = extractMessagesText(obs.output, "assistant");
      const outText =
        outTexts[outTexts.length - 1] ??
        (typeof obs.output === "string" ? obs.output : "");
      const rawFinish =
        meta.finishReason ??
        meta.finish_reason ??
        (obs.output && typeof obs.output === "object"
          ? (obs.output as Record<string, unknown>).finish_reason
          : undefined);

      steps.push({
        kind: "model",
        startMs,
        endMs,
        requestedModel: obs.model ?? obs.name ?? "unknown",
        returnedModel:
          (typeof meta.returnedModel === "string" ? meta.returnedModel : obs.model) ?? "unknown",
        finishReason: normalizeFinishReason(rawFinish, isErr),
        outputText: outText,
        inputTokens:
          obs.usage?.input ??
          obs.usage?.promptTokens ??
          obs.usageDetails?.input ??
          0,
        outputTokens:
          obs.usage?.output ??
          obs.usage?.completionTokens ??
          obs.usageDetails?.output ??
          0,
        reasoningTokens: obs.usageDetails?.reasoning,
        costUsd: Number(obs.calculatedTotalCost ?? obs.totalCost ?? 0),
      });
    } else if (
      obsType === "TOOL" ||
      obsType === "RETRIEVER" ||
      (obsType === "SPAN" && Boolean(meta.tool))
    ) {
      steps.push({
        kind: "tool",
        startMs,
        endMs,
        toolName: String(meta.tool ?? obs.name ?? "unknown_tool"),
        args: obs.input ?? {},
        result: obs.output,
        errorMessage: isErr ? obs.statusMessage || "Langfuse observation level=ERROR" : undefined,
        idempotencyKey:
          typeof meta.idempotencyKey === "string" ? meta.idempotencyKey : undefined,
      });
    }
  }

  return assembleImportedTrace(
    {
      traceId: lfTrace.id,
      steps,
      fallbackUserPrompts: fallbackPrompts,
      finalOutputText: rootOutputs[rootOutputs.length - 1],
    },
    opts,
  );
}

/* ------------------------------------------------------------------ */
/* 3. LangSmith Run Tree JSON Importer                                */
/* ------------------------------------------------------------------ */

export interface LangSmithRunExport {
  id: string;
  trace_id?: string;
  name: string;
  run_type: "chain" | "llm" | "tool" | "retriever" | string;
  start_time?: string | number;
  end_time?: string | number;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown> | null;
  error?: string | null;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_cost?: number | null;
  extra?: {
    metadata?: Record<string, unknown>;
    invocation_params?: Record<string, unknown>;
  };
  child_runs?: ReadonlyArray<LangSmithRunExport>;
}

function flattenLangSmithRuns(root: LangSmithRunExport, acc: LangSmithRunExport[] = []): LangSmithRunExport[] {
  acc.push(root);
  for (const child of root.child_runs ?? []) {
    flattenLangSmithRuns(child, acc);
  }
  return acc;
}

/**
 * Converts a LangSmith Run tree (nested `child_runs` or flat array of runs)
 * into a redacted `Trace`, mapping `llm` runs to `model_turn` and both
 * `tool` and `retriever` runs to `tool_call`.
 */
export function fromLangSmithRun(
  input: LangSmithRunExport | ReadonlyArray<LangSmithRunExport>,
  opts: ExternalTraceImportOptions = {},
): Trace {
  const allRuns = Array.isArray(input)
    ? input.flatMap((r) => flattenLangSmithRuns(r))
    : flattenLangSmithRuns(input as LangSmithRunExport);

  if (allRuns.length === 0) {
    throw new RangeError("fromLangSmithRun requires at least one LangSmith run.");
  }

  const root = allRuns[0]!;
  const traceId = root.trace_id ?? root.id;
  const baseMs = parseTimestampMs(root.start_time, Date.UTC(2026, 0, 1, 0, 0, 0, 0));
  const fallbackPrompts = extractMessagesText(root.inputs, "user");
  const rootOutputs = extractMessagesText(root.outputs, "assistant");

  const steps: NormalizedRawStep[] = [];
  for (let i = 0; i < allRuns.length; i++) {
    const r = allRuns[i]!;
    const startMs = parseTimestampMs(r.start_time, baseMs + i * 10);
    const endMs = parseTimestampMs(r.end_time, startMs + 10);
    const rType = r.run_type.toLowerCase();
    const hasErr = typeof r.error === "string" && r.error.trim().length > 0;

    if (rType === "llm") {
      const meta = r.extra?.metadata ?? {};
      const inv = r.extra?.invocation_params ?? {};
      const modelName = String(
        meta.ls_model_name ?? inv.model ?? inv.model_name ?? r.name ?? "unknown",
      );
      // Extract LLM generation text & finish_reason from LangSmith `outputs.generations`
      let genText = "";
      let finishReasonRaw: unknown;
      const gens = r.outputs?.generations;
      if (Array.isArray(gens) && gens.length > 0) {
        const firstGen = Array.isArray(gens[0]) ? gens[0][0] : gens[0];
        if (firstGen && typeof firstGen === "object") {
          const gRec = firstGen as Record<string, unknown>;
          if (typeof gRec.text === "string") genText = gRec.text;
          else if (gRec.message && typeof gRec.message === "object") {
            const msgRec = gRec.message as Record<string, unknown>;
            const kwargs = (msgRec.kwargs as Record<string, unknown> | undefined) ?? msgRec;
            if (typeof kwargs.content === "string") genText = kwargs.content;
            const respMeta = (kwargs.response_metadata as Record<string, unknown> | undefined) ?? {};
            finishReasonRaw = respMeta.finish_reason ?? respMeta.stop_reason;
          }
          const genInfo = (gRec.generation_info as Record<string, unknown> | undefined) ?? {};
          finishReasonRaw = finishReasonRaw ?? genInfo.finish_reason ?? genInfo.stop_reason;
        }
      }
      if (!genText) {
        const extracted = extractMessagesText(r.outputs, "assistant");
        genText = extracted[extracted.length - 1] ?? "";
      }

      steps.push({
        kind: "model",
        startMs,
        endMs,
        requestedModel: modelName,
        returnedModel: modelName,
        finishReason: normalizeFinishReason(finishReasonRaw, hasErr),
        outputText: genText,
        inputTokens: r.prompt_tokens ?? 0,
        outputTokens: r.completion_tokens ?? 0,
        costUsd: Number(r.total_cost ?? 0),
      });
    } else if (rType === "tool" || rType === "retriever") {
      const toolName =
        rType === "retriever" && !/(search|retriev|rag|vector|lookup|kb)/i.test(r.name)
          ? `retriever_${r.name}`
          : r.name;
      const rawOutput =
        r.outputs && "output" in r.outputs && Object.keys(r.outputs).length === 1
          ? r.outputs.output
          : r.outputs;
      steps.push({
        kind: "tool",
        startMs,
        endMs,
        toolName,
        args: r.inputs ?? {},
        result: hasErr ? undefined : rawOutput ?? undefined,
        errorMessage: hasErr ? r.error! : undefined,
      });
    }
  }

  return assembleImportedTrace(
    {
      traceId,
      steps,
      fallbackUserPrompts: fallbackPrompts,
      finalOutputText: rootOutputs[rootOutputs.length - 1],
      crashed: Boolean(root.error) && steps.every((s) => !s.errorMessage),
    },
    opts,
  );
}

export * from './agent-under-test.js';

/* ================================================================== */
/* Eval Suite Report Exporters (OpenTelemetry OTLP & Langfuse Batch)  */
/* ================================================================== */

export interface OtelAttribute {
  key: string;
  value: OtelAttributeValue;
}

export interface OtelExportSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtelAttribute[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtelMetricDataPoint {
  timeUnixNano: string;
  asDouble?: number;
  asInt?: string;
  attributes: OtelAttribute[];
}

export interface OtelExportMetric {
  name: string;
  unit?: string;
  gauge: {
    dataPoints: OtelMetricDataPoint[];
  };
}

export interface OtelEvalReportExport {
  resourceSpans: Array<{
    resource: { attributes: OtelAttribute[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtelExportSpan[];
    }>;
  }>;
  resourceMetrics: Array<{
    resource: { attributes: OtelAttribute[] };
    scopeMetrics: Array<{
      scope: { name: string; version: string };
      metrics: OtelExportMetric[];
    }>;
  }>;
}

function deterministicHexId(seed: string, length: number): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, length);
}

function otelAttr(key: string, value: string | number | boolean, asInt = false): OtelAttribute {
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  if (typeof value === "number") {
    return asInt
      ? { key, value: { intValue: String(Math.round(value)) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: value } };
}

/**
 * Exports an `EvalSuiteReport` into an OTLP-compatible JSON payload containing
 * a root suite span, per-case child spans, and suite-level OTel gauge metrics.
 */
export function exportSuiteReportToOtel(report: EvalSuiteReport): OtelEvalReportExport {
  const baseMs = parseTimestampMs(report.generatedAt, Date.UTC(2026, 0, 1, 0, 0, 0, 0));
  const suiteDurationMs = Math.max(1, Math.round(report.totals.latencyMs.total));
  const startNano = (BigInt(baseMs) * 1_000_000n).toString();
  const endNano = (BigInt(baseMs + suiteDurationMs) * 1_000_000n).toString();

  const traceId = deterministicHexId(`${report.suiteName}|${report.generatedAt}|${report.mode}`, 32);
  const rootSpanId = deterministicHexId(`${traceId}|root`, 16);

  const rootAttributes: OtelAttribute[] = [
    otelAttr("eval.suite_name", report.suiteName),
    otelAttr("eval.mode", report.mode),
    otelAttr("eval.verdict", report.gate.verdict),
    otelAttr("eval.pass_rate", report.totals.overallPassRate),
    otelAttr("eval.raw_run_pass_rate", report.totals.rawRunPassRate),
    otelAttr("eval.wilson_low", report.totals.pooledWilson.low),
    otelAttr("eval.wilson_high", report.totals.pooledWilson.high),
    otelAttr("eval.simulated", report.evidenceMode !== "real"),
    otelAttr("eval.evidence_mode", report.evidenceMode),
    otelAttr("eval.cases_total", report.totals.cases, true),
    otelAttr("eval.runs_total", report.totals.runs, true),
    otelAttr("gen_ai.usage.input_tokens", report.totals.tokens.input, true),
    otelAttr("gen_ai.usage.output_tokens", report.totals.tokens.output, true),
    otelAttr("eval.cost_usd", report.totals.costUsd),
  ];

  const rootSpan: OtelExportSpan = {
    traceId,
    spanId: rootSpanId,
    name: `eval.suite:${report.suiteName}`,
    kind: 1,
    startTimeUnixNano: startNano,
    endTimeUnixNano: endNano,
    attributes: rootAttributes,
    status: {
      code: report.gate.passed ? 1 : 2,
      ...(report.gate.reasons[0] ? { message: report.gate.reasons[0] } : {}),
    },
  };

  let cursorMs = baseMs;
  const caseSpans: OtelExportSpan[] = report.cases.map((c, idx) => {
    const durMs = Math.max(1, Math.round(c.latencyMs.total));
    const caseStartMs = cursorMs;
    const caseEndMs = caseStartMs + durMs;
    cursorMs = caseEndMs;

    const attrs: OtelAttribute[] = [
      otelAttr("eval.case_id", c.id),
      otelAttr("eval.case_title", c.title),
      otelAttr("eval.priority", c.priority),
      otelAttr("eval.category", c.category),
      otelAttr("eval.pass_rate", c.passRate),
      otelAttr("eval.passes", c.passes, true),
      otelAttr("eval.total_runs", c.total, true),
      otelAttr("eval.wilson_low", c.wilson.low),
      otelAttr("eval.wilson_high", c.wilson.high),
      otelAttr("eval.triage", c.triageLabel),
      otelAttr("eval.simulated", c.isSimulated),
      otelAttr("gen_ai.usage.input_tokens", c.tokens.input, true),
      otelAttr("gen_ai.usage.output_tokens", c.tokens.output, true),
      otelAttr("eval.cost_usd", c.costUsd),
      otelAttr("eval.latency_mean_ms", c.latencyMs.mean),
    ];
    if (c.primaryFailureLayer) {
      attrs.push(otelAttr("eval.primary_failure_layer", c.primaryFailureLayer));
    }

    const allPassed = c.passes === c.total && c.budgetTrips.length === 0;
    return {
      traceId,
      spanId: deterministicHexId(`${traceId}|case|${idx}|${c.id}`, 16),
      parentSpanId: rootSpanId,
      name: `eval.case:${c.id}`,
      kind: 1,
      startTimeUnixNano: (BigInt(caseStartMs) * 1_000_000n).toString(),
      endTimeUnixNano: (BigInt(caseEndMs) * 1_000_000n).toString(),
      attributes: attrs,
      status: {
        code: allPassed ? 1 : 2,
        ...(c.failureReasons[0] ? { message: c.failureReasons[0] } : {}),
      },
    };
  });

  const resourceAttributes: OtelAttribute[] = [
    otelAttr("service.name", "production-agent-testing-kit"),
    otelAttr("eval.suite_name", report.suiteName),
    otelAttr("eval.mode", report.mode),
  ];

  const metricAttrs: OtelAttribute[] = [
    otelAttr("eval.suite_name", report.suiteName),
    otelAttr("eval.mode", report.mode),
    otelAttr("eval.verdict", report.gate.verdict),
  ];

  const metrics: OtelExportMetric[] = [
    {
      name: "eval.suite.pass_rate",
      unit: "1",
      gauge: {
        dataPoints: [
          {
            timeUnixNano: endNano,
            asDouble: report.totals.overallPassRate,
            attributes: metricAttrs,
          },
        ],
      },
    },
    {
      name: "eval.suite.cost_usd",
      unit: "USD",
      gauge: {
        dataPoints: [
          {
            timeUnixNano: endNano,
            asDouble: report.totals.costUsd,
            attributes: metricAttrs,
          },
        ],
      },
    },
    {
      name: "eval.suite.latency_p95_ms",
      unit: "ms",
      gauge: {
        dataPoints: [
          {
            timeUnixNano: endNano,
            asDouble: report.totals.latencyMs.p95,
            attributes: metricAttrs,
          },
        ],
      },
    },
    {
      name: "eval.suite.runs_total",
      unit: "{run}",
      gauge: {
        dataPoints: [
          {
            timeUnixNano: endNano,
            asInt: String(report.totals.runs),
            attributes: metricAttrs,
          },
        ],
      },
    },
  ];

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: "production-agent-testing-kit", version: "1.0.0" },
            spans: [rootSpan, ...caseSpans],
          },
        ],
      },
    ],
    resourceMetrics: [
      {
        resource: { attributes: resourceAttributes },
        scopeMetrics: [
          {
            scope: { name: "production-agent-testing-kit", version: "1.0.0" },
            metrics,
          },
        ],
      },
    ],
  };
}

export interface LangfuseTraceCreateBody {
  id: string;
  name: string;
  timestamp: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface LangfuseScoreCreateBody {
  id: string;
  traceId: string;
  name: string;
  value: number | string;
  dataType: "NUMERIC" | "BOOLEAN" | "CATEGORICAL";
  comment?: string;
}

export type LangfuseIngestionEvent =
  | {
      id: string;
      type: "trace-create";
      timestamp: string;
      body: LangfuseTraceCreateBody;
    }
  | {
      id: string;
      type: "score-create";
      timestamp: string;
      body: LangfuseScoreCreateBody;
    };

export interface LangfuseEvalReportExport {
  batch: LangfuseIngestionEvent[];
  metadata: {
    suiteName: string;
    mode: EvalSuiteReport["mode"];
    verdict: EvalSuiteReport["gate"]["verdict"];
    generatedAt: string;
    evidenceMode: EvalSuiteReport["evidenceMode"];
  };
}

/**
 * Exports an `EvalSuiteReport` into a Langfuse `/api/public/ingestion` batch payload
 * containing suite & per-case trace events and structured score events.
 */
export function exportSuiteReportToLangfuse(report: EvalSuiteReport): LangfuseEvalReportExport {
  const timestamp = report.generatedAt;
  const suiteTraceId = `eval-suite-${deterministicHexId(`${report.suiteName}|${timestamp}|${report.mode}`, 24)}`;
  const batch: LangfuseIngestionEvent[] = [];

  batch.push({
    id: `evt-${deterministicHexId(`${suiteTraceId}|trace`, 16)}`,
    type: "trace-create",
    timestamp,
    body: {
      id: suiteTraceId,
      name: report.suiteName,
      timestamp,
      tags: ["agent-eval", report.mode, report.gate.verdict.toLowerCase()],
      metadata: {
        mode: report.mode,
        verdict: report.gate.verdict,
        evidenceMode: report.evidenceMode,
        overallPassRate: report.totals.overallPassRate,
        cases: report.totals.cases,
        runs: report.totals.runs,
        costUsd: report.totals.costUsd,
        tokens: report.totals.tokens,
      },
    },
  });

  batch.push({
    id: `evt-${deterministicHexId(`${suiteTraceId}|score|pass_rate`, 16)}`,
    type: "score-create",
    timestamp,
    body: {
      id: `score-${deterministicHexId(`${suiteTraceId}|pass_rate`, 16)}`,
      traceId: suiteTraceId,
      name: "eval_suite_pass_rate",
      value: report.totals.overallPassRate,
      dataType: "NUMERIC",
      comment: `Suite pass rate ${(report.totals.overallPassRate * 100).toFixed(1)}% (${report.totals.passes}/${report.totals.runs} runs, 95% CI [${(report.gate.suiteCi.low * 100).toFixed(1)}%, ${(report.gate.suiteCi.high * 100).toFixed(1)}%])`,
    },
  });

  batch.push({
    id: `evt-${deterministicHexId(`${suiteTraceId}|score|gate`, 16)}`,
    type: "score-create",
    timestamp,
    body: {
      id: `score-${deterministicHexId(`${suiteTraceId}|gate`, 16)}`,
      traceId: suiteTraceId,
      name: "eval_release_gate",
      value: report.gate.passed ? 1 : 0,
      dataType: "BOOLEAN",
      comment: report.gate.reasons.join("; ") || `Gate verdict: ${report.gate.verdict}`,
    },
  });

  for (const c of report.cases) {
    const caseTraceId = `eval-case-${deterministicHexId(`${suiteTraceId}|${c.id}`, 24)}`;

    batch.push({
      id: `evt-${deterministicHexId(`${caseTraceId}|trace`, 16)}`,
      type: "trace-create",
      timestamp,
      body: {
        id: caseTraceId,
        name: `eval.case:${c.id}`,
        timestamp,
        tags: ["agent-eval", c.priority, c.triageLabel, ...(c.isSimulated ? ["simulated"] : [])],
        metadata: {
          suiteTraceId,
          caseId: c.id,
          title: c.title,
          priority: c.priority,
          category: c.category,
          triage: c.triageLabel,
          simulated: c.isSimulated,
          passes: c.passes,
          total: c.total,
          costUsd: c.costUsd,
          tokens: c.tokens,
        },
      },
    });

    const failureNote =
      c.failureReasons.length > 0 ? ` | Failures: ${c.failureReasons[0]}` : "";
    batch.push({
      id: `evt-${deterministicHexId(`${caseTraceId}|score|pass_rate`, 16)}`,
      type: "score-create",
      timestamp,
      body: {
        id: `score-${deterministicHexId(`${caseTraceId}|pass_rate`, 16)}`,
        traceId: caseTraceId,
        name: "eval_case_pass_rate",
        value: c.passRate,
        dataType: "NUMERIC",
        comment: `${c.id}: ${c.passes}/${c.total} passed (Wilson 95% CI [${(c.wilson.low * 100).toFixed(1)}%, ${(c.wilson.high * 100).toFixed(1)}%])${failureNote}`,
      },
    });

    batch.push({
      id: `evt-${deterministicHexId(`${caseTraceId}|score|triage`, 16)}`,
      type: "score-create",
      timestamp,
      body: {
        id: `score-${deterministicHexId(`${caseTraceId}|triage`, 16)}`,
        traceId: caseTraceId,
        name: "eval_case_triage",
        value: c.triageLabel,
        dataType: "CATEGORICAL",
        comment: `Triage=${c.triageLabel}, priority=${c.priority}, simulated=${c.isSimulated}`,
      },
    });
  }

  return {
    batch,
    metadata: {
      suiteName: report.suiteName,
      mode: report.mode,
      verdict: report.gate.verdict,
      generatedAt: report.generatedAt,
      evidenceMode: report.evidenceMode,
    },
  };
}

/* ================================================================== */
/* Observability Push Helpers (OTLP HTTP & Langfuse Ingestion)        */
/* ================================================================== */

export interface PushReportResult {
  status: number;
  ok: boolean;
  url: string;
}

export interface PushOtelReportOptions {
  /** Full OTLP HTTP JSON endpoint (defaults to `process.env.OTEL_EXPORTER_OTLP_ENDPOINT`). */
  endpoint?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

/**
 * POST an `OtelEvalReportExport` JSON payload to an OTLP HTTP endpoint.
 */
export async function pushOtelReport(
  payload: OtelEvalReportExport,
  opts: PushOtelReportOptions = {},
): Promise<PushReportResult> {
  const rawEndpoint = opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!rawEndpoint || rawEndpoint.trim().length === 0) {
    throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT or opts.endpoint is required for pushOtelReport.");
  }
  const url = rawEndpoint.trim().replace(/\/+$/, "");
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const res = await fetchWithRetry(
    fetchFn,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(payload),
    },
    {
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
      retryBaseDelayMs: opts.retryBaseDelayMs,
    },
  );
  if (!res.ok) {
    const detail = await readErrorBodySnippet(res);
    throw new Error(detail ? `OTel push HTTP ${res.status}: ${detail}` : `OTel push HTTP ${res.status}`);
  }
  return { status: res.status, ok: res.ok, url };
}

export interface PushLangfuseReportOptions {
  /** Langfuse base URL (defaults to `process.env.LANGFUSE_BASE_URL` or `https://cloud.langfuse.com`). */
  baseUrl?: string;
  /** Langfuse public key (defaults to `process.env.LANGFUSE_PUBLIC_KEY`). */
  publicKey?: string;
  /** Langfuse secret key (defaults to `process.env.LANGFUSE_SECRET_KEY`). */
  secretKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

/**
 * POST a `LangfuseEvalReportExport` batch to `${baseUrl}/api/public/ingestion` with Basic auth.
 */
export async function pushLangfuseReport(
  payload: LangfuseEvalReportExport,
  opts: PushLangfuseReportOptions = {},
): Promise<PushReportResult> {
  const baseUrl = (opts.baseUrl ?? process.env.LANGFUSE_BASE_URL ?? "https://cloud.langfuse.com")
    .trim()
    .replace(/\/+$/, "");
  const publicKey = opts.publicKey ?? process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = opts.secretKey ?? process.env.LANGFUSE_SECRET_KEY;
  if (!publicKey || !secretKey) {
    throw new Error(
      "LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY (or opts.publicKey/opts.secretKey) are required for pushLangfuseReport.",
    );
  }
  const url = `${baseUrl}/api/public/ingestion`;
  const auth = Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64");
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const res = await fetchWithRetry(
    fetchFn,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({ batch: payload.batch }),
    },
    {
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries ?? (opts.fetchImpl ? 0 : 2),
      retryBaseDelayMs: opts.retryBaseDelayMs,
    },
  );
  if (!res.ok) {
    const detail = await readErrorBodySnippet(res);
    throw new Error(
      detail ? `Langfuse push HTTP ${res.status}: ${detail}` : `Langfuse push HTTP ${res.status}`,
    );
  }
  return { status: res.status, ok: res.ok, url };
}
