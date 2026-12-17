// adapters.ts: bidirectional conversion between v1 AgentTrace (types.ts) and v2 Trace (schemas.ts),
// plus zero-dependency external observability trace importers (OpenTelemetry, Langfuse, LangSmith).

import { canonicalize, type SideEffect } from "./guardrails.js";
import { redactTrace } from "./pipeline.js";
import {
  SCHEMA_VERSION,
  type FinishReason as TraceFinishReason,
  type ModelTurnEvent as TraceModelTurnEvent,
  type ToolCallEvent as TraceToolCallEvent,
  type ToolStatus,
  type Trace,
  type TraceEvent,
} from "./schemas.js";
import type {
  AgentTrace,
  FinishReason as AgentFinishReason,
  ModelTurnEvent as AgentModelTurnEvent,
  ToolCallEvent as AgentToolCallEvent,
} from "./types.js";

export interface AgentTraceToTraceOptions {
  environment?: Trace["environment"];
  agent?: Trace["agent"];
  runId?: string;
  testCaseId?: string;
  userPrompt?: string;
  redaction?: Trace["redaction"];
  startedAt?: string;
}

export interface TraceToAgentTraceOptions {
  claimsSuccess?: boolean;
}

function toTraceFinishReason(reason: AgentFinishReason): TraceFinishReason {
  switch (reason) {
    case "stop":
    case "length":
    case "content_filter":
    case "error":
      return reason;
    case "tool_calls":
    case "tool_use":
      return "tool_use";
    default:
      return "other";
  }
}

function toAgentFinishReason(reason: TraceFinishReason): AgentFinishReason {
  return reason === "tool_use" ? "tool_calls" : reason;
}

/**
 * Convert a v1 `AgentTrace` into a v2 `Trace` with contiguous 0-based `seq` numbers,
 * monotonically ordered ISO timestamps, and retry / attempt links derived from tool intents.
 */
