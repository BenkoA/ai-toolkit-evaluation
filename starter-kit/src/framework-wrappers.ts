// framework-wrappers.ts: zero-peer-dependency duck-typed instrumentation wrappers
// for Vercel AI SDK (v3/v4/v5), MCP clients, and OpenAI Agents SDK / LangGraph.
// Written as erasable TypeScript (no enums, no parameter properties).

import {
  CrashFault,
  FaultInjector,
  classifyToolResult,
  deriveIdempotencyKey,
  withFaults,
} from "./faults.js";
import type { InjectedFaultRecord, Tool } from "./faults.js";
import { BudgetExceeded, RunBudget } from "./guardrails.js";
import type { SideEffect } from "./guardrails.js";
import { TraceRecorder } from "./harness.js";
import type { FaultKind, FinishReason } from "./schemas.js";

/* ------------------------------------------------------------------ */
/* Shared options & helpers                                            */
/* ------------------------------------------------------------------ */

export interface FrameworkWrapOptions {
  /** Tool names classified as sideEffect: "write". Default: "read". */
  writeTools?: ReadonlyArray<string>;
  /** Tool names classified as sideEffect: "destructive". Takes precedence over writeTools. */
  destructiveTools?: ReadonlyArray<string>;
  /** Optional custom idempotency key extractor. Falls back to deriveIdempotencyKey for non-read tools. */
  idempotencyKeyFromArgs?: (tool: string, args: unknown) => string | undefined;
  /** Run identifier used when deriving fallback idempotency keys for write/destructive tools. */
  runId?: string;
  /** Optional FaultInjector to apply to wrapped tool executions. */
  faults?: FaultInjector;
  /** Optional RunBudget to enforce step, cost, retry, and identical-call guardrails. */
  budget?: RunBudget;
  /** Optional predicate controlling whether RunBudget retries a failed read tool. */
  isRetryable?: (err: unknown) => boolean;
}

function resolveSideEffect(toolName: string, opts?: FrameworkWrapOptions): SideEffect {
  if (opts?.destructiveTools?.includes(toolName)) return "destructive";
  if (opts?.writeTools?.includes(toolName)) return "write";
  return "read";
}

function resolveIdempotencyKeyFn(
  toolName: string,
  sideEffect: SideEffect,
  opts?: FrameworkWrapOptions,
): ((args: unknown) => string) | undefined {
  const custom = opts?.idempotencyKeyFromArgs;
  const runId = opts?.runId ?? "default";
  if (!custom && sideEffect === "read") return undefined;
  return (args: unknown): string => {
    const provided = custom?.(toolName, args);
    if (provided !== undefined) return provided;
    return deriveIdempotencyKey(runId, toolName, args);
  };
}

/**
 * Normalize framework-specific finish reasons (Vercel AI SDK v3/v4/v5, OpenAI,
 * Anthropic, LangGraph, etc.) to the canonical Trace FinishReason union.
 */
export function normalizeFinishReason(
  reason: string | undefined,
  hasToolCalls = false,
): FinishReason {
  if (!reason) return hasToolCalls ? "tool_use" : "stop";
  const normalized = reason.trim().toLowerCase().replace(/-/g, "_");
  switch (normalized) {
    case "stop":
    case "end_turn":
    case "completed":
      return "stop";
    case "tool_calls":
    case "tool_call":
    case "tool_use":
    case "function_call":
      return "tool_use";
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return "length";
    case "content_filter":
    case "safety":
      return "content_filter";
    case "error":
    case "failed":
      return "error";
    default:
      return "other";
  }
}

async function runWithBudget<T>(
  budget: RunBudget | undefined,
  recorder: TraceRecorder,
  toolName: string,
  args: unknown,
  sideEffect: SideEffect,
  isRetryable: ((err: unknown) => boolean) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!budget) return run();
  try {
    return await budget.toolCall(toolName, args, () => run(), {
      sideEffect,
      isRetryable: isRetryable ?? ((err) => !(err instanceof CrashFault)),
    });
  } catch (err) {
    if (err instanceof BudgetExceeded) {
      recorder.guardrail("tripped", err.limit, err.message);
    }
    throw err;
  }
}

interface DynamicFaultState {
  crashed: boolean;
  readonly injectedByCall: Map<string, FaultKind>;
}

