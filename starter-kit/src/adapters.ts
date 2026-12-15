// adapters.ts: bidirectional conversion between v1 AgentTrace (types.ts) and v2 Trace (schemas.ts).

import { canonicalize, type SideEffect } from "./guardrails.js";
import {
  SCHEMA_VERSION,
  type FinishReason as TraceFinishReason,
  type ModelTurnEvent as TraceModelTurnEvent,
  type ToolCallEvent as TraceToolCallEvent,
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

export * from './agent-under-test.js';