export function agentTraceToTrace(
  agentTrace: AgentTrace,
  opts: AgentTraceToTraceOptions = {},
): Trace {
  const meta = agentTrace.metadata ?? {};
  const environment: Trace["environment"] =
    opts.environment ??
    (meta.environment === "ci" || meta.environment === "staging" || meta.environment === "production"
      ? meta.environment
      : "ci");
  const agent: Trace["agent"] =
    opts.agent ??
    (meta.agent &&
    typeof meta.agent === "object" &&
    "gitSha" in meta.agent &&
    "promptHash" in meta.agent &&
    "toolsetHash" in meta.agent
      ? (meta.agent as Trace["agent"])
      : { gitSha: "unknown", promptHash: "unknown", toolsetHash: "unknown" });
  const runId =
    opts.runId ??
    (typeof meta.runId === "string" && meta.runId.length > 0 ? meta.runId : `run_${agentTrace.traceId}`);
  const testCaseId =
    opts.testCaseId ?? (typeof meta.testCaseId === "string" ? meta.testCaseId : undefined);
  const redaction: Trace["redaction"] =
    opts.redaction ??
    (meta.redaction &&
    typeof meta.redaction === "object" &&
    "applied" in meta.redaction &&
    "ruleset" in meta.redaction
      ? (meta.redaction as Trace["redaction"])
      : { applied: environment !== "production", ruleset: environment !== "production" ? "adapter-v1" : "none" });

  const parsedStart =
    opts.startedAt !== undefined
      ? Date.parse(opts.startedAt)
      : typeof meta.startedAt === "string"
        ? Date.parse(meta.startedAt)
        : NaN;
  const baseMs = !Number.isNaN(parsedStart) ? parsedStart : Date.UTC(2026, 0, 1, 0, 0, 0, 0);
  let clockMs = baseMs;
  const nextIso = (deltaMs = 10): string => {
    const iso = new Date(clockMs).toISOString();
    clockMs += Math.max(1, deltaMs);
    return iso;
  };

  const events: TraceEvent[] = [];
  const startedAt = new Date(baseMs).toISOString();

  // 1. User prompt turn
  events.push({
    seq: 0,
    at: nextIso(10),
    type: "user_turn",
    content: opts.userPrompt ?? agentTrace.input,
  });

  // Pre-build tool call events so we know their callIds when pairing with model turns.
  const lastByIntent = new Map<string, TraceToolCallEvent>();
  const preparedToolCalls: Array<Omit<TraceToolCallEvent, "seq" | "at"> & { rawDuration: number }> =
    agentTrace.toolCalls.map((tc, idx) => {
      const sideEffect: SideEffect = tc.isWrite ? "write" : "read";
      const intent = `${tc.name}:${canonicalize(tc.args)}`;
      const prev = lastByIntent.get(intent);
      const isRetry =
        prev !== undefined &&
        (prev.status === "error" || prev.status === "unknown" || (sideEffect !== "read" && prev.status !== "ok"));
      const callId = `c${idx + 1}`;
      const attempt = isRetry ? prev!.attempt + 1 : 1;
      const retryOf = isRetry ? prev!.callId : undefined;
      const errorObj =
        tc.status === "error"
          ? { code: "error", message: tc.error ?? "tool call error" }
          : tc.error !== undefined
            ? { code: tc.status === "unknown" ? "timeout" : "error", message: tc.error }
            : undefined;
      const durationMs = tc.durationMs ?? 10;

      const built: Omit<TraceToolCallEvent, "seq" | "at"> = {
        type: "tool_call",
        callId,
        tool: tc.name,
        sideEffect,
        args: structuredClone(tc.args),
        ...(tc.idempotencyKey !== undefined ? { idempotencyKey: tc.idempotencyKey } : {}),
        attempt,
        ...(retryOf !== undefined ? { retryOf } : {}),
        status: tc.status,
        ...(tc.result !== undefined ? { result: structuredClone(tc.result) } : {}),
        ...(errorObj !== undefined ? { error: errorObj } : {}),
        durationMs,
      };
      // Store a temporary placeholder with seq/at so subsequent retries can link to it.
      lastByIntent.set(intent, { ...built, seq: -1, at: startedAt });
      return { ...built, rawDuration: durationMs };
    });

  const pushTool = (p: (typeof preparedToolCalls)[number]) => {
    const { rawDuration, ...rest } = p;
    events.push({
      ...rest,
      seq: events.length,
      at: nextIso(rawDuration),
    });
  };

  const pushModel = (mt: AgentModelTurnEvent, callIds: string[]) => {
    const modelName =
      typeof meta.model === "string" && meta.model.length > 0 ? meta.model : "agent-model";
    const ev: TraceModelTurnEvent = {
      seq: events.length,
      at: nextIso(10),
      type: "model_turn",
      requestedModel: modelName,
      returnedModel: modelName,
      finishReason: toTraceFinishReason(mt.finishReason),
      outputText: mt.outputText,
      requestedToolCallIds: callIds,
      usage: {
        inputTokens: mt.promptTokens ?? 0,
        outputTokens: mt.completionTokens ?? 0,
        ...(mt.reasoningTokens !== undefined ? { reasoningTokens: mt.reasoningTokens } : {}),
      },
      costUsd: 0,
      latencyMs: 10,
    };
    events.push(ev);
  };

  // Interleave model turns and tool calls cleanly:
  // tool-requesting model turns each claim the next tool call(s); any remaining tool calls
  // appear before the final non-tool model turn (or at the end if all turns requested tools).
  const sortedTurns = [...agentTrace.modelTurns].sort((a, b) => a.step - b.step);
  let toolCursor = 0;

  if (sortedTurns.length === 0) {
    while (toolCursor < preparedToolCalls.length) {
      pushTool(preparedToolCalls[toolCursor++]);
    }
  } else {
    const toolTurnIndices = sortedTurns
      .map((t, idx) => (toTraceFinishReason(t.finishReason) === "tool_use" ? idx : -1))
      .filter((idx) => idx >= 0);

    for (let i = 0; i < sortedTurns.length; i++) {
      const mt = sortedTurns[i];
      const reason = toTraceFinishReason(mt.finishReason);
      const isLastToolTurn = toolTurnIndices.length > 0 && i === toolTurnIndices[toolTurnIndices.length - 1];
      const isFinalNonToolTurn = i === sortedTurns.length - 1 && reason !== "tool_use";

      if (isFinalNonToolTurn && toolTurnIndices.length === 0) {
        // v1 shorthand traces often record toolCalls + a single final 'stop' modelTurn.
        while (toolCursor < preparedToolCalls.length) {
          pushTool(preparedToolCalls[toolCursor++]);
        }
        pushModel(mt, []);
      } else if (reason === "tool_use") {
        const remainingToolTurns = toolTurnIndices.filter((idx) => idx >= i).length;
        const count =
          isLastToolTurn || remainingToolTurns <= 1
            ? Math.max(0, preparedToolCalls.length - toolCursor)
            : toolCursor < preparedToolCalls.length
              ? 1
              : 0;
        const batch = preparedToolCalls.slice(toolCursor, toolCursor + count);
        pushModel(
          mt,
          batch.map((b) => b.callId),
        );
        for (const b of batch) {
          pushTool(b);
          toolCursor++;
        }
      } else {
        pushModel(mt, []);
      }
    }
    while (toolCursor < preparedToolCalls.length) {
      pushTool(preparedToolCalls[toolCursor++]);
    }
  }

  const endedAt =
    typeof meta.endedAt === "string" && Date.parse(meta.endedAt) >= clockMs
      ? meta.endedAt
      : new Date(clockMs).toISOString();

  const outcomeStatus =
    meta.outcomeStatus === "stopped" || meta.outcomeStatus === "crashed" || meta.outcomeStatus === "completed"
      ? meta.outcomeStatus
      : "completed";
  const stoppedBy = typeof meta.stoppedBy === "string" ? meta.stoppedBy : undefined;

  return {
    schemaVersion: SCHEMA_VERSION,
    traceId: agentTrace.traceId,
    runId,
    ...(testCaseId !== undefined ? { testCaseId } : {}),
    environment,
    startedAt,
    endedAt,
    agent,
    redaction,
    events,
    outcome: {
      status: outcomeStatus,
      ...(outcomeStatus === "stopped" ? { stoppedBy: stoppedBy ?? "maxSteps" } : stoppedBy ? { stoppedBy } : {}),
      finalText: agentTrace.finalReply,
    },
  };
}