function wrapSingleToolWithFaults(
  toolName: string,
  fn: Tool,
  faults: FaultInjector | undefined,
  state: DynamicFaultState,
): Tool {
  if (!faults) return fn;
  const matching = faults.faults.filter((f) => f.tool === toolName);
  const toolbox = withFaults({ [toolName]: fn }, matching, {
    ...faults.options,
    onFault: (record: InjectedFaultRecord) => {
      state.injectedByCall.set(`${record.tool}:${record.callIndex}`, record.kind);
      faults.options.onFault?.(record);
    },
  });
  const faultedFn = toolbox.tools[toolName];
  return async (...args: unknown[]) => {
    if (state.crashed) throw new CrashFault("injected: process is already dead");
    try {
      return await faultedFn(...args);
    } catch (err) {
      if (toolbox.crashed()) state.crashed = true;
      throw err;
    }
  };
}

/* ------------------------------------------------------------------ */
/* 1. Vercel AI SDK v3/v4/v5 duck-typed wrappers                       */
/* ------------------------------------------------------------------ */

export interface VercelAiToolLike {
  description?: string;
  parameters?: unknown;
  inputSchema?: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute?: (args: any, options?: any) => Promise<any> | any;
}

export interface VercelAiStepLike {
  text?: string;
  finishReason?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
  };
  response?: {
    modelId?: string;
  };
  toolCalls?: Array<{
    toolCallId?: string;
    toolName: string;
    args?: unknown;
    input?: unknown;
  }>;
}

/**
 * Wrap a Vercel AI SDK tool map (`Record<string, Tool>`) so every tool's
 * `execute` method is recorded into `TraceRecorder`, with optional
 * `FaultInjector` and `RunBudget` enforcement.
 */
export function instrumentVercelAiTools<T extends Record<string, VercelAiToolLike>>(
  tools: T,
  recorder: TraceRecorder,
  opts?: FrameworkWrapOptions,
): T {
  const rawExecMap: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (typeof tool.execute === "function") {
      const execFn = tool.execute;
      rawExecMap[name] = async (args: unknown, options?: unknown) => execFn.call(tool, args, options);
    }
  }

  const injectedByCall = new Map<string, FaultKind>();
  let execMap: Record<string, Tool> = rawExecMap;
  if (opts?.faults) {
    const toolbox = withFaults(rawExecMap, opts.faults.faults, {
      ...opts.faults.options,
      onFault: (record: InjectedFaultRecord) => {
        injectedByCall.set(`${record.tool}:${record.callIndex}`, record.kind);
        opts.faults?.options.onFault?.(record);
      },
    });
    execMap = toolbox.tools;
  }

  const instrumented: Record<string, VercelAiToolLike> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const targetFn = execMap[name];
    if (!targetFn) {
      instrumented[name] = { ...tool };
      continue;
    }

    const sideEffect = resolveSideEffect(name, opts);
    const idempotencyKey = resolveIdempotencyKeyFn(name, sideEffect, opts);
    const recordedFn = recorder.wrapTool(name, sideEffect, targetFn, {
      idempotencyKey,
      injected: (t, callIndex) => injectedByCall.get(`${t}:${callIndex}`),
    });

    instrumented[name] = {
      ...tool,
      execute: (args: unknown, options?: unknown) =>
        runWithBudget(opts?.budget, recorder, name, args, sideEffect, opts?.isRetryable, () =>
          recordedFn(args, options),
        ),
    };
  }

  return instrumented as T;
}

/**
 * Record Vercel AI SDK `generateText` / `streamText` `steps` into a `TraceRecorder`.
 * Supports v3/v4 (`promptTokens`/`completionTokens`, `args`) and v5 (`inputTokens`/`outputTokens`, `input`).
 */
export function recordVercelAiSteps(
  steps: ReadonlyArray<VercelAiStepLike>,
  recorder: TraceRecorder,
  opts?: { requestedModel?: string; costUsdPerStep?: number },
): void {
  for (const step of steps) {
    const toolCalls = step.toolCalls ?? [];
    const requestedToolCallIds = toolCalls.map(
      (tc, idx) => tc.toolCallId ?? `${tc.toolName}#${idx + 1}`,
    );
    const requestedModel = opts?.requestedModel ?? step.response?.modelId ?? "agent-model";
    const returnedModel = step.response?.modelId ?? requestedModel;
    const finishReason = normalizeFinishReason(step.finishReason, requestedToolCallIds.length > 0);
    const inputTokens = step.usage?.inputTokens ?? step.usage?.promptTokens ?? 0;
    const outputTokens = step.usage?.outputTokens ?? step.usage?.completionTokens ?? 0;
    const usage =
      step.usage?.reasoningTokens !== undefined
        ? { inputTokens, outputTokens, reasoningTokens: step.usage.reasoningTokens }
        : { inputTokens, outputTokens };

    recorder.modelTurn({
      outputText: step.text ?? "",
      requestedModel,
      returnedModel,
      finishReason,
      requestedToolCallIds,
      usage,
      costUsd: opts?.costUsdPerStep ?? 0,
    });
  }
}

