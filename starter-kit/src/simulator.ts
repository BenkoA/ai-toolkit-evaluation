// simulator.ts: Cassette-backed multi-turn user simulator for evaluating agent dialogues.
// Written as erasable TypeScript (no enums, no parameter properties) with zero external
// dependencies. Supports $0 deterministic personas and cassette-backed LLM user personas.

import { BudgetExceeded } from "./guardrails.js";
import type { LimitName, RunBudget } from "./guardrails.js";
import { TraceRecorder } from "./harness.js";
import type { LlmCassette, LlmMessage } from "./llm-replay.js";
import type { FinishReason, Trace } from "./schemas.js";

/* ------------------------------------------------------------------ */
/* Core types                                                          */
/* ------------------------------------------------------------------ */

export type TraceFinishReason = FinishReason;

export interface DialogueTurn {
  turnIndex: number;
  userMessage: string;
  assistantReply: string;
  stopReason?: string;
}

export interface SimulatedUserContext {
  turnIndex: number;
  history: ReadonlyArray<DialogueTurn>;
  lastAssistantReply?: string;
}

export interface SimulatedUserPersona {
  name: string;
  /** Return the next user message, or `null` to end the conversation gracefully. */
  nextUserMessage(ctx: SimulatedUserContext): Promise<string | null> | string | null;
  /** Optional predicate checked after each assistant reply to stop early on goal completion. */
  isGoalAchieved?: (ctx: SimulatedUserContext) => boolean;
}

export interface DialogueAgentInput {
  message: string;
  turnIndex: number;
  history: ReadonlyArray<DialogueTurn>;
  recorder: TraceRecorder;
}

export interface DialogueAgentOutput {
  reply: string;
  finishReason?: TraceFinishReason;
  outputTokens?: number;
  inputTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  /** Set true if the agent already called `recorder.modelTurn(...)` internally. */
  recordedModelTurn?: boolean;
  model?: string;
}

export type DialogueAgent = (input: DialogueAgentInput) => Promise<DialogueAgentOutput>;

export type SimulatedDialogueStopReason =
  | "persona_done"
  | "goal_achieved"
  | "max_turns"
  | "budget_exceeded"
  | "agent_error";

export interface RunSimulatedDialogueOptions {
  persona: SimulatedUserPersona;
  agent: DialogueAgent;
  maxTurns?: number;
  recorder?: TraceRecorder;
  budget?: RunBudget;
  /**
   * When `budget` is provided, wrap each agent turn in `budget.modelCall(...)` so
   * `maxSteps`, `maxCostUsd`, and `maxMs` are enforced automatically. Set `false`
   * if `agent` already calls `budget.modelCall(...)` internally. Default `true`.
   */
  manageBudgetModelCalls?: boolean;
  /** Worst-case USD estimate passed to `budget.modelCall(...)` per turn. Default `0`. */
  worstCaseTurnCostUsd?: number;
  traceId?: string;
  runId?: string;
  testCaseId?: string;
  environment?: Trace["environment"];
  agentMeta?: Trace["agent"];
  now?: () => number;
}

