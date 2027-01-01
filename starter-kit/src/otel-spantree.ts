// otel-spantree.ts: Zero-dependency in-memory OpenTelemetry SpanProcessor,
// SpanTree traversal, declarative SpanQuery matchers (Pydantic Evals style),
// and conversion to Trace using OTel GenAI semantic conventions.

import { SCHEMA_VERSION } from "./schemas.js";
import type { FinishReason, Trace, TraceEvent } from "./schemas.js";

export type HrTime = [number, number];

/** Structural interface accepting both OTel SDK `ReadableSpan` and plain JSON spans. */
export interface OtelReadableSpanLike {
  name: string;
  spanContext?: () => { traceId: string; spanId: string };
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  startTime?: HrTime | number;
  endTime?: HrTime | number;
  startTimeMs?: number;
  endTimeMs?: number;
  durationMs?: number;
  status?: { code?: number | string; message?: string };
  attributes?: Record<string, unknown>;
}

export interface NormalizedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  statusCode: "ok" | "error" | "unset";
  statusMessage?: string;
  attributes: Record<string, unknown>;
  children: NormalizedSpan[];
}

export interface SpanQuery {
  nameEquals?: string;
  nameContains?: string;
  status?: "ok" | "error" | "unset";
  attributes?: Record<string, unknown>;
  minDurationMs?: number;
  maxDurationMs?: number;
  someDescendant?: SpanQuery;
  noDescendantHas?: SpanQuery;
}

export type SpanAssertion =
  | { kind: "has_matching_span"; query: SpanQuery; label?: string }
  | { kind: "span_count"; query?: SpanQuery; min?: number; max?: number }
  | { kind: "span_duration_percentile"; percentile: number; maxMs: number; query?: SpanQuery }
  | { kind: "max_error_spans"; value: number; query?: SpanQuery }
  | { kind: "max_model_requests"; value: number };

function toMs(raw?: HrTime | number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return raw;
  return raw[0] * 1000 + raw[1] / 1e6;
}

function normalizeStatus(status?: { code?: number | string; message?: string }): {
  statusCode: "ok" | "error" | "unset";
  statusMessage?: string;
} {
  const code = status?.code;
  if (code === 2 || code === "ERROR" || code === "error") {
    return { statusCode: "error", statusMessage: status?.message };
  }
  if (code === 1 || code === "OK" || code === "ok") {
    return { statusCode: "ok", statusMessage: status?.message };
  }
  return { statusCode: "unset", statusMessage: status?.message };
}

function normalizeSpan(raw: OtelReadableSpanLike, idx: number): NormalizedSpan {
  const ctx = raw.spanContext?.();
  const traceId = ctx?.traceId ?? raw.traceId ?? "otel-trace";
  const spanId = ctx?.spanId ?? raw.spanId ?? `span-${idx + 1}`;
  const startTimeMs = raw.startTimeMs ?? toMs(raw.startTime) ?? 0;
  const endTimeMs =
    raw.endTimeMs ?? toMs(raw.endTime) ?? (raw.durationMs !== undefined ? startTimeMs + raw.durationMs : startTimeMs);
  const durationMs = raw.durationMs ?? Math.max(0, endTimeMs - startTimeMs);
  const { statusCode, statusMessage } = normalizeStatus(raw.status);
  return {
    traceId,
    spanId,
    parentSpanId: raw.parentSpanId,
    name: raw.name,
    startTimeMs,
    endTimeMs,
    durationMs,
    statusCode,
    ...(statusMessage !== undefined ? { statusMessage } : {}),
    attributes: raw.attributes ? { ...raw.attributes } : {},
    children: [],
  };
}

function matchesQuery(span: NormalizedSpan, query: SpanQuery, descendantsOf: (id: string) => NormalizedSpan[]): boolean {
  if (query.nameEquals !== undefined && span.name !== query.nameEquals) return false;
  if (query.nameContains !== undefined && !span.name.includes(query.nameContains)) return false;
  if (query.status !== undefined && span.statusCode !== query.status) return false;
  if (query.minDurationMs !== undefined && span.durationMs < query.minDurationMs) return false;
  if (query.maxDurationMs !== undefined && span.durationMs > query.maxDurationMs) return false;
  if (query.attributes) {
    for (const [k, v] of Object.entries(query.attributes)) {
      if (span.attributes[k] !== v) return false;
    }
  }
  if (query.someDescendant) {
    const desc = descendantsOf(span.spanId);
    if (!desc.some((d) => matchesQuery(d, query.someDescendant!, descendantsOf))) return false;
  }
  if (query.noDescendantHas) {
    const desc = descendantsOf(span.spanId);
    if (desc.some((d) => matchesQuery(d, query.noDescendantHas!, descendantsOf))) return false;
  }
  return true;
}

