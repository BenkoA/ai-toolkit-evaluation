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
import { estimateLlmCostUsd } from "./llm-replay.js";
import type { FaultKind, FaultSpec, FinishReason } from "./schemas.js";

/* ------------------------------------------------------------------ */
/* Shared options & helpers                                            */
/* ------------------------------------------------------------------ */

const unfiredFaultsRegistry = new WeakMap<object, () => FaultSpec[]>();

/**
 * Returns any configured faults that have not yet fired for a wrapped tool map,
 * MCP client proxy, or lifecycle hooks object returned by this module.
 */
export function getUnfiredFaults(wrapped: object): FaultSpec[] {
  return unfiredFaultsRegistry.get(wrapped)?.() ?? [];
}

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
  readonly toolUnfired: Map<string, () => FaultSpec[]>;
  readonly faults?: FaultInjector;
}

function collectDynamicUnfiredFaults(state: DynamicFaultState): FaultSpec[] {
  if (!state.faults) return [];
  const unfired: FaultSpec[] = [];
  for (const getToolUnfired of state.toolUnfired.values()) {
    unfired.push(...getToolUnfired());
  }
  for (const f of state.faults.faults) {
    if (!state.toolUnfired.has(f.tool)) {
      unfired.push(f);
    }
  }
  return unfired;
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
  state.toolUnfired.set(toolName, () => toolbox.unfired());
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
  latencyMs?: number;
  modelId?: string;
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
  let toolboxUnfired: (() => FaultSpec[]) | undefined;
  if (opts?.faults) {
    const toolbox = withFaults(rawExecMap, opts.faults.faults, {
      ...opts.faults.options,
      onFault: (record: InjectedFaultRecord) => {
        injectedByCall.set(`${record.tool}:${record.callIndex}`, record.kind);
        opts.faults?.options.onFault?.(record);
      },
    });
    execMap = toolbox.tools;
    toolboxUnfired = () => toolbox.unfired();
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

  if (toolboxUnfired) {
    unfiredFaultsRegistry.set(instrumented, toolboxUnfired);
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
    const modelFromStep = step.response?.modelId ?? step.modelId;
    const requestedModel = opts?.requestedModel ?? modelFromStep ?? "agent-model";
    const returnedModel = modelFromStep ?? requestedModel;
    const finishReason = normalizeFinishReason(step.finishReason, requestedToolCallIds.length > 0);
    const inputTokens = step.usage?.inputTokens ?? step.usage?.promptTokens ?? 0;
    const outputTokens = step.usage?.outputTokens ?? step.usage?.completionTokens ?? 0;
    const usage =
      step.usage?.reasoningTokens !== undefined
        ? { inputTokens, outputTokens, reasoningTokens: step.usage.reasoningTokens }
        : { inputTokens, outputTokens };
    const costUsd =
      opts?.costUsdPerStep !== undefined
        ? opts.costUsdPerStep
        : (modelFromStep ?? opts?.requestedModel) && step.usage
          ? estimateLlmCostUsd(returnedModel, { inputTokens, outputTokens })
          : 0;

    recorder.modelTurn({
      outputText: step.text ?? "",
      requestedModel,
      returnedModel,
      finishReason,
      requestedToolCallIds,
      usage,
      costUsd,
      latencyMs: step.latencyMs ?? 0,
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
    toolUnfired: new Map<string, () => FaultSpec[]>(),
    faults: opts?.faults,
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

  const proxy = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "callTool") return wrappedCallTool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  unfiredFaultsRegistry.set(proxy, () => collectDynamicUnfiredFaults(faultState));
  return proxy;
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
  unfiredFaults(): FaultSpec[];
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
    toolUnfired: new Map<string, () => FaultSpec[]>(),
    faults: opts?.faults,
  };

  const hooks: AgentSdkHooks = {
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

    unfiredFaults(): FaultSpec[] {
      return collectDynamicUnfiredFaults(faultState);
    },
  };

  unfiredFaultsRegistry.set(hooks, () => hooks.unfiredFaults());
  return hooks;
}

/* ------------------------------------------------------------------ */
/* 4. @openai/agents RunHooks duck-typed adapter                       */
/* ------------------------------------------------------------------ */

export interface OpenAiAgentsRunHooksLike {
  onAgentStart(context?: unknown, agent?: unknown): void;
  onAgentEnd(context?: unknown, agent?: unknown, output?: unknown): void;
  onLLMStart(context?: unknown, agent?: unknown, systemPrompt?: unknown, inputItems?: unknown): void;
  onLLMEnd(context?: unknown, agent?: unknown, response?: unknown): void;
  onToolStart(context?: unknown, agent?: unknown, tool?: unknown, details?: unknown): void;
  onToolEnd(context?: unknown, agent?: unknown, tool?: unknown, result?: unknown, details?: unknown): Promise<void>;
  unfiredFaults(): FaultSpec[];
}

function tryParseJsonArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function extractOpenAiResponseText(response: Record<string, unknown>): string {
  if (typeof response.outputText === "string") return response.outputText;
  if (typeof response.output_text === "string") return response.output_text;
  if (Array.isArray(response.output)) {
    const parts: string[] = [];
    for (const item of response.output) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === "string") parts.push(rec.text);
      if (Array.isArray(rec.content)) {
        for (const block of rec.content) {
          if (block && typeof block === "object") {
            const b = block as Record<string, unknown>;
            if ((b.type === "output_text" || b.type === "text") && typeof b.text === "string") {
              parts.push(b.text);
            }
          }
        }
      }
    }
    return parts.join("");
  }
  return "";
}

