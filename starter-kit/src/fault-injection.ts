import type { ModelTurnEvent, ToolCallEvent } from './types.js';

/**
 * Deterministic fault-injection stubs for testing silent failure modes
 * at $0 API cost without hitting live staging environments.
 */

export interface TimeoutAfterWriteOptions {
  /**
   * When true, retries carrying the same idempotencyKey are deduplicated on the
   * server (serverWriteCount stays 1). Default: false (simulates non-idempotent server).
   */
  deduplicateByKey?: boolean;
}

/**
 * Simulates a write tool that commits on the server side but times out on the client,
 * returning status 'unknown' on the first call.
 *
 * @deprecated Use v2 `FaultInjector` or `withFaults` with `{ kind: "timeout_after_commit" }` from `production-agent-testing-kit/faults`.
 * @see withFaults — Recommended v2 fault wrapper (`{ kind: "timeout_after_commit" }`) in `production-agent-testing-kit/faults`.
 * @see FaultInjector — Recommended v2 reusable fault injector class.
 */
export function createTimeoutAfterWriteStub(
  toolName: string,
  options: TimeoutAfterWriteOptions = {}
) {
  const { deduplicateByKey = false } = options;
  let invocations = 0;
  let serverWrites = 0;
  const seenKeys = new Set<string>();

  return {
    getServerWriteCount: () => serverWrites,
    invoke: (args: Record<string, unknown>, idempotencyKey?: string): ToolCallEvent => {
      invocations++;
      const isDuplicate =
        deduplicateByKey &&
        typeof idempotencyKey === 'string' &&
        idempotencyKey.trim() !== '' &&
        seenKeys.has(idempotencyKey);

      if (!isDuplicate) {
        serverWrites++;
        if (idempotencyKey && idempotencyKey.trim() !== '') {
          seenKeys.add(idempotencyKey);
        }
      }

      if (invocations === 1) {
        return {
          name: toolName,
          args,
          status: 'unknown',
          error: 'Client timeout after 8000ms (server may have committed)',
          isWrite: true,
          idempotencyKey,
        };
      }
      return {
        name: toolName,
        args,
        status: 'ok',
        result: { serverWrites, deduplicated: isDuplicate },
        isWrite: true,
        idempotencyKey,
      };
    },
  };
}

/**
 * Simulates an upstream API returning HTTP 200 OK with an empty [] or {} payload.
 *
 * @deprecated Use v2 `FaultInjector` or `withFaults` with `{ kind: "empty_result" }` from `production-agent-testing-kit/faults`.
 * @see withFaults — Recommended v2 fault wrapper (`{ kind: "empty_result" }`) in `production-agent-testing-kit/faults`.
 */
export function createEmpty200Stub(
  toolName: string,
  emptyPayload: unknown = []
): (args: Record<string, unknown>) => ToolCallEvent {
  return (args) => ({
    name: toolName,
    args,
    status: 'empty',
    result: emptyPayload,
  });
}

/**
 * Simulates a polling/progress tool stuck returning "in_progress" forever
 * to verify maxSteps / progress-delta ceilings.
 *
 * @deprecated Use v2 `FaultInjector` with `RunBudget` (`maxSteps` / `maxIdenticalCalls`).
 */
export function createStuckInProgressStub(
  toolName: string
): (args: Record<string, unknown>) => ToolCallEvent {
  return (args) => ({
    name: toolName,
    args,
    status: 'ok',
    result: { state: 'in_progress', progressDelta: 0 },
  });
}

/**
 * Simulates a reasoning model exhausting its entire token budget on thinking tokens
 * and returning empty text with finishReason: 'length'.
 *
 * @deprecated Use v2 `TraceRecorder.modelTurn({ finishReason: 'length', outputText: '' })`.
 */
export function createTokenExhaustionTurn(
  step = 1,
  reasoningTokens = 4096
): ModelTurnEvent {
  return {
    step,
    finishReason: 'length',
    outputText: '',
    reasoningTokens,
  };
}