export interface SpanTreeToTraceOptions {
  traceId?: string;
  runId?: string;
  environment?: Trace["environment"];
  agent?: Trace["agent"];
}

/** Hierarchical queryable view over captured OpenTelemetry spans. */
export class SpanTree {
  readonly roots: NormalizedSpan[];
  private readonly list: NormalizedSpan[];
  private readonly byId = new Map<string, NormalizedSpan>();

  constructor(rawSpans: ReadonlyArray<OtelReadableSpanLike>) {
    this.list = rawSpans.map((s, i) => normalizeSpan(s, i));
    for (const s of this.list) this.byId.set(s.spanId, s);
    this.roots = [];
    for (const s of this.list) {
      if (s.parentSpanId && this.byId.has(s.parentSpanId)) {
        this.byId.get(s.parentSpanId)!.children.push(s);
      } else {
        this.roots.push(s);
      }
    }
  }

  all(): NormalizedSpan[] {
    return [...this.list];
  }

  findDescendants(spanId: string, query?: SpanQuery): NormalizedSpan[] {
    const root = this.byId.get(spanId);
    if (!root) return [];
    const collected: NormalizedSpan[] = [];
    const stack = [...root.children];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      collected.push(cur);
      for (const ch of cur.children) stack.push(ch);
    }
    return query ? collected.filter((s) => matchesQuery(s, query, (id) => this.findDescendants(id))) : collected;
  }

  find(query: SpanQuery): NormalizedSpan[] {
    return this.list.filter((s) => matchesQuery(s, query, (id) => this.findDescendants(id)));
  }

  first(query: SpanQuery): NormalizedSpan | undefined {
    return this.find(query)[0];
  }

  any(query: SpanQuery): boolean {
    return this.first(query) !== undefined;
  }

  errorSpans(query?: SpanQuery): NormalizedSpan[] {
    const base = query ? this.find(query) : this.list;
    return base.filter((s) => s.statusCode === "error");
  }

  durationPercentile(p: number, query?: SpanQuery): number {
    const spans = query ? this.find(query) : this.list;
    if (spans.length === 0) return 0;
    const sorted = spans.map((s) => s.durationMs).sort((a, b) => a - b);
    const clamped = Math.min(100, Math.max(0, p));
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((clamped / 100) * sorted.length) - 1));
    return sorted[idx]!;
  }

  /** Converts OTel GenAI semantic-convention spans into our canonical `Trace` format. */
  toTrace(opts: SpanTreeToTraceOptions = {}): Trace {
    const ordered = [...this.list].sort((a, b) => a.startTimeMs - b.startTimeMs);
    const events: TraceEvent[] = [];
    let finalText = "";
    let hasError = false;

    for (const s of ordered) {
      const op = String(s.attributes["gen_ai.operation.name"] ?? "");
      const at = new Date(s.startTimeMs || Date.now()).toISOString();
      const agentId = s.attributes["gen_ai.agent.name"] ? String(s.attributes["gen_ai.agent.name"]) : undefined;

      if (op === "execute_tool" || s.name.startsWith("execute_tool")) {
        const toolName = String(s.attributes["gen_ai.tool.name"] ?? s.name.replace(/^execute_tool\s*/, "") ?? "tool");
        const isErr = s.statusCode === "error";
        if (isErr) hasError = true;
        events.push({
          seq: events.length,
          at,
          type: "tool_call",
          ...(agentId ? { agentId } : {}),
          callId: String(s.attributes["gen_ai.tool.call.id"] ?? s.spanId),
          tool: toolName,
          sideEffect: "read",
          args: s.attributes["gen_ai.tool.call.arguments"] ?? {},
          attempt: 1,
          status: isErr ? "error" : "ok",
          result: s.attributes["gen_ai.tool.call.result"],
          ...(isErr ? { error: { code: "otel_error", message: s.statusMessage ?? "span error" } } : {}),
          durationMs: s.durationMs,
        });
      } else if (op === "chat" || op === "generate_content" || s.name.startsWith("chat")) {
        const reqModel = String(s.attributes["gen_ai.request.model"] ?? "unknown");
        const retModel = String(s.attributes["gen_ai.response.model"] ?? reqModel);
        const outputText = String(s.attributes["gen_ai.completion"] ?? s.attributes["gen_ai.response.text"] ?? "");
        if (outputText) finalText = outputText;
        const finishRaw = String(s.attributes["gen_ai.response.finish_reasons"] ?? "stop");
        const finishReason: FinishReason =
          finishRaw === "length" || finishRaw === "tool_use" || finishRaw === "content_filter" || finishRaw === "error"
            ? finishRaw
            : "stop";
        events.push({
          seq: events.length,
          at,
          type: "model_turn",
          ...(agentId ? { agentId } : {}),
          requestedModel: reqModel,
          returnedModel: retModel,
          finishReason,
          outputText,
          requestedToolCallIds: [],
          usage: {
            inputTokens: Number(s.attributes["gen_ai.usage.input_tokens"] ?? 0),
            outputTokens: Number(s.attributes["gen_ai.usage.output_tokens"] ?? 0),
          },
          costUsd: Number(s.attributes["gen_ai.usage.cost_usd"] ?? 0),
          latencyMs: s.durationMs,
        });
      }
    }

    const start = ordered[0]?.startTimeMs ?? 0;
    const end = ordered.reduce((mx, s) => Math.max(mx, s.endTimeMs), start);
    return {
      schemaVersion: SCHEMA_VERSION,
      traceId: opts.traceId ?? ordered[0]?.traceId ?? "otel-trace",
      runId: opts.runId ?? "otel-run",
      environment: opts.environment ?? "ci",
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      agent: opts.agent ?? { gitSha: "otel", promptHash: "otel", toolsetHash: "otel" },
      redaction: { applied: false, ruleset: "none" },
      events,
      outcome: { status: hasError ? "completed" : "completed", finalText },
    };
  }
}