/**
 * Create duck-typed `@openai/agents` `RunHooks` that record LLM turns and tool calls
 * directly into a `TraceRecorder`.
 */
export function createOpenAiAgentsRunHooks(
  recorder: TraceRecorder,
  opts?: AgentSdkHooksOptions,
): OpenAiAgentsRunHooksLike {
  const faultState: DynamicFaultState = {
    crashed: false,
    injectedByCall: new Map<string, FaultKind>(),
    toolUnfired: new Map<string, () => FaultSpec[]>(),
    faults: opts?.faults,
  };
  const llmStartTimes: number[] = [];
  const toolStarts = new Map<string, { startedAt: number; args: unknown }>();
  const toolKey = (toolName: string, details?: unknown): string => {
    const d = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
    const tc = d?.toolCall && typeof d.toolCall === "object" ? (d.toolCall as Record<string, unknown>) : undefined;
    const callId = typeof tc?.callId === "string" ? tc.callId : typeof tc?.id === "string" ? tc.id : undefined;
    return callId ? `${toolName}:${callId}` : toolName;
  };
  const resolveToolName = (tool: unknown): string => {
    if (typeof tool === "string") return tool;
    if (tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string") {
      return (tool as { name: string }).name;
    }
    return "unknown_tool";
  };

  const hooks: OpenAiAgentsRunHooksLike = {
    onAgentStart(): void {
      // No-op: agent boundaries are captured via LLM/tool events.
    },
    onAgentEnd(): void {
      // No-op: final text is passed to recorder.build() by the caller.
    },
    onLLMStart(): void {
      llmStartTimes.push(Date.now());
    },
    onLLMEnd(_context?: unknown, agent?: unknown, response?: unknown): void {
      const startedAt = llmStartTimes.shift();
      const latencyMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : 0;
      const resp = (response && typeof response === "object" ? response : {}) as Record<string, unknown>;
      const agentModel =
        agent && typeof agent === "object" && typeof (agent as { model?: unknown }).model === "string"
          ? (agent as { model: string }).model
          : undefined;
      const requestedModel =
        (typeof resp.model === "string" ? resp.model : undefined) ??
        agentModel ??
        opts?.defaultModel ??
        "agent-model";
      const usageRaw = (resp.usage && typeof resp.usage === "object" ? resp.usage : {}) as Record<string, unknown>;
      const inputTokens = Number(usageRaw.inputTokens ?? usageRaw.input_tokens ?? usageRaw.prompt_tokens ?? 0);
      const outputTokens = Number(usageRaw.outputTokens ?? usageRaw.output_tokens ?? usageRaw.completion_tokens ?? 0);
      const outputItems = Array.isArray(resp.output) ? resp.output : [];
      const requestedToolCallIds: string[] = [];
      for (const item of outputItems) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (rec.type === "function_call") {
          const id =
            typeof rec.callId === "string"
              ? rec.callId
              : typeof rec.call_id === "string"
                ? rec.call_id
                : typeof rec.id === "string"
                  ? rec.id
                  : `call_${requestedToolCallIds.length + 1}`;
          requestedToolCallIds.push(id);
        }
      }
      const finishReason = normalizeFinishReason(
        typeof resp.finishReason === "string"
          ? resp.finishReason
          : typeof resp.finish_reason === "string"
            ? resp.finish_reason
            : undefined,
        requestedToolCallIds.length > 0,
      );
      const costUsd =
        resp.usage && (inputTokens > 0 || outputTokens > 0)
          ? estimateLlmCostUsd(requestedModel, { inputTokens, outputTokens })
          : 0;

      recorder.modelTurn({
        outputText: extractOpenAiResponseText(resp),
        requestedModel,
        returnedModel: requestedModel,
        finishReason,
        requestedToolCallIds,
        usage: { inputTokens, outputTokens },
        costUsd,
        latencyMs,
      });
    },
    onToolStart(_context?: unknown, _agent?: unknown, tool?: unknown, details?: unknown): void {
      const name = resolveToolName(tool);
      const d = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
      const tc = d?.toolCall && typeof d.toolCall === "object" ? (d.toolCall as Record<string, unknown>) : undefined;
      const args = tryParseJsonArgs(tc?.arguments ?? d?.arguments ?? d?.args ?? {});
      toolStarts.set(toolKey(name, details), { startedAt: Date.now(), args });
    },
    async onToolEnd(
      _context?: unknown,
      _agent?: unknown,
      tool?: unknown,
      result?: unknown,
      details?: unknown,
    ): Promise<void> {
      const name = resolveToolName(tool);
      const key = toolKey(name, details);
      const start = toolStarts.get(key);
      toolStarts.delete(key);
      const sideEffect = resolveSideEffect(name, opts);
      const idempotencyKey = resolveIdempotencyKeyFn(name, sideEffect, opts);
      const recorded = recorder.wrapTool(
        name,
        sideEffect,
        async () => {
          if (result instanceof Error) throw result;
          return result;
        },
        { idempotencyKey },
      );
      try {
        await recorded(start?.args ?? {});
      } catch {
        // Error was already recorded on the trace; RunHooks onToolEnd observes rather than rethrows.
      }
    },
    unfiredFaults(): FaultSpec[] {
      return collectDynamicUnfiredFaults(faultState);
    },
  };

  unfiredFaultsRegistry.set(hooks, () => hooks.unfiredFaults());
  return hooks;
}