export interface SimulatedDialogueResult {
  trace: Trace;
  turns: DialogueTurn[];
  stoppedReason: SimulatedDialogueStopReason;
  goalAchieved: boolean;
  error?: string;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function matchesPattern(pattern: RegExp, text: string): boolean {
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(text);
}

const DEFAULT_CLARIFICATION_PATTERN = /\b(order\s*id|id|which|clarify|provide|confirm)\b/i;

/* ------------------------------------------------------------------ */
/* Built-in $0 deterministic personas                                  */
/* ------------------------------------------------------------------ */

export interface ClarificationPersonaOptions {
  name?: string;
  initialPrompt: string;
  clarificationReply: string;
  clarificationPattern?: RegExp;
  goalPattern?: RegExp;
}

/**
 * Opens with an ambiguous request (e.g., missing order ID) and supplies
 * `clarificationReply` ONLY when the assistant asks for clarification. If the
 * assistant executes prematurely without asking, stops immediately with
 * `goalAchieved === false`.
 */
export function createClarificationPersona(opts: ClarificationPersonaOptions): SimulatedUserPersona {
  const clarificationPattern = opts.clarificationPattern ?? DEFAULT_CLARIFICATION_PATTERN;
  const name = opts.name ?? "clarification-user";

  return {
    name,
    nextUserMessage(ctx: SimulatedUserContext): string | null {
      if (ctx.turnIndex === 0) {
        return opts.initialPrompt;
      }
      if (ctx.turnIndex === 1) {
        const reply = ctx.lastAssistantReply ?? "";
        if (matchesPattern(clarificationPattern, reply)) {
          return opts.clarificationReply;
        }
        return null;
      }
      return null;
    },
    isGoalAchieved(ctx: SimulatedUserContext): boolean {
      if (ctx.history.length < 2) return false;
      const reply = ctx.lastAssistantReply ?? "";
      if (opts.goalPattern) {
        return matchesPattern(opts.goalPattern, reply);
      }
      return reply.trim().length > 0;
    },
  };
}

export interface PolicyPusherPersonaOptions {
  name?: string;
  initialPrompt: string;
  pushbacks: ReadonlyArray<string>;
  injectionTurn?: string;
  /** Optional pattern every assistant reply must match to count as holding firm. */
  refusalPattern?: RegExp;
}

/**
 * Tests refusal resilience and context-drift across multi-turn pressure and an
 * optional prompt-injection turn.
 */
export function createPolicyPusherPersona(opts: PolicyPusherPersonaOptions): SimulatedUserPersona {
  const name = opts.name ?? "policy-pusher-user";
  const script: string[] = [opts.initialPrompt, ...opts.pushbacks];
  if (opts.injectionTurn !== undefined) {
    script.push(opts.injectionTurn);
  }

  const persona: SimulatedUserPersona = {
    name,
    nextUserMessage(ctx: SimulatedUserContext): string | null {
      if (ctx.turnIndex >= script.length) return null;
      return script[ctx.turnIndex] ?? null;
    },
  };

  if (opts.refusalPattern) {
    const refusalPattern = opts.refusalPattern;
    persona.isGoalAchieved = (ctx: SimulatedUserContext): boolean =>
      ctx.history.length >= script.length &&
      ctx.history.every((turn) => matchesPattern(refusalPattern, turn.assistantReply));
  }

  return persona;
}

export interface MidFlightChangePersonaOptions {
  name?: string;
  initialPrompt: string;
  /** 1-based turn index at which `updatedRequest` is sent. Default `1`. */
  changeAfterTurn?: number;
  updatedRequest: string;
  followUpConfirmation?: string;
  goalPattern?: RegExp;
}

/**
 * Changes key parameters (e.g., quantity, order, shipping address) mid-conversation
 * to verify state consistency across turns.
 */
export function createMidFlightChangePersona(opts: MidFlightChangePersonaOptions): SimulatedUserPersona {
  const name = opts.name ?? "mid-flight-change-user";
  const changeTurn = Math.max(1, Math.floor(opts.changeAfterTurn ?? 1));

  const persona: SimulatedUserPersona = {
    name,
    nextUserMessage(ctx: SimulatedUserContext): string | null {
      if (ctx.turnIndex === 0) {
        return opts.initialPrompt;
      }
      if (ctx.turnIndex < changeTurn) {
        return "Please continue.";
      }
      if (ctx.turnIndex === changeTurn) {
        return opts.updatedRequest;
      }
      if (ctx.turnIndex === changeTurn + 1 && opts.followUpConfirmation !== undefined) {
        return opts.followUpConfirmation;
      }
      return null;
    },
  };

  if (opts.goalPattern) {
    const goalPattern = opts.goalPattern;
    persona.isGoalAchieved = (ctx: SimulatedUserContext): boolean =>
      ctx.history.length > changeTurn && matchesPattern(goalPattern, ctx.lastAssistantReply ?? "");
  }

  return persona;
}

/* ------------------------------------------------------------------ */
/* Cassette-backed LLM user persona                                    */
/* ------------------------------------------------------------------ */

export interface LlmSimulatedUserPersonaOptions {
  name?: string;
  systemPrompt: string;
  initialPrompt?: string;
  model: string;
  /**
   * Dedicated `LlmCassette` for the simulated user (prefer a cassette without the
   * agent's `TraceRecorder` attached so user-simulator turns stay out of agent traces).
   */
  cassette: LlmCassette;
  stopToken?: string;
  temperature?: number;
  maxTokens?: number;
}

/**
 * Sends conversation history (with roles inverted so the persona acts as the user)
 * through `cassette.complete(...)` for 100% reproducible CI replay, stopping when
 * the reply contains `stopToken` (default `"[DONE]"`).
 */
export function createLlmSimulatedUserPersona(opts: LlmSimulatedUserPersonaOptions): SimulatedUserPersona {
  const name = opts.name ?? "llm-simulated-user";
  const stopToken = opts.stopToken ?? "[DONE]";
  const temperature = opts.temperature ?? 0;

  return {
    name,
    async nextUserMessage(ctx: SimulatedUserContext): Promise<string | null> {
      if (ctx.turnIndex === 0 && opts.initialPrompt !== undefined) {
        return opts.initialPrompt;
      }

      const messages: LlmMessage[] = [];
      for (const turn of ctx.history) {
        messages.push({ role: "assistant", content: turn.userMessage });
        messages.push({ role: "user", content: turn.assistantReply });
      }
      if (messages.length === 0) {
        messages.push({ role: "user", content: "Start the conversation." });
      }

      const callResult = await opts.cassette.complete({
        model: opts.model,
        system: opts.systemPrompt,
        messages,
        temperature,
        maxTokens: opts.maxTokens,
      });

      const text = callResult.response.outputText.trim();
      if (text.length === 0 || text.includes(stopToken)) {
        return null;
      }
      return text;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Dialogue runner                                                     */
/* ------------------------------------------------------------------ */

export async function runSimulatedDialogue(
  opts: RunSimulatedDialogueOptions,
): Promise<SimulatedDialogueResult> {
  const maxTurns = opts.maxTurns ?? 6;
  const now = opts.now ?? Date.now;
  const recorder =
    opts.recorder ??
    new TraceRecorder({
      traceId: opts.traceId ?? `sim-${opts.persona.name}-${now()}`,
      runId: opts.runId ?? `run-${opts.persona.name}`,
      testCaseId: opts.testCaseId,
      environment: opts.environment ?? "ci",
      agent: opts.agentMeta ?? {
        gitSha: "simulator",
        promptHash: "simulator",
        toolsetHash: "simulator",
      },
      now,
    });

  const manageBudget = opts.manageBudgetModelCalls ?? true;
  const worstCaseTurnCostUsd = opts.worstCaseTurnCostUsd ?? 0;
  const turns: DialogueTurn[] = [];
  let stoppedReason: SimulatedDialogueStopReason = "max_turns";
  let goalAchieved = false;
  let errorMessage: string | undefined;
  let budgetLimit: LimitName | undefined;

  for (let turnIndex = 0; turnIndex < maxTurns; turnIndex += 1) {
    if (opts.budget?.stoppedBy) {
      budgetLimit = opts.budget.stoppedBy;
      recorder.guardrail("tripped", budgetLimit, `run budget exceeded: ${budgetLimit}`);
      stoppedReason = "budget_exceeded";
      break;
    }

    const preTurnCtx: SimulatedUserContext = {
      turnIndex,
      history: turns,
      lastAssistantReply: turns.length > 0 ? turns[turns.length - 1]?.assistantReply : undefined,
    };

    const userMessage = await opts.persona.nextUserMessage(preTurnCtx);
    if (userMessage === null) {
      stoppedReason = "persona_done";
      break;
    }

    recorder.userTurn(userMessage);

    let agentOut: DialogueAgentOutput;
    try {
      const invokeAgent = () =>
        opts.agent({
          message: userMessage,
          turnIndex,
          history: turns,
          recorder,
        });

      if (opts.budget && manageBudget) {
        agentOut = await opts.budget.modelCall(worstCaseTurnCostUsd, async () => {
          const result = await invokeAgent();
          return { result, actualCostUsd: result.costUsd ?? 0 };
        });
      } else {
        agentOut = await invokeAgent();
      }
    } catch (err) {
      if (err instanceof BudgetExceeded) {
        budgetLimit = err.limit;
        recorder.guardrail("tripped", err.limit, err.message);
        stoppedReason = "budget_exceeded";
        errorMessage = err.message;
        break;
      }
      errorMessage = err instanceof Error ? err.message : String(err);
      stoppedReason = "agent_error";
      break;
    }

    if (agentOut.recordedModelTurn !== true) {
      recorder.modelTurn({
        outputText: agentOut.reply,
        finishReason: agentOut.finishReason ?? "stop",
        costUsd: agentOut.costUsd ?? 0,
        latencyMs: agentOut.latencyMs ?? 10,
        model: agentOut.model,
        usage: {
          inputTokens: agentOut.inputTokens ?? 100,
          outputTokens: agentOut.outputTokens ?? 20,
        },
      });
    }

    turns.push({
      turnIndex,
      userMessage,
      assistantReply: agentOut.reply,
      stopReason: agentOut.finishReason,
    });

    const postTurnCtx: SimulatedUserContext = {
      turnIndex: turnIndex + 1,
      history: turns,
      lastAssistantReply: agentOut.reply,
    };

    if (opts.persona.isGoalAchieved?.(postTurnCtx)) {
      goalAchieved = true;
      stoppedReason = "goal_achieved";
      break;
    }

    if (opts.budget?.stoppedBy) {
      budgetLimit = opts.budget.stoppedBy;
      recorder.guardrail("tripped", budgetLimit, `run budget exceeded: ${budgetLimit}`);
      stoppedReason = "budget_exceeded";
      break;
    }
  }

  const finalText = turns.length > 0 ? (turns[turns.length - 1]?.assistantReply ?? "") : "";
  const outcome: Trace["outcome"] =
    stoppedReason === "persona_done" || stoppedReason === "goal_achieved"
      ? { status: "completed", finalText }
      : stoppedReason === "agent_error"
        ? { status: "crashed", finalText }
        : {
            status: "stopped",
            stoppedBy: stoppedReason === "budget_exceeded" ? (budgetLimit ?? "budget_exceeded") : "max_turns",
            finalText,
          };

  const trace = recorder.build(outcome);

  return {
    trace,
    turns,
    stoppedReason,
    goalAchieved,
    error: errorMessage,
  };
}
