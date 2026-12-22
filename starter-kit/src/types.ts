/**
 * Explicit outcome status for an individual tool call.
 * Treating network timeouts as 'unknown' (not 'ok' or 'error') prevents
 * unsafe blind retries on write-side operations.
 */
export type ToolCallStatus = 'ok' | 'empty' | 'error' | 'unknown';

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error' | string;

/**
 * @deprecated Use v2 `ToolCallEvent` from `production-agent-testing-kit/schemas` instead.
 */
export interface ToolCallEvent {
  /** Tool identifier (e.g., "search_orders", "create_order"). */
  name: string;
  /** Arguments passed by the LLM to the tool. */
  args: Record<string, unknown>;
  /** Explicit status returned by the tool wrapper. */
  status: ToolCallStatus;
  /** Raw or structured result returned by the tool. */
  result?: unknown;
  /** Error message if status is 'error' or 'unknown'. */
  error?: string;
  /** Whether this tool mutates external state (DB write, payment, email). */
  isWrite?: boolean;
  /** Client-generated UUID for write-side idempotency. */
  idempotencyKey?: string;
  /** Execution duration in milliseconds. */
  durationMs?: number;
}

/**
 * @deprecated Use v2 `ModelTurnEvent` from `production-agent-testing-kit/schemas` instead.
 */
export interface ModelTurnEvent {
  step: number;
  finishReason: FinishReason;
  outputText: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
}

/**
 * @deprecated Use v2 `Trace` from `production-agent-testing-kit/schemas` instead.
 */
export interface AgentTrace {
  traceId: string;
  input: string;
  finalReply: string;
  /** Whether the agent's final reply claims the task succeeded. */
  claimsSuccess: boolean;
  toolCalls: ToolCallEvent[];
  modelTurns: ModelTurnEvent[];
  totalSteps: number;
  metadata?: Record<string, unknown>;
}

/**
 * @deprecated Use v2 `TestCase` from `production-agent-testing-kit/schemas` instead.
 */
export interface RegressionTestCase {
  id: string;
  capturedAt: string;
  reason: string;
  input: string;
  expectedTrajectory?: string[];
  trace: AgentTrace;
}