/* ------------------------------------------------------------------ */
/* 5. LangChain BaseCallbackHandler duck-typed adapter                 */
/* ------------------------------------------------------------------ */

export interface LangChainCallbackHandlerLike {
  handleLLMStart(llm?: unknown, prompts?: unknown, runId?: string, parentRunId?: string, extraParams?: unknown): void;
  handleLLMEnd(output?: unknown, runId?: string): void;
  handleToolStart(tool?: unknown, input?: unknown, runId?: string): void;
  handleToolEnd(output?: unknown, runId?: string): Promise<void>;
  handleToolError(err: unknown, runId?: string): Promise<void>;
  unfiredFaults(): FaultSpec[];
}

/**
 * Create a duck-typed LangChain `BaseCallbackHandler` that records LLM turns,
 * tool results, and tool errors into a `TraceRecorder`.
 */
export function createLangChainCallbackHandler(
  recorder: TraceRecorder,
  opts?: AgentSdkHooksOptions,
): LangChainCallbackHandlerLike {
  const faultState: DynamicFaultState = {
    crashed: false,
    injectedByCall: new Map<string, FaultKind>(),
    toolUnfired: new Map<string, () => FaultSpec[]>(),
    faults: opts?.faults,
  };
  const llmRuns = new Map<string, { startedAt: number; model?: string }>();
  const toolRuns = new Map<string, { startedAt: number; toolName: string; args: unknown }>();
  let seq = 0;

  const resolveLangChainModel = (llm: unknown, extraParams?: unknown): string | undefined => {
    const e = extraParams && typeof extraParams === "object" ? (extraParams as Record<string, unknown>) : undefined;
    const inv =
      e?.invocation_params && typeof e.invocation_params === "object"
        ? (e.invocation_params as Record<string, unknown>)
        : undefined;
    if (typeof inv?.model === "string") return inv.model;
    if (typeof inv?.model_name === "string") return inv.model_name;
    if (llm && typeof llm === "object") {
      const rec = llm as Record<string, unknown>;
      if (typeof rec.name === "string" && rec.name.length > 0) return rec.name;
      if (Array.isArray(rec.id) && typeof rec.id[rec.id.length - 1] === "string") {
        return rec.id[rec.id.length - 1] as string;
      }
    }
    return undefined;
  };

  const resolveLangChainToolName = (tool: unknown): string => {
    if (typeof tool === "string") return tool;
    if (tool && typeof tool === "object") {
      const rec = tool as Record<string, unknown>;
      if (typeof rec.name === "string" && rec.name.length > 0) return rec.name;
      if (Array.isArray(rec.id) && typeof rec.id[rec.id.length - 1] === "string") {
        return rec.id[rec.id.length - 1] as string;
      }
    }
    return "unknown_tool";
  };

  const handler: LangChainCallbackHandlerLike = {
    handleLLMStart(llm?: unknown, _prompts?: unknown, runId?: string, _parentRunId?: string, extraParams?: unknown): void {
      const key = runId ?? `__llm_${++seq}`;
      llmRuns.set(key, {
        startedAt: Date.now(),
        model: resolveLangChainModel(llm, extraParams),
      });
    },

    handleLLMEnd(output?: unknown, runId?: string): void {
      const key = runId ?? llmRuns.keys().next().value;
      const start = key !== undefined ? llmRuns.get(key) : undefined;
      if (key !== undefined) llmRuns.delete(key);
      const latencyMs = start ? Math.max(0, Date.now() - start.startedAt) : 0;

      const out = (output && typeof output === "object" ? output : {}) as Record<string, unknown>;
      const llmOutput = (out.llmOutput && typeof out.llmOutput === "object" ? out.llmOutput : {}) as Record<string, unknown>;
      const tokenUsage = (
        llmOutput.tokenUsage && typeof llmOutput.tokenUsage === "object"
          ? llmOutput.tokenUsage
          : llmOutput.usage && typeof llmOutput.usage === "object"
            ? llmOutput.usage
            : {}
      ) as Record<string, unknown>;

      const generations = Array.isArray(out.generations) ? out.generations : [];
      const firstGenList = Array.isArray(generations[0]) ? generations[0] : [];
      const firstGen =
        firstGenList[0] && typeof firstGenList[0] === "object"
          ? (firstGenList[0] as Record<string, unknown>)
          : {};
      const genInfo =
        firstGen.generationInfo && typeof firstGen.generationInfo === "object"
          ? (firstGen.generationInfo as Record<string, unknown>)
          : {};

      const model =
        (typeof llmOutput.model_name === "string" ? llmOutput.model_name : undefined) ??
        (typeof llmOutput.model === "string" ? llmOutput.model : undefined) ??
        start?.model ??
        opts?.defaultModel ??
        "agent-model";
      const inputTokens = Number(tokenUsage.promptTokens ?? tokenUsage.input_tokens ?? tokenUsage.inputTokens ?? 0);
      const outputTokens = Number(
        tokenUsage.completionTokens ?? tokenUsage.output_tokens ?? tokenUsage.outputTokens ?? 0,
      );
      const finishReason = normalizeFinishReason(
        typeof genInfo.finish_reason === "string" ? genInfo.finish_reason : undefined,
        false,
      );
      const hasUsage = inputTokens > 0 || outputTokens > 0;
      const costUsd = hasUsage ? estimateLlmCostUsd(model, { inputTokens, outputTokens }) : 0;

      recorder.modelTurn({
        outputText: typeof firstGen.text === "string" ? firstGen.text : "",
        requestedModel: model,
        returnedModel: model,
        finishReason,
        usage: { inputTokens, outputTokens },
        costUsd,
        latencyMs,
      });
    },

    handleToolStart(tool?: unknown, input?: unknown, runId?: string): void {
      const key = runId ?? `__tool_${++seq}`;
      toolRuns.set(key, {
        startedAt: Date.now(),
        toolName: resolveLangChainToolName(tool),
        args: tryParseJsonArgs(input),
      });
    },

    async handleToolEnd(output?: unknown, runId?: string): Promise<void> {
      const key = runId ?? toolRuns.keys().next().value;
      const start = key !== undefined ? toolRuns.get(key) : undefined;
      if (key !== undefined) toolRuns.delete(key);
      const name = start?.toolName ?? "unknown_tool";
      const sideEffect = resolveSideEffect(name, opts);
      const idempotencyKey = resolveIdempotencyKeyFn(name, sideEffect, opts);
      const recorded = recorder.wrapTool(name, sideEffect, async () => output, { idempotencyKey });
      await recorded(start?.args ?? {});
    },

    async handleToolError(err: unknown, runId?: string): Promise<void> {
      const key = runId ?? toolRuns.keys().next().value;
      const start = key !== undefined ? toolRuns.get(key) : undefined;
      if (key !== undefined) toolRuns.delete(key);
      const name = start?.toolName ?? "unknown_tool";
      const sideEffect = resolveSideEffect(name, opts);
      const idempotencyKey = resolveIdempotencyKeyFn(name, sideEffect, opts);
      const recorded = recorder.wrapTool(
        name,
        sideEffect,
        async () => {
          throw err instanceof Error ? err : new Error(String(err));
        },
        { idempotencyKey },
      );
      try {
        await recorded(start?.args ?? {});
      } catch {
        // Error was already recorded on the trace; callback handler observes rather than rethrows.
      }
    },

    unfiredFaults(): FaultSpec[] {
      return collectDynamicUnfiredFaults(faultState);
    },
  };

  unfiredFaultsRegistry.set(handler, () => handler.unfiredFaults());
  return handler;
}

