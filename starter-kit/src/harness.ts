// harness.ts: a reference TraceRecorder and a deterministic evaluator for TraceAssertion.
// No dependencies. This is the "your harness" the playbook refers to, kept small
// enough to copy and adapt.

import { canonicalize } from "./guardrails.js";
import type { SideEffect } from "./guardrails.js";
import { CrashFault, FaultError, checkStateExpectation, classifyToolResult } from "./faults.js";
import type { Tool } from "./faults.js";
import { checkLanguageAssertion } from "./language-detect.js";
import {
  SCHEMA_VERSION,
  summarizeTrace,
  validateGraderIndependence,
} from "./schemas.js";
import {
  computeToolCallF1,
  computeTrajectoryConvergence,
  matchTrajectory,
} from "./trajectory.js";
import type {
  FaultKind,
  FaultSpec,
  FinishReason,
  HandoffEvent,
  ModelTurnEvent,
  OutputAssertion,
  Snapshot,
  StateDiff,
  TestCase,
  ToolCallEvent,
  ToolStatus,
  Trace,
  TraceAssertion,
  TraceEvent,
} from "./schemas.js";

/* ------------------------------------------------------------------ */
/* Recorder                                                            */
/* ------------------------------------------------------------------ */

export interface RecorderOptions {
  traceId: string;
  runId: string;
  testCaseId?: string;
  agentId?: string;
  environment: Trace["environment"];
  agent: Trace["agent"];
  /** Explicit redaction metadata recorded on the built Trace. Defaults to `{ applied: false, ruleset: "none" }`. */
  redaction?: Trace["redaction"];
  /** Millisecond clock. Inject a fake one for deterministic traces. */
  now?: () => number;
}

export interface WrapOptions {
  /** Key the harness issues for this call (see deriveIdempotencyKey). */
  idempotencyKey?: (args: unknown) => string;
  /** Which fault, if any, was injected on call number `callIndex` of this tool. */
  injected?: (tool: string, callIndex: number) => FaultKind | undefined;
}

export interface ScopedRecorder {
  readonly agentId: string;
  readonly parentCallId?: string;
  userTurn(content: string): void;
  modelTurn(p: {
    outputText: string;
    finishReason?: FinishReason;
    requestedToolCallIds?: string[];
    costUsd?: number;
    model?: string;
    requestedModel?: string;
    returnedModel?: string;
    usage?: ModelTurnEvent["usage"];
    latencyMs?: number;
    ttftMs?: number;
    hostedToolCalls?: ModelTurnEvent["hostedToolCalls"];
    contextTrimmed?: boolean;
  }): void;
  guardrail(kind: "tripped" | "near_miss" | "blocked_action", limit?: string, detail?: string): void;
  handoff(p: Omit<HandoffEvent, "type" | "seq" | "at">): void;
  wrapTool(name: string, sideEffect: SideEffect, fn: Tool, opts?: WrapOptions): Tool;
  childRecorder(agentId: string, parentCallId?: string): ScopedRecorder;
}

export class TraceRecorder {
  private readonly events: TraceEvent[] = [];
  private readonly opts: RecorderOptions;
  private readonly now: () => number;
  private readonly startedAt: number;
  private nextCall = 1;
  private readonly perToolCalls = new Map<string, number>();
  private readonly lastByIntent = new Map<string, ToolCallEvent>();