/* ------------------------------------------------------------------ */
/* 2. MCP Client duck-typed wrapper                                    */
/* ------------------------------------------------------------------ */

export interface McpContentBlock {
  type: string;
  text?: string;
  [k: string]: unknown;
}

export interface McpToolResult {
  content?: Array<McpContentBlock>;
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpCallToolParams {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface McpClientLike {
  callTool: (
    params: McpCallToolParams,
    ...rest: unknown[]
  ) => Promise<McpToolResult>;
}

export interface McpWrapOptions extends FrameworkWrapOptions {
  /**
   * When true (default), an MCP result with `{ isError: true }` throws an `McpToolError`
   * after recording `status: "error"` in the trace. When false, the error is still
   * recorded in the trace and the original MCP result is returned to the caller.
   */
  throwOnMcpError?: boolean;
}

export class McpToolError extends Error {
  readonly result: McpToolResult;

  constructor(message: string, result: McpToolResult) {
    super(message);
    this.name = "McpToolError";
    this.result = result;
  }
}

function extractMcpErrorMessage(result: McpToolResult): string {
  const texts = (result.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "")
    .map((block) => block.text!.trim());
  if (texts.length > 0) return texts.join("\n");
  return "MCP tool returned isError: true";
}

function isMcpTextEmpty(text: string | undefined): boolean {
  if (text === undefined) return true;
  const trimmed = text.trim();
  if (trimmed === "") return true;
  if (
    trimmed === "[]" ||
    trimmed === "{}" ||
    trimmed === "null" ||
    trimmed === '""'
  ) {
    return true;
  }
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return classifyToolResult(parsed) === "empty";
    } catch {
      return false;
    }
  }
  return false;
}

function isMcpResultEmpty(result: unknown): boolean {
  if (result === null || result === undefined) return true;
  if (typeof result !== "object" || Array.isArray(result)) {
    return classifyToolResult(result) === "empty";
  }
  const mcp = result as McpToolResult;
  const hasStructured = mcp.structuredContent !== undefined;
  if (hasStructured && classifyToolResult(mcp.structuredContent) === "ok") {
    return false;
  }
  if (Array.isArray(mcp.content)) {
    if (mcp.content.length === 0) return true;
    return mcp.content.every(
      (block) => block.type === "text" && isMcpTextEmpty(block.text),
    );
  }
  if (hasStructured) {
    return classifyToolResult(mcp.structuredContent) === "empty";
  }
  return classifyToolResult(result) === "empty";
}

interface McpCallHolder {
  raw?: McpToolResult;
}

/**
 * Wrap a duck-typed MCP client (`@modelcontextprotocol/sdk` `Client` or compatible)
 * so every `callTool` invocation is recorded into `TraceRecorder`, with optional
 * `FaultInjector` and `RunBudget` enforcement.
 *
 * - `{ isError: true }` is recorded as `status: "error"` (and throws `McpToolError`
 *   unless `opts.throwOnMcpError === false`).
 * - Empty `content: []` or text blocks containing empty JSON (`"[]"`, `"{}"`, etc.)
 *   are recorded as `status: "empty"`.
 */
export function wrapMcpClient<T extends McpClientLike>(
  client: T,
  recorder: TraceRecorder,
  opts?: McpWrapOptions,
): T {
  const faultState: DynamicFaultState = {
    crashed: false,
    injectedByCall: new Map<string, FaultKind>(),
  };
  const perToolRecorded = new Map<string, Tool>();
  const throwOnMcpError = opts?.throwOnMcpError ?? true;

  const getToolRunner = (toolName: string): { recorded: Tool; sideEffect: SideEffect } => {
    const sideEffect = resolveSideEffect(toolName, opts);
    let recorded = perToolRecorded.get(toolName);
    if (!recorded) {
      const baseFn: Tool = async (
        _args: unknown,
        rawParams: McpCallToolParams,
        extraRest: unknown[],
        holder: McpCallHolder,
      ) => {
        const res = await client.callTool(rawParams, ...extraRest);
        holder.raw = res;
        if (res && res.isError === true) {
          throw new McpToolError(extractMcpErrorMessage(res), res);
        }
        if (isMcpResultEmpty(res)) {
          return [];
        }
        return res;
      };

      const faultedFn = wrapSingleToolWithFaults(toolName, baseFn, opts?.faults, faultState);
      const idempotencyKey = resolveIdempotencyKeyFn(toolName, sideEffect, opts);
      recorded = recorder.wrapTool(toolName, sideEffect, faultedFn, {
        idempotencyKey,
        injected: (t, callIndex) => faultState.injectedByCall.get(`${t}:${callIndex}`),
      });
      perToolRecorded.set(toolName, recorded);
    }
    return { recorded, sideEffect };
  };

  const wrappedCallTool = async (
    params: McpCallToolParams,
    ...rest: unknown[]
  ): Promise<McpToolResult> => {
    const { recorded, sideEffect } = getToolRunner(params.name);
    const holder: McpCallHolder = {};
    try {
      const effectiveIsRetryable =
        opts?.isRetryable ??
        ((err: unknown) =>
          !(err instanceof CrashFault) && (throwOnMcpError || !(err instanceof McpToolError)));
      const returned = await runWithBudget(
        opts?.budget,
        recorder,
        params.name,
        params.arguments,
        sideEffect,
        effectiveIsRetryable,
        () => recorded(params.arguments, params, rest, holder),
      );
      return holder.raw !== undefined ? holder.raw : (returned as McpToolResult);
    } catch (err) {
      if (!throwOnMcpError && err instanceof McpToolError) {
        return err.result;
      }
      throw err;
    }
  };

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "callTool") return wrappedCallTool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/* ------------------------------------------------------------------ */
/* 3. OpenAI Agents SDK / LangGraph duck-typed lifecycle hooks         */
/* ------------------------------------------------------------------ */