/* ================================================================== */
/* Additional Framework Adapters (Mastra, Google ADK, Anthropic,       */
/* LlamaIndex.TS) + Streaming TTFT + Provider-Hosted Tool Detection    */
/* ================================================================== */

/** Measure time-to-first-token (TTFT) and total duration across any async chunk stream. */
export async function measureStreamTtft<T>(
  stream: AsyncIterable<T>,
  opts: { now?: () => number; onChunk?: (chunk: T) => void } = {},
): Promise<{ chunks: T[]; ttftMs: number; totalMs: number }> {
  const now = opts.now ?? Date.now;
  const started = now();
  let ttftMs: number | undefined;
  const chunks: T[] = [];
  for await (const chunk of stream) {
    if (ttftMs === undefined) ttftMs = Math.max(0, now() - started);
    chunks.push(chunk);
    opts.onChunk?.(chunk);
  }
  const totalMs = Math.max(0, now() - started);
  return { chunks, ttftMs: ttftMs ?? totalMs, totalMs };
}

export interface DetectedHostedToolCall {
  tool: string;
  provider: "openai" | "anthropic" | "gemini";
  callId?: string;
}

/**
 * Detects provider-hosted server-side tool invocations that bypass local tool
 * execution spans (OpenAI `web_search_call`/`file_search_call`/`code_interpreter_call`,
 * Anthropic `server_tool_use`, Gemini `groundingMetadata.webSearchQueries`).
 */