/**
 * Convert a v2 `Trace` into a v1 `AgentTrace` so v1 trajectory/schema assertions
 * (`assertFollowedTrajectory`, `assertNoSilentEmptySuccess`, `assertReadBackAfterWrite`,
 * `assertWriteIdempotency`, `assertValidToolSchemas`, `assertNoEmptyFinishReason`)
 * run directly against v2 recorded traces.
 */
export function traceToAgentTrace(
  trace: Trace,
  opts: TraceToAgentTraceOptions = {},
): AgentTrace {
  const userTurns = trace.events.filter((e) => e.type === "user_turn");
  const input = userTurns.map((u) => u.content).join("\n");

  const toolCalls: AgentToolCallEvent[] = trace.events
    .filter((e): e is TraceToolCallEvent => e.type === "tool_call")
    .map((e) => {
      const argsRecord: Record<string, unknown> =
        e.args && typeof e.args === "object" && !Array.isArray(e.args)
          ? (structuredClone(e.args) as Record<string, unknown>)
          : { value: structuredClone(e.args) };
      return {
        name: e.tool,
        args: argsRecord,
        status: e.status,
        ...(e.result !== undefined ? { result: structuredClone(e.result) } : {}),
        ...(e.error !== undefined ? { error: e.error.message } : {}),
        isWrite: e.sideEffect !== "read",
        ...(e.idempotencyKey !== undefined ? { idempotencyKey: e.idempotencyKey } : {}),
        durationMs: e.durationMs,
      };
    });

  const modelTurns: AgentModelTurnEvent[] = trace.events
    .filter((e): e is TraceModelTurnEvent => e.type === "model_turn")
    .map((e, idx) => ({
      step: idx + 1,
      finishReason: toAgentFinishReason(e.finishReason),
      outputText: e.outputText,
      promptTokens: e.usage.inputTokens,
      completionTokens: e.usage.outputTokens,
      ...(e.usage.reasoningTokens !== undefined ? { reasoningTokens: e.usage.reasoningTokens } : {}),
    }));

  return {
    traceId: trace.traceId,
    input,
    finalReply: trace.outcome.finalText,
    claimsSuccess: opts.claimsSuccess ?? false,
    toolCalls,
    modelTurns,
    totalSteps: modelTurns.length + toolCalls.length,
    metadata: {
      runId: trace.runId,
      ...(trace.testCaseId !== undefined ? { testCaseId: trace.testCaseId } : {}),
      environment: trace.environment,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
      agent: structuredClone(trace.agent),
      redaction: structuredClone(trace.redaction),
      outcomeStatus: trace.outcome.status,
      ...(trace.outcome.stoppedBy !== undefined ? { stoppedBy: trace.outcome.stoppedBy } : {}),
    },
  };
}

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
  if (result === null || result === undefined || result === "") return true;
  if (Array.isArray(result)) return result.length === 0;
  if (typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) return true;
    for (const k of ["results", "items", "documents", "chunks", "hits", "data"]) {
      if (keys.length === 1 && Array.isArray(rec[k]) && (rec[k] as unknown[]).length === 0) {
        return true;
      }
    }
  }
  return false;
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

function extractMessagesText(val: unknown, targetRole: "user" | "assistant"): string[] {
  const parsed = tryParseJson(val);
  if (typeof parsed === "string" && parsed.trim().length > 0) {
    return targetRole === "user" ? [parsed] : [parsed];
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
        if (matchesRole && typeof rec.content === "string" && rec.content.trim().length > 0) {
          texts.push(rec.content);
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
      if (typeof rec[key] === "string" && (rec[key] as string).trim().length > 0) {
        return [rec[key] as string];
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
 * into a redacted v2 `Trace` ready for `draftCaseFromTrace` and trajectory assertions.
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
 * into a redacted v2 `Trace`.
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
 * into a redacted v2 `Trace`, mapping `llm` runs to `model_turn` and both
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
