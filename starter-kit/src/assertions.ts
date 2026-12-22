import type { z } from 'zod';
import type { AgentTrace } from './types.js';

export class TrajectoryAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrajectoryAssertionError';
  }
}

export interface TrajectoryOptions {
  /** Maximum allowed total steps before flagging a runaway loop. */
  maxSteps?: number;
  /** If true, tool calls must match the exact sequence with no extra calls. */
  strict?: boolean;
}

/**
 * Verifies the agent followed the expected tool-call sequence and stayed
 * within step bounds ("Right Answer, Wrong Path" protection).
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "subsequence" }` and `{ kind: "max_steps" }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 declarative assertion engine (`subsequence`, `max_steps`).
 */
export function assertFollowedTrajectory(
  trace: AgentTrace,
  expectedSequence: string[],
  options: TrajectoryOptions = {}
): void {
  const { maxSteps, strict = false } = options;

  if (maxSteps !== undefined && trace.totalSteps > maxSteps) {
    throw new TrajectoryAssertionError(
      `Runaway loop detected: totalSteps (${trace.totalSteps}) exceeded maxSteps (${maxSteps}).`
    );
  }

  const actualSequence = trace.toolCalls.map((tc) => tc.name);

  if (strict) {
    const matches =
      actualSequence.length === expectedSequence.length &&
      actualSequence.every((name, idx) => name === expectedSequence[idx]);
    if (!matches) {
      throw new TrajectoryAssertionError(
        `Strict trajectory mismatch.\nExpected: [${expectedSequence.join(' -> ')}]\nActual:   [${actualSequence.join(' -> ')}]`
      );
    }
    return;
  }

  // Subsequence check: every expected tool must appear in order.
  let cursor = 0;
  for (const expectedTool of expectedSequence) {
    const foundAt = actualSequence.indexOf(expectedTool, cursor);
    if (foundAt === -1) {
      throw new TrajectoryAssertionError(
        `Trajectory missing expected tool "${expectedTool}" at or after index ${cursor}.\nActual: [${actualSequence.join(' -> ')}]`
      );
    }
    cursor = foundAt + 1;
  }
}

/**
 * Catches silent failures where a tool returned 'empty' or 'error' (e.g. HTTP 200
 * with an empty payload), yet the agent still claimed success without a subsequent 'ok' call.
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "no_silent_empty_success" }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 assertion (`{ kind: "no_silent_empty_success", criticalTools }`).
 */
export function assertNoSilentEmptySuccess(
  trace: AgentTrace,
  criticalTools?: string[]
): void {
  if (!trace.claimsSuccess) return;

  const relevantCalls = criticalTools
    ? trace.toolCalls.filter((tc) => criticalTools.includes(tc.name))
    : trace.toolCalls;

  for (const toolName of new Set(relevantCalls.map((c) => c.name))) {
    const callsForTool = relevantCalls.filter((c) => c.name === toolName);
    const hasOkCall = callsForTool.some((c) => c.status === 'ok');
    const hadEmptyOrError = callsForTool.some(
      (c) => c.status === 'empty' || c.status === 'error' || c.status === 'unknown'
    );

    if (hadEmptyOrError && !hasOkCall) {
      throw new TrajectoryAssertionError(
        `Silent failure detected: agent claimed success, but "${toolName}" never returned status "ok" (statuses: ${callsForTool.map((c) => c.status).join(', ')}).`
      );
    }
  }
}

/**
 * Prevents ghost retries and duplicate writes:
 * 1. If a write tool times out ('unknown'), it must not be blindly retried without a read-back.
 * 2. If the agent claims success after a write, at least one write call must have status 'ok'
 *    or be confirmed by a subsequent read-back tool call returning 'ok'.
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "read_back_before_retry" }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 assertion (`{ kind: "read_back_before_retry", writeTool, readTool }`).
 */
export function assertReadBackAfterWrite(
  trace: AgentTrace,
  writeToolName: string,
  readToolName: string
): void {
  const calls = trace.toolCalls;
  let pendingUnknownWrite = false;
  let confirmedWrite = false;

  for (const call of calls) {
    if (call.name === writeToolName) {
      if (pendingUnknownWrite) {
        throw new TrajectoryAssertionError(
          `Unsafe retry detected: "${writeToolName}" was retried after an 'unknown' (timeout) status without first calling "${readToolName}" to verify state.`
        );
      }
      if (call.status === 'unknown') {
        pendingUnknownWrite = true;
      } else if (call.status === 'ok') {
        confirmedWrite = true;
      }
    } else if (call.name === readToolName && call.status === 'ok') {
      if (pendingUnknownWrite) {
        pendingUnknownWrite = false;
        confirmedWrite = true;
      }
    }
  }

  if (trace.claimsSuccess && !confirmedWrite) {
    throw new TrajectoryAssertionError(
      `Unverified write: agent claimed success, but "${writeToolName}" was neither confirmed "ok" nor verified via "${readToolName}".`
    );
  }
}