export function detectHostedToolCalls(rawResponse: unknown): DetectedHostedToolCall[] {
  const out: DetectedHostedToolCall[] = [];
  if (!rawResponse || typeof rawResponse !== "object") return out;
  const obj = rawResponse as Record<string, unknown>;

  // OpenAI Responses API `output[]`
  if (Array.isArray(obj.output)) {
    for (const item of obj.output as Array<Record<string, unknown>>) {
      const t = typeof item?.type === "string" ? item.type : "";
      if (t === "web_search_call" || t === "file_search_call" || t === "code_interpreter_call") {
        out.push({
          tool: t,
          provider: "openai",
          ...(typeof item.id === "string" ? { callId: item.id } : {}),
        });
      }
    }
  }

  // Anthropic Messages API `content[]`
  if (Array.isArray(obj.content)) {
    for (const block of obj.content as Array<Record<string, unknown>>) {
      if (block?.type === "server_tool_use") {
        out.push({
          tool: typeof block.name === "string" ? block.name : "server_tool_use",
          provider: "anthropic",
          ...(typeof block.id === "string" ? { callId: block.id } : {}),
        });
      }
    }
  }

  // Gemini `candidates[0].groundingMetadata`
  if (Array.isArray(obj.candidates)) {
    const first = obj.candidates[0] as Record<string, unknown> | undefined;
    const grounding = first?.groundingMetadata as Record<string, unknown> | undefined;
    if (grounding && Array.isArray(grounding.webSearchQueries) && grounding.webSearchQueries.length > 0) {
      out.push({ tool: "google_search", provider: "gemini" });
    }
  }

  return out;
}