/**
 * In-memory OpenTelemetry `SpanProcessor` (no Docker, no collector, no `@opentelemetry/*` dep).
 * Attach to any OTel SDK tracer provider or call `onEnd(span)` directly inside Vitest.
 */
export class InMemoryOtelSpanProcessor {
  private readonly spans: OtelReadableSpanLike[] = [];

  onStart(_span: OtelReadableSpanLike): void {
    // Recorded on end once duration, status, and attributes are finalized.
  }

  onEnd(span: OtelReadableSpanLike): void {
    this.spans.push(span);
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}

  getSpans(): OtelReadableSpanLike[] {
    return [...this.spans];
  }

  reset(): void {
    this.spans.length = 0;
  }

  buildSpanTree(): SpanTree {
    return new SpanTree(this.spans);
  }

  toTrace(opts?: SpanTreeToTraceOptions): Trace {
    return this.buildSpanTree().toTrace(opts);
  }
}

/** Evaluates declarative `SpanAssertion`s over a `SpanTree`. Returns problems (`[]` = pass). */
export function evaluateSpanAssertions(tree: SpanTree, assertions: SpanAssertion[]): string[] {
  const problems: string[] = [];
  for (const a of assertions) {
    switch (a.kind) {
      case "has_matching_span": {
        if (!tree.any(a.query)) {
          problems.push(`has_matching_span${a.label ? ` (${a.label})` : ""}: no span matched query`);
        }
        break;
      }
      case "span_count": {
        const count = a.query ? tree.find(a.query).length : tree.all().length;
        if (a.min !== undefined && count < a.min) {
          problems.push(`span_count: matched ${count} span(s), expected >= ${a.min}`);
        }
        if (a.max !== undefined && count > a.max) {
          problems.push(`span_count: matched ${count} span(s), expected <= ${a.max}`);
        }
        break;
      }
      case "span_duration_percentile": {
        const value = tree.durationPercentile(a.percentile, a.query);
        if (value > a.maxMs) {
          problems.push(`span_duration_percentile(p${a.percentile}): ${value.toFixed(1)}ms > maxMs ${a.maxMs}ms`);
        }
        break;
      }
      case "max_error_spans": {
        const errs = tree.errorSpans(a.query).length;
        if (errs > a.value) {
          problems.push(`max_error_spans: ${errs} error span(s) > limit ${a.value}`);
        }
        break;
      }
      case "max_model_requests": {
        const modelReqs = tree
          .all()
          .filter(
            (s) =>
              s.attributes["gen_ai.operation.name"] === "chat" ||
              s.attributes["gen_ai.operation.name"] === "generate_content" ||
              s.name.startsWith("chat"),
          ).length;
        if (modelReqs > a.value) {
          problems.push(`max_model_requests: ${modelReqs} model request span(s) > limit ${a.value}`);
        }
        break;
      }
    }
  }
  return problems;
}