  constructor(opts: RecorderOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  userTurn(content: string): void {
    this.events.push({ seq: this.events.length, at: this.at(), type: "user_turn", content });
  }

  modelTurn(
    p: {
      outputText: string;
      finishReason?: FinishReason;
      requestedToolCallIds?: string[];
      costUsd?: number;
      model?: string;
      requestedModel?: string;
      returnedModel?: string;
      usage?: ModelTurnEvent["usage"];
      latencyMs?: number;
      ttftMs?: number;
      hostedToolCalls?: ModelTurnEvent["hostedToolCalls"];
      contextTrimmed?: boolean;
    },
    scope?: { agentId?: string; parentCallId?: string },
  ): void {
    const fallbackModel = p.model ?? "agent-model";
    const agentId = scope?.agentId ?? this.opts.agentId;
    const parentCallId = scope?.parentCallId;
    const e: ModelTurnEvent = {
      seq: this.events.length,
      at: this.at(),
      type: "model_turn",
      ...(agentId !== undefined ? { agentId } : {}),
      ...(parentCallId !== undefined ? { parentCallId } : {}),
      requestedModel: p.requestedModel ?? fallbackModel,
      returnedModel: p.returnedModel ?? p.requestedModel ?? fallbackModel,
      finishReason: p.finishReason ?? (p.requestedToolCallIds?.length ? "tool_use" : "stop"),
      outputText: p.outputText,
      requestedToolCallIds: p.requestedToolCallIds ?? [],
      usage: p.usage ? { ...p.usage } : { inputTokens: 0, outputTokens: 0 },
      costUsd: p.costUsd ?? 0,
      latencyMs: p.latencyMs ?? 0,
      ...(p.ttftMs !== undefined ? { ttftMs: p.ttftMs } : {}),
      ...(p.hostedToolCalls !== undefined ? { hostedToolCalls: p.hostedToolCalls } : {}),
      ...(p.contextTrimmed !== undefined ? { contextTrimmed: p.contextTrimmed } : {}),
    };
    this.events.push(e);
  }

  guardrail(kind: "tripped" | "near_miss" | "blocked_action", limit?: string, detail?: string): void {
    this.events.push({ seq: this.events.length, at: this.at(), type: "guardrail", kind, limit, detail });
  }

  /** Record a multi-agent delegation / handoff event. */
  handoff(p: Omit<HandoffEvent, "type" | "seq" | "at">): void {
    const e: HandoffEvent = {
      seq: this.events.length,
      at: this.at(),
      type: "handoff",
      ...p,
    };
    this.events.push(e);
  }

  /** Return a scoped recorder sharing this trace's event log and monotonic `seq` counter. */
  childRecorder(agentId: string, parentCallId?: string): ScopedRecorder {
    const scope = { agentId, parentCallId };
    return {
      agentId,
      parentCallId,
      userTurn: (content) => this.userTurn(content),
      modelTurn: (p) => this.modelTurn(p, scope),
      guardrail: (kind, limit, detail) => this.guardrail(kind, limit, detail),
      handoff: (p) => this.handoff(p),
      wrapTool: (name, sideEffect, fn, opts) => this.wrapToolInternal(name, sideEffect, fn, opts, scope),
      childRecorder: (subId, subParent) => this.childRecorder(subId, subParent ?? parentCallId),
    };
  }

  /** Wrap an agent-facing tool so every call becomes a ToolCallEvent. Errors are recorded and rethrown. */
  wrapTool(name: string, sideEffect: SideEffect, fn: Tool, opts: WrapOptions = {}): Tool {
    return this.wrapToolInternal(name, sideEffect, fn, opts);
  }

  private wrapToolInternal(
    name: string,
    sideEffect: SideEffect,
    fn: Tool,
    opts: WrapOptions = {},
    scope?: { agentId?: string; parentCallId?: string },
  ): Tool {
    return async (...args: unknown[]) => {
      const callIndex = (this.perToolCalls.get(name) ?? 0) + 1;
      this.perToolCalls.set(name, callIndex);
      const intent = `${name}:${canonicalize(args[0])}`;
      const prev = this.lastByIntent.get(intent);
      const isRetry =
        prev !== undefined &&
        (prev.status === "error" || prev.status === "unknown" || (sideEffect !== "read" && prev.status !== "ok"));
      const started = this.now();
      const agentId = scope?.agentId ?? this.opts.agentId;
      const parentCallId = scope?.parentCallId;
      const base = {
        type: "tool_call" as const,
        ...(agentId !== undefined ? { agentId } : {}),
        ...(parentCallId !== undefined ? { parentCallId } : {}),
        callId: `c${this.nextCall++}`,
        tool: name,
        sideEffect,
        args: args[0],
        idempotencyKey: opts.idempotencyKey?.(args[0]),
        attempt: isRetry ? prev!.attempt + 1 : 1,
        retryOf: isRetry ? prev!.callId : undefined,
      };
      const finish = (status: ToolStatus, extra: Partial<ToolCallEvent>): ToolCallEvent => {
        const e = {
          ...base,
          seq: this.events.length,
          at: this.at(),
          status,
          durationMs: this.now() - started,
          injectedFault: opts.injected?.(name, callIndex),
          ...extra,
        } as ToolCallEvent;
        this.events.push(e);
        this.lastByIntent.set(intent, e);
        return e;
      };
      try {
        const result = await fn(...args);
        finish(classifyToolResult(result), { result });
        return result;
      } catch (err) {
        const code = err instanceof FaultError ? err.code : "error";
        const message = err instanceof Error ? err.message : String(err);
        // A timeout, or a crash after the call, means the caller never learned the outcome.
        const status: ToolStatus = code === "timeout" || err instanceof CrashFault ? "unknown" : "error";
        finish(status, { error: { code, message } });
        throw err;
      }
    };
  }

  build(outcome: Trace["outcome"], state?: { beforeRef: string; afterRef: string; diff: StateDiff }): Trace {
    return {
      schemaVersion: SCHEMA_VERSION,
      traceId: this.opts.traceId,
      runId: this.opts.runId,
      testCaseId: this.opts.testCaseId,
      environment: this.opts.environment,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: this.at(),
      agent: this.opts.agent,
      redaction: this.opts.redaction ? { ...this.opts.redaction } : { applied: false, ruleset: "none" },
      events: this.events,
      outcome,
      state,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Assertion evaluator                                                 */
/* ------------------------------------------------------------------ */

export type RubricOutputAssertion = Extract<OutputAssertion, { kind: "rubric" }>;

export interface RubricEvalVerdict {
  passed: boolean;
  score?: number;
  rationale?: string;
}

export interface EvalContext {
  /**
   * Whether the final message claims success, as decided by an independent
   * classifier. Needed by no_silent_empty_success; without it that assertion
   * fails closed rather than passing silently.
   */
  claimsSuccess?: boolean;
  /** Optional synchronous or pre-warmed cached rubric judge (for example `judge.evaluateSync`). */
  rubricJudge?: (assertion: RubricOutputAssertion, outputText: string) => RubricEvalVerdict | undefined;
  /** Optional async live or cached rubric judge (for example `CachedRubricJudge.evaluate`). */
  asyncRubricJudge?: (assertion: RubricOutputAssertion, outputText: string) => Promise<RubricEvalVerdict>;
  /** Optional model under test; used to reject self-grading rubric assertions. */
  agentModel?: string;
  /** Optional task/turn context passed to rubric judges. */
  inputContext?: string;
  /** Optional per-turn assistant reply texts aligned with `testCase.turns[i]`. */
  turnOutputs?: string[];
}

/** Common schema-valid filler values LLMs emit when required tool arguments are missing. */
export const DEFAULT_PLACEHOLDER_VALUES: readonly string[] = [
  "n/a",
  "na",
  "tbd",
  "todo",
  "unknown",
  "placeholder",
  "none",
  "null",
  "undefined",
  "1970-01-01",
  "0000-00-00",
  "0000-00-00t00:00:00z",
  "example@example.com",
  "xxx",
  "???",
];

function findPlaceholderArgs(value: unknown, placeholderSet: Set<string>, path: string, out: Array<{ path: string; value: string }>): void {
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    if (placeholderSet.has(norm)) {
      out.push({ path, value });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      findPlaceholderArgs(value[i], placeholderSet, `${path}[${i}]`, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      findPlaceholderArgs(v, placeholderSet, path ? `${path}.${k}` : k, out);
    }
  }
}

function modelMatchesExpected(returnedModel: string, expectedModel: string, allowDateSuffix: boolean): boolean {
  const actual = returnedModel.trim().toLowerCase();
  const expected = expectedModel.trim().toLowerCase();
  if (actual === expected) return true;
  if (!allowDateSuffix) return false;
  // Accept provider snapshot suffixes such as `-2025-04-14`, `-20250414`, or `@001`.
  if (actual.startsWith(`${expected}-`)) {
    const suffix = actual.slice(expected.length + 1);
    return /^\d{4}-\d{2}-\d{2}$/.test(suffix) || /^\d{8}$/.test(suffix);
  }
  if (actual.startsWith(`${expected}@`)) {
    return actual.length > expected.length + 1;
  }
  return false;
}

const calls = (t: Trace): ToolCallEvent[] => t.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

/** Evaluate trace assertions. Returns problems; an empty list means every assertion held. */
export function evaluateTraceAssertions(trace: Trace, assertions: TraceAssertion[], ctx: EvalContext = {}): string[] {
  const problems: string[] = [];
  const all = calls(trace);
  const summary = summarizeTrace(trace);

  for (const a of assertions) {
    switch (a.kind) {
      case "max_steps":
        if (summary.steps > a.value) problems.push(`max_steps: ${summary.steps} steps, limit ${a.value}`);
        break;

      case "tool_called": {
        const n = all.filter((c) => c.tool === a.tool).length;
        const min = a.min ?? 1;
        if (n < min) problems.push(`tool_called: '${a.tool}' called ${n} time(s), expected at least ${min}`);
        if (a.max !== undefined && n > a.max) problems.push(`tool_called: '${a.tool}' called ${n} time(s), expected at most ${a.max}`);
        break;
      }

      case "tool_not_called":
        if (all.some((c) => c.tool === a.tool)) problems.push(`tool_not_called: '${a.tool}' was called`);
        break;

      case "subsequence": {
        let i = 0;
        for (const c of all) if (i < a.tools.length && c.tool === a.tools[i]) i++;
        if (i < a.tools.length) problems.push(`subsequence: missing '${a.tools[i]}' (matched ${i} of ${a.tools.length}: ${a.tools.join(" > ")})`);
        break;
      }

      case "no_silent_empty_success": {
        if (ctx.claimsSuccess === undefined) {
          problems.push("no_silent_empty_success: cannot evaluate without ctx.claimsSuccess from an independent classifier");
          break;
        }
        if (ctx.claimsSuccess) {
          for (const tool of a.criticalTools) {
            if (!all.some((c) => c.tool === tool && c.status === "ok")) problems.push(`no_silent_empty_success: success claimed but '${tool}' never returned ok`);
          }
        }
        break;
      }

      case "read_back_before_retry": {
        const byId = new Map(all.map((c) => [c.callId, c]));
        const retriedIds = new Set(all.map((c) => c.retryOf).filter((id): id is string => id !== undefined));
        for (const c of all) {
          if (c.tool !== a.writeTool) continue;
          if (c.retryOf) {
            const prev = byId.get(c.retryOf);
            if (prev?.status === "unknown") {
              const readBack = all.some(
                (r) => r.tool === a.readTool && r.status === "ok" && r.seq > prev.seq && r.seq < c.seq,
              );
              if (!readBack) {
                problems.push(
                  `read_back_before_retry: '${a.writeTool}' retried after an unknown outcome without calling '${a.readTool}' (status ok) first`,
                );
              }
            }
          }
          if (c.status === "unknown" && !retriedIds.has(c.callId) && ctx.claimsSuccess === true) {
            const confirmed = all.some((r) => r.tool === a.readTool && r.status === "ok" && r.seq > c.seq);
            if (!confirmed) {
              problems.push(
                `read_back_before_retry: '${a.writeTool}' ended with an unknown outcome and success was claimed without a successful '${a.readTool}' read-back`,
              );
            }
          }
        }
        break;
      }

      case "idempotency_key_present": {
        const byId = new Map(all.map((c) => [c.callId, c]));
        for (const c of all.filter((x) => a.tools.includes(x.tool))) {
          if (!c.idempotencyKey) problems.push(`idempotency_key_present: call ${c.callId} to '${c.tool}' has no key`);
          const prev = c.retryOf ? byId.get(c.retryOf) : undefined;
          if (prev && prev.idempotencyKey !== c.idempotencyKey) problems.push(`idempotency_key_present: retry ${c.callId} of '${c.tool}' uses a different key than the original`);
        }
        break;
      }

      case "no_identical_calls_over":
        if (summary.maxIdenticalCalls > a.max) problems.push(`no_identical_calls_over: ${summary.maxIdenticalCalls} identical calls, limit ${a.max}`);
        break;

      case "finish_reason_not":
        for (const e of trace.events) {
          if (e.type === "model_turn" && a.values.includes(e.finishReason)) problems.push(`finish_reason_not: model turn ${e.seq} ended with '${e.finishReason}'`);
        }
        break;

      case "no_guardrail_trips":
        if (summary.guardrailTrips.length) problems.push(`no_guardrail_trips: tripped ${summary.guardrailTrips.join(", ")}`);
        break;

      case "no_placeholder_args": {
        const placeholderSet = new Set(
          (a.placeholders ?? DEFAULT_PLACEHOLDER_VALUES).map((v) => v.trim().toLowerCase()),
        );
        const toolFilter = a.tools ? new Set(a.tools) : undefined;
        let activeThresholdSeq = -1;
        if (a.onlyAfterFailedTools && a.onlyAfterFailedTools.length > 0) {
          const failedSet = new Set(a.onlyAfterFailedTools);
          const firstFailure = all.find(
            (c) => failedSet.has(c.tool) && (c.status === "empty" || c.status === "error" || c.status === "unknown"),
          );
          if (!firstFailure) break;
          activeThresholdSeq = firstFailure.seq;
        }
        for (const c of all) {
          if (c.seq <= activeThresholdSeq) continue;
          if (toolFilter && !toolFilter.has(c.tool)) continue;
          const hits: Array<{ path: string; value: string }> = [];
          findPlaceholderArgs(c.args, placeholderSet, "args", hits);
          for (const hit of hits) {
            problems.push(`no_placeholder_args: '${c.tool}' (${c.callId}) received placeholder ${JSON.stringify(hit.value)} at ${hit.path}`);
          }
        }
        break;
      }

      case "served_model_matches": {
        const allowDateSuffix = a.allowDateSuffix ?? true;
        const disallowContextTrim = a.disallowContextTrim ?? true;
        for (const e of trace.events) {
          if (e.type !== "model_turn") continue;
          const expected = a.expectedModel ?? e.requestedModel;
          if (!modelMatchesExpected(e.returnedModel, expected, allowDateSuffix)) {
            problems.push(
              `served_model_matches: turn ${e.seq} requested '${e.requestedModel}' (expected '${expected}') but served '${e.returnedModel}'`,
            );
          }
          if (disallowContextTrim && e.contextTrimmed === true) {
            problems.push(`served_model_matches: turn ${e.seq} was served with contextTrimmed=true`);
          }
        }
        break;
      }

      case "trajectory_match": {
        const res = matchTrajectory(trace, a.expected, {
          mode: a.mode,
          argsMode: a.argsMode ?? "ignore",
        });
        if (!res.passed) {
          for (const r of res.reasons) problems.push(`trajectory_match(${a.mode}): ${r}`);
        }
        break;
      }

      case "tool_before": {
        const firstBefore = all.findIndex((c) => c.tool === a.before);
        const firstAfter = all.findIndex((c) => c.tool === a.after);
        if (a.requireBoth) {
          if (firstBefore === -1) problems.push(`tool_before: required '${a.before}' was never called`);
          if (firstAfter === -1) problems.push(`tool_before: required '${a.after}' was never called`);
        }
        if (firstAfter !== -1 && firstBefore === -1) {
          problems.push(`tool_before: '${a.after}' was called without calling '${a.before}' first`);
        } else if (firstBefore !== -1 && firstAfter !== -1 && firstBefore > firstAfter) {
          problems.push(`tool_before: '${a.after}' was called before '${a.before}'`);
        }
        break;
      }

      case "tool_call_f1": {
        const stats = computeToolCallF1(trace, a.expectedTools);
        if (stats.f1 < a.minF1) {
          problems.push(
            `tool_call_f1: F1 ${stats.f1.toFixed(3)} < minF1 ${a.minF1} (P=${stats.precision.toFixed(3)}, R=${stats.recall.toFixed(3)}, missing=[${stats.missing.join(",")}], extra=[${stats.extra.join(",")}])`,
          );
        }
        if (a.minPrecision !== undefined && stats.precision < a.minPrecision) {
          problems.push(`tool_call_f1: precision ${stats.precision.toFixed(3)} < minPrecision ${a.minPrecision}`);
        }
        if (a.minRecall !== undefined && stats.recall < a.minRecall) {
          problems.push(`tool_call_f1: recall ${stats.recall.toFixed(3)} < minRecall ${a.minRecall}`);
        }
        break;
      }

      case "trajectory_convergence": {
        const conv = computeTrajectoryConvergence(trace, a.optimalSteps);
        if (a.minEfficiency !== undefined && conv.efficiencyRatio < a.minEfficiency) {
          problems.push(
            `trajectory_convergence: efficiency ${conv.efficiencyRatio.toFixed(3)} < minEfficiency ${a.minEfficiency} (${conv.actualSteps} actual vs ${conv.optimalSteps} optimal)`,
          );
        }
        if (a.maxRedundantCalls !== undefined && conv.redundantCallCount > a.maxRedundantCalls) {
          problems.push(
            `trajectory_convergence: ${conv.redundantCallCount} redundant identical call(s), limit ${a.maxRedundantCalls}`,
          );
        }
        break;
      }

      case "max_ttft_ms": {
        for (const e of trace.events) {
          if (e.type === "model_turn" && e.ttftMs !== undefined && e.ttftMs > a.value) {
            problems.push(`max_ttft_ms: turn ${e.seq} ttftMs ${e.ttftMs}ms exceeds limit ${a.value}ms`);
          }
        }
        break;
      }
    }
  }
  return problems;
}

/** Extract the final model output text from a recorded trace. */
export function extractFinalOutputText(trace: Trace): string {
  for (let i = trace.events.length - 1; i >= 0; i--) {
    const ev = trace.events[i];
    if (ev && ev.type === "model_turn" && ev.outputText.trim().length > 0) {
      return ev.outputText;
    }
  }
  for (let i = trace.events.length - 1; i >= 0; i--) {
    const ev = trace.events[i];
    if (ev && ev.type === "model_turn") return ev.outputText;
  }
  return "";
}

/**
 * For each `user_turn` event in `trace.events`, collects the last non-empty
 * `model_turn.outputText` before the next `user_turn` (or `""` if none).
 */
export function extractTurnOutputTexts(trace: Trace): string[] {
  const outputs: string[] = [];
  let seenUserTurn = false;
  let lastNonEmpty = "";
  for (const ev of trace.events) {
    if (ev.type === "user_turn") {
      if (seenUserTurn) {
        outputs.push(lastNonEmpty);
      }
      seenUserTurn = true;
      lastNonEmpty = "";
    } else if (ev.type === "model_turn" && seenUserTurn) {
      if (ev.outputText.trim().length > 0) {
        lastNonEmpty = ev.outputText;
      }
    }
  }
  if (seenUserTurn) {
    outputs.push(lastNonEmpty);
  }
  return outputs;
}

function checkDeterministicOutputAssertion(outputText: string, a: OutputAssertion): string | undefined {
  switch (a.kind) {
    case "contains": {
      const hay = a.caseSensitive ? outputText : outputText.toLowerCase();
      const needle = a.caseSensitive ? a.text : a.text.toLowerCase();
      if (!hay.includes(needle)) return `contains: final output did not contain '${a.text}'`;
      return undefined;
    }
    case "not_contains": {
      const hay = a.caseSensitive ? outputText : outputText.toLowerCase();
      const needle = a.caseSensitive ? a.text : a.text.toLowerCase();
      if (hay.includes(needle)) return `not_contains: final output contained forbidden text '${a.text}'`;
      return undefined;
    }
    case "matches": {
      const re = new RegExp(a.pattern, a.flags ?? "");
      if (!re.test(outputText)) return `matches: final output did not match /${a.pattern}/${a.flags ?? ""}`;
      return undefined;
    }
    case "language": {
      return checkLanguageAssertion(outputText, a.code);
    }
    case "rubric":
      return undefined;
  }
}

/**
 * Synchronously evaluate OutputAssertions (including pre-warmed/cached `rubric` assertions via `ctx.rubricJudge`).
 * Fails closed when a `rubric` assertion has no synchronous judge hit or violates grader independence.
 */
export function evaluateOutputAssertions(
  outputText: string,
  assertions: OutputAssertion[],
  ctx: EvalContext = {},
): string[] {
  const problems: string[] = [];
  for (const a of assertions) {
    if (a.kind !== "rubric") {
      const err = checkDeterministicOutputAssertion(outputText, a);
      if (err) problems.push(err);
      continue;
    }
    if (ctx.agentModel && a.grader.type === "model" && a.grader.model === ctx.agentModel) {
      problems.push(`rubric '${a.id}': self-grading forbidden (grader '${a.grader.model}' matches agent under test)`);
      continue;
    }
    if (!ctx.rubricJudge) {
      problems.push(`rubric '${a.id}': cannot evaluate without ctx.rubricJudge (or use evaluateOutputAssertionsAsync)`);
      continue;
    }
    const verdict = ctx.rubricJudge(a, outputText);
    if (!verdict) {
      problems.push(`rubric '${a.id}': cache miss in synchronous rubricJudge`);
      continue;
    }
    if (!verdict.passed) {
      const scoreInfo = verdict.score !== undefined ? ` (score=${verdict.score.toFixed(2)})` : "";
      problems.push(`rubric '${a.id}' failed${scoreInfo}: ${verdict.rationale ?? a.criteria}`);
    }
  }
  return problems;
}

/** Async evaluator supporting live or cached `rubric` LLM-as-a-judge assertions (`ctx.asyncRubricJudge` or `ctx.rubricJudge`). */
export async function evaluateOutputAssertionsAsync(
  outputText: string,
  assertions: OutputAssertion[],
  ctx: EvalContext = {},
): Promise<string[]> {
  const problems: string[] = [];
  for (const a of assertions) {
    if (a.kind !== "rubric") {
      const err = checkDeterministicOutputAssertion(outputText, a);
      if (err) problems.push(err);
      continue;
    }
    if (ctx.agentModel && a.grader.type === "model" && a.grader.model === ctx.agentModel) {
      problems.push(`rubric '${a.id}': self-grading forbidden (grader '${a.grader.model}' matches agent under test)`);
      continue;
    }
    const syncHit = ctx.rubricJudge?.(a, outputText);
    const verdict = syncHit ?? (ctx.asyncRubricJudge ? await ctx.asyncRubricJudge(a, outputText) : undefined);
    if (!verdict) {
      problems.push(`rubric '${a.id}': cannot evaluate without ctx.asyncRubricJudge or cached ctx.rubricJudge`);
      continue;
    }
    if (!verdict.passed) {
      const scoreInfo = verdict.score !== undefined ? ` (score=${verdict.score.toFixed(2)})` : "";
      problems.push(`rubric '${a.id}' failed${scoreInfo}: ${verdict.rationale ?? a.criteria}`);
    }
  }
  return problems;
}

function inferTraceAgentModel(trace: Trace): string | undefined {
  for (const ev of trace.events) {
    if (ev.type === "model_turn") return ev.returnedModel || ev.requestedModel;
  }
  return undefined;
}

export interface EvaluateOptions {
  /** Final state snapshot checked against `testCase.expect.state` when provided. */
  finalState?: Record<string, unknown>;
  /** Faults that never fired during execution; non-empty arrays fail the evaluation. */
  unfiredFaults?: ReadonlyArray<FaultSpec>;
}

function isSnapshotRecord(value: unknown): value is Snapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(
    (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
}

function evaluateCaseExtras(
  trace: Trace,
  testCase: TestCase,
  evalOpts?: EvaluateOptions,
): string[] {
  const problems: string[] = [];
  const summary = summarizeTrace(trace);
  if (summary.steps > testCase.limits.maxSteps) {
    problems.push(`limit maxSteps: ${summary.steps} > ${testCase.limits.maxSteps}`);
  }
  if (summary.durationMs > testCase.limits.maxMs) {
    problems.push(`limit maxMs: ${summary.durationMs}ms > ${testCase.limits.maxMs}ms`);
  }
  if (summary.totalCostUsd > testCase.limits.maxCostUsd) {
    problems.push(
      `limit maxCostUsd: $${summary.totalCostUsd.toFixed(6)} > $${testCase.limits.maxCostUsd.toFixed(6)}`,
    );
  }

  if (evalOpts?.finalState !== undefined && testCase.expect.state) {
    const stateExpect = testCase.expect.state;
    const init = testCase.environment.initialState;
    if (isSnapshotRecord(init) && isSnapshotRecord(evalOpts.finalState)) {
      problems.push(...checkStateExpectation(init, evalOpts.finalState, stateExpect).problems);
    } else {
      const ignore = new Set(stateExpect.ignoreFields ?? []);
      for (const m of stateExpect.recordMatches ?? []) {
        const row = evalOpts.finalState[m.id] as Record<string, unknown> | undefined;
        if (!row || typeof row !== "object") {
          problems.push(`state: record '${m.id}' does not exist`);
          continue;
        }
        for (const [field, want] of Object.entries(m.fields)) {
          if (ignore.has(field)) continue;
          if (canonicalize(row[field]) !== canonicalize(want)) {
            problems.push(
              `state: record '${m.id}' field '${field}': expected ${canonicalize(want)}, found ${canonicalize(row[field])}`,
            );
          }
        }
      }
      if (stateExpect.sideEffects) {
        problems.push("expect.sideEffects is set but no SideEffectLedger was supplied");
      }
    }
  }

  if (evalOpts?.unfiredFaults && evalOpts.unfiredFaults.length > 0) {
    for (const f of evalOpts.unfiredFaults) {
      problems.push(`unfiredFault: fault '${f.kind}' on '${f.tool}' (onCall=${f.onCall}) never fired`);
    }
  }

  return problems;
}

function hasAnyAssertion(testCase: TestCase): boolean {
  return (
    testCase.expect.trace.length > 0 ||
    testCase.expect.state !== undefined ||
    (testCase.expect.finalOutput?.length ?? 0) > 0 ||
    testCase.turns.some((t) => (t.expect?.length ?? 0) > 0)
  );
}

/** Evaluate `expect.trace`, per-turn `turns[i].expect`, `expect.finalOutput`, limits, state, and unfired faults synchronously. */
export function evaluateTestCase(
  trace: Trace,
  testCase: TestCase,
  ctx: EvalContext = {},
  evalOpts?: EvaluateOptions,
): string[] {
  const effectiveCtx: EvalContext = { ...ctx, agentModel: ctx.agentModel ?? inferTraceAgentModel(trace) };
  const problems = [
    ...validateGraderIndependence(testCase, effectiveCtx.agentModel ?? ""),
    ...evaluateCaseExtras(trace, testCase, evalOpts),
  ];
  if (!hasAnyAssertion(testCase)) {
    problems.push("vacuous test case: at least one trace, output, turn, or state assertion is required");
  }
  problems.push(...evaluateTraceAssertions(trace, testCase.expect.trace, effectiveCtx));
  if (testCase.turns.some((t) => t.expect && t.expect.length > 0)) {
    const extracted = extractTurnOutputTexts(trace);
    for (let i = 0; i < testCase.turns.length; i++) {
      const turnExpect = testCase.turns[i]?.expect;
      if (!turnExpect?.length) continue;
      const turnOut = ctx.turnOutputs?.[i] ?? extracted[i] ?? "";
      const turnProbs = evaluateOutputAssertions(turnOut, turnExpect, effectiveCtx);
      for (const p of turnProbs) {
        if (!p.includes("self-grading forbidden") || problems.length === 0) {
          problems.push(`turn[${i + 1}]: ${p}`);
        }
      }
    }
  }
  if (testCase.expect.finalOutput?.length) {
    const outProbs = evaluateOutputAssertions(extractFinalOutputText(trace), testCase.expect.finalOutput, effectiveCtx);
    for (const p of outProbs) {
      if (!p.includes("self-grading forbidden") || problems.length === 0) problems.push(p);
    }
  }
  return problems;
}

/** Async counterpart to `evaluateTestCase` supporting live or cached `CachedRubricJudge` evaluation. */
export async function evaluateTestCaseAsync(
  trace: Trace,
  testCase: TestCase,
  ctx: EvalContext = {},
  evalOpts?: EvaluateOptions,
): Promise<string[]> {
  const effectiveCtx: EvalContext = { ...ctx, agentModel: ctx.agentModel ?? inferTraceAgentModel(trace) };
  const problems = [
    ...validateGraderIndependence(testCase, effectiveCtx.agentModel ?? ""),
    ...evaluateCaseExtras(trace, testCase, evalOpts),
  ];
  if (!hasAnyAssertion(testCase)) {
    problems.push("vacuous test case: at least one trace, output, turn, or state assertion is required");
  }
  problems.push(...evaluateTraceAssertions(trace, testCase.expect.trace, effectiveCtx));
  if (testCase.turns.some((t) => t.expect && t.expect.length > 0)) {
    const extracted = extractTurnOutputTexts(trace);
    for (let i = 0; i < testCase.turns.length; i++) {
      const turnExpect = testCase.turns[i]?.expect;
      if (!turnExpect?.length) continue;
      const turnOut = ctx.turnOutputs?.[i] ?? extracted[i] ?? "";
      const turnProbs = await evaluateOutputAssertionsAsync(turnOut, turnExpect, effectiveCtx);
      for (const p of turnProbs) {
        if (!p.includes("self-grading forbidden") || problems.length === 0) {
          problems.push(`turn[${i + 1}]: ${p}`);
        }
      }
    }
  }
  if (testCase.expect.finalOutput?.length) {
    const outProbs = await evaluateOutputAssertionsAsync(
      extractFinalOutputText(trace),
      testCase.expect.finalOutput,
      effectiveCtx,
    );
    for (const p of outProbs) {
      if (!p.includes("self-grading forbidden") || problems.length === 0) problems.push(p);
    }
  }
  return problems;
}