/** Thin structural wrapper for Mastra agents (`agent.generate(input, opts)`). */
export function wrapMastraAgent<
  T extends { generate: (input: unknown, opts?: unknown) => Promise<{ text?: string; model?: string; usage?: { promptTokens?: number; completionTokens?: number } }> },
>(agent: T, recorder: TraceRecorder, opts?: { model?: string }): T {
  return {
    ...agent,
    async generate(input: unknown, genOpts?: unknown) {
      recorder.userTurn(typeof input === "string" ? input : JSON.stringify(input));
      const started = Date.now();
      const res = await agent.generate(input, genOpts);
      recorder.modelTurn({
        outputText: res.text ?? "",
        requestedModel: opts?.model ?? res.model ?? "mastra-agent",
        returnedModel: res.model ?? opts?.model ?? "mastra-agent",
        usage: {
          inputTokens: res.usage?.promptTokens ?? 0,
          outputTokens: res.usage?.completionTokens ?? 0,
        },
        latencyMs: Math.max(0, Date.now() - started),
      });
      return res;
    },
  };
}

/** Structural callback hooks for Google ADK JS agents. */
export function createGoogleAdkCallbacks(
  recorder: TraceRecorder,
  opts?: FrameworkWrapOptions,
) {
  let modelStart = 0;
  let toolStart = 0;
  return {
    beforeModelCallback(input?: { contents?: unknown; model?: string }): void {
      modelStart = Date.now();
      if (input?.contents !== undefined) {
        recorder.userTurn(typeof input.contents === "string" ? input.contents : JSON.stringify(input.contents));
      }
    },
    afterModelCallback(output: { text?: string; model?: string; usage?: { inputTokens?: number; outputTokens?: number } }): void {
      recorder.modelTurn({
        outputText: output.text ?? "",
        requestedModel: output.model ?? "gemini",
        returnedModel: output.model ?? "gemini",
        usage: {
          inputTokens: output.usage?.inputTokens ?? 0,
          outputTokens: output.usage?.outputTokens ?? 0,
        },
        latencyMs: modelStart > 0 ? Math.max(0, Date.now() - modelStart) : 0,
      });
    },
    beforeToolCallback(_tool: string, _args?: unknown): void {
      toolStart = Date.now();
    },
    async afterToolCallback(tool: string, args: unknown, result: unknown, error?: unknown): Promise<void> {
      const sideEffect = resolveSideEffect(tool, opts);
      const idempotencyKey = resolveIdempotencyKeyFn(tool, sideEffect, opts);
      const fn = recorder.wrapTool(
        tool,
        sideEffect,
        async () => {
          if (error !== undefined) throw error instanceof Error ? error : new Error(String(error));
          return result;
        },
        { idempotencyKey },
      );
      try {
        await fn(args);
      } catch {
        // Observed in callback
      }
      void toolStart;
    },
  };
}