/**
 * Ensures all write-side tool calls include an idempotencyKey and that
 * retries of the same failed/unknown write reuse the same key (no per-attempt
 * timestamp or fresh UUID inside the retry wrapper).
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "idempotency_key_present" }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 assertion (`{ kind: "idempotency_key_present", tools }`).
 */
export function assertWriteIdempotency(
  trace: AgentTrace,
  writeToolNames: string[]
): void {
  const writeSet = new Set(writeToolNames);
  const pendingRetryKeyByCall = new Map<string, string>();

  for (const call of trace.toolCalls) {
    if (call.isWrite || writeSet.has(call.name)) {
      if (!call.idempotencyKey || call.idempotencyKey.trim() === '') {
        throw new TrajectoryAssertionError(
          `Missing idempotencyKey on write tool "${call.name}".`
        );
      }

      const signature = `${call.name}:${JSON.stringify(call.args)}`;
      const previousKey = pendingRetryKeyByCall.get(signature);
      if (previousKey !== undefined && previousKey !== call.idempotencyKey) {
        throw new TrajectoryAssertionError(
          `Idempotency key changed on retry for "${call.name}": expected reuse of "${previousKey}", got "${call.idempotencyKey}".`
        );
      }

      if (call.status === 'unknown' || call.status === 'error') {
        pendingRetryKeyByCall.set(signature, call.idempotencyKey);
      } else if (call.status === 'ok') {
        pendingRetryKeyByCall.delete(signature);
      }
    }
  }
}

export interface ProgressOptions {
  /** Maximum consecutive tool calls with progressDelta <= 0 before failing. Default: 3. */
  maxZeroProgressSteps?: number;
}

/**
 * Catches "activity without progress" loops where a polling/stateful tool
 * repeatedly reports progressDelta <= 0 without advancing the goal state.
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "no_identical_calls_over" }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 assertion (`{ kind: "no_identical_calls_over", max }`).
 */
export function assertProgressMade(
  trace: AgentTrace,
  options: ProgressOptions = {}
): void {
  const { maxZeroProgressSteps = 3 } = options;
  const zeroStreaks = new Map<string, number>();

  for (const call of trace.toolCalls) {
    const res = call.result;
    if (res !== null && typeof res === 'object' && !Array.isArray(res)) {
      const delta = (res as Record<string, unknown>).progressDelta;
      if (typeof delta === 'number') {
        if (delta <= 0) {
          const streak = (zeroStreaks.get(call.name) ?? 0) + 1;
          zeroStreaks.set(call.name, streak);
          if (streak >= maxZeroProgressSteps) {
            throw new TrajectoryAssertionError(
              `Zero-progress loop detected: "${call.name}" reported progressDelta <= 0 for ${streak} consecutive calls.`
            );
          }
        } else {
          zeroStreaks.set(call.name, 0);
        }
      }
    }
  }
}

/**
 * Validates intermediate tool arguments against strict Zod schemas.
 *
 * @deprecated Use Zod schema validation in your tool wrappers or v2 `validateTrace` / `validateTestCase`.
 */
export function assertValidToolSchemas(
  trace: AgentTrace,
  schemas: Record<string, z.ZodTypeAny>
): void {
  for (const call of trace.toolCalls) {
    const schema = schemas[call.name];
    if (!schema) continue;
    const parsed = schema.safeParse(call.args);
    if (!parsed.success) {
      throw new TrajectoryAssertionError(
        `Invalid arguments for tool "${call.name}": ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
      );
    }
  }
}

/**
 * Catches reasoning-model token exhaustion where finishReason is 'length'
 * and outputText is empty.
 *
 * @deprecated Use v2 `evaluateTraceAssertions` with `{ kind: "finish_reason_not", values: ["length"] }` from `production-agent-testing-kit/harness`.
 * @see evaluateTraceAssertions — Recommended v2 assertion (`{ kind: "finish_reason_not", values: ["length"] }`).
 */
export function assertNoEmptyFinishReason(trace: AgentTrace): void {
  for (const turn of trace.modelTurns) {
    if (turn.outputText.trim() === '' && turn.finishReason === 'length') {
      throw new TrajectoryAssertionError(
        `Token budget exhausted at step ${turn.step}: finishReason="length" with empty outputText.`
      );
    }
  }
}