export interface AgentSdkModelEndInfo {
  requestedModel?: string;
  returnedModel?: string;
  finishReason?: string;
  outputText?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  requestedToolCallIds?: string[];
}

export interface AgentSdkHooksOptions extends FrameworkWrapOptions {
  /** Fallback model name when `onModelEnd` omits `requestedModel` and `returnedModel`. */
  defaultModel?: string;
}

export interface AgentSdkHooks {
  onUserMessage(content: string): void;
  onModelEnd(info: AgentSdkModelEndInfo): void;
  wrapToolExecution<TArgs, TRes>(
    toolName: string,
    fn: (args: TArgs) => Promise<TRes> | TRes,
  ): (args: TArgs) => Promise<TRes>;
}

/**
 * Create framework-agnostic lifecycle hooks suitable for OpenAI Agents SDK,
 * LangGraph, or custom agent loops.
 */
export function createAgentSdkHooks(
  recorder: TraceRecorder,
  opts?: AgentSdkHooksOptions,
): AgentSdkHooks {
  const faultState: DynamicFaultState = {
    crashed: false,
    injectedByCall: new Map<string, FaultKind>(),
  };

  return {
    onUserMessage(content: string): void {
      recorder.userTurn(content);
    },

    onModelEnd(info: AgentSdkModelEndInfo): void {
      const requestedToolCallIds = info.requestedToolCallIds ?? [];
      const requestedModel =
        info.requestedModel ?? opts?.defaultModel ?? info.returnedModel ?? "agent-model";
      const returnedModel = info.returnedModel ?? requestedModel;
      const finishReason = normalizeFinishReason(
        info.finishReason,
        requestedToolCallIds.length > 0,
      );
      const usage =
        info.reasoningTokens !== undefined
          ? {
              inputTokens: info.inputTokens ?? 0,
              outputTokens: info.outputTokens ?? 0,
              reasoningTokens: info.reasoningTokens,
            }
          : {
              inputTokens: info.inputTokens ?? 0,
              outputTokens: info.outputTokens ?? 0,
            };

      recorder.modelTurn({
        outputText: info.outputText ?? "",
        requestedModel,
        returnedModel,
        finishReason,
        requestedToolCallIds,
        usage,
        costUsd: info.costUsd ?? 0,
        latencyMs: info.latencyMs ?? 0,
      });
    },

    wrapToolExecution<TArgs, TRes>(
      toolName: string,
      fn: (args: TArgs) => Promise<TRes> | TRes,
    ): (args: TArgs) => Promise<TRes> {
      const sideEffect = resolveSideEffect(toolName, opts);
      const baseFn: Tool = async (args: TArgs) => fn(args);
      const faultedFn = wrapSingleToolWithFaults(toolName, baseFn, opts?.faults, faultState);
      const idempotencyKey = resolveIdempotencyKeyFn(toolName, sideEffect, opts);
      const recordedFn = recorder.wrapTool(toolName, sideEffect, faultedFn, {
        idempotencyKey,
        injected: (t, callIndex) => faultState.injectedByCall.get(`${t}:${callIndex}`),
      });

      return (args: TArgs): Promise<TRes> =>
        runWithBudget(opts?.budget, recorder, toolName, args, sideEffect, opts?.isRetryable, () =>
          recordedFn(args) as Promise<TRes>,
        );
    },
  };
}