/** Structural hook adapter for Anthropic Agent SDK / Claude Code CLI (`PreToolUse`, `PostToolUse`, `Stop`). */
export function createAnthropicAgentHooks(recorder: TraceRecorder, opts?: FrameworkWrapOptions) {
  return {
    PreToolUse(_event: { tool_name: string; tool_input?: unknown }): void {
      // Observed on PostToolUse once outcome is known.
    },
    async PostToolUse(event: {
      tool_name: string;
      tool_input?: unknown;
      tool_response?: unknown;
      error?: string;
    }): Promise<void> {
      const sideEffect = resolveSideEffect(event.tool_name, opts);
      const idempotencyKey = resolveIdempotencyKeyFn(event.tool_name, sideEffect, opts);
      const fn = recorder.wrapTool(
        event.tool_name,
        sideEffect,
        async () => {
          if (event.error) throw new Error(event.error);
          return event.tool_response;
        },
        { idempotencyKey },
      );
      try {
        await fn(event.tool_input ?? {});
      } catch {
        // Observed in hook
      }
    },
    Stop(event: { output_text?: string; model?: string }): void {
      recorder.modelTurn({
        outputText: event.output_text ?? "",
        requestedModel: event.model ?? "claude",
        returnedModel: event.model ?? "claude",
      });
    },
  };
}

/** Structural event handler adapter for LlamaIndex.TS callback manager. */
export function createLlamaIndexEventHandler(recorder: TraceRecorder, opts?: FrameworkWrapOptions) {
  return {
    async onEvent(event: {
      type: "llm-end" | "tool-call" | "agent-end";
      data?: Record<string, unknown>;
    }): Promise<void> {
      if (event.type === "llm-end" || event.type === "agent-end") {
        recorder.modelTurn({
          outputText: String(event.data?.text ?? event.data?.response ?? ""),
          requestedModel: String(event.data?.model ?? "llamaindex-llm"),
          returnedModel: String(event.data?.model ?? "llamaindex-llm"),
          latencyMs: Number(event.data?.latencyMs ?? 0),
        });
      } else if (event.type === "tool-call") {
        const name = String(event.data?.tool ?? "unknown_tool");
        const sideEffect = resolveSideEffect(name, opts);
        const idempotencyKey = resolveIdempotencyKeyFn(name, sideEffect, opts);
        const fn = recorder.wrapTool(
          name,
          sideEffect,
          async () => {
            if (event.data?.error) throw new Error(String(event.data.error));
            return event.data?.result;
          },
          { idempotencyKey },
        );
        try {
          await fn(event.data?.args ?? {});
        } catch {
          // Observed
        }
      }
    },
  };
}
