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
        latencyMs: agentOut.latencyMs ?? 0,
        model: agentOut.model,
        usage: {
          inputTokens: agentOut.inputTokens ?? 0,
          outputTokens: agentOut.outputTokens ?? 0,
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

/* ================================================================== */
/* Hybrid Scripted + Dynamic Scenario DSL & Conversation Rollback      */
/* ================================================================== */

export interface ScenarioState {
  turns: DialogueTurn[];
  lastAssistantReply?: string;
  recorder: TraceRecorder;
  checkpointName?: string;
}

export type ScenarioStep =
  | { kind: "user"; message: string | ((state: ScenarioState) => string) }
  | { kind: "agent" }
  | { kind: "proceed"; maxTurns: number; persona?: SimulatedUserPersona }
  | {
      kind: "assert";
      label: string;
      check: (state: ScenarioState) => void | string | string[] | Promise<void | string | string[]>;
    }
  | { kind: "checkpoint"; name: string }
  | { kind: "rollback"; name: string };

export const scenarioStep = {
  user(message: string | ((state: ScenarioState) => string)): ScenarioStep {
    return { kind: "user", message };
  },
  agent(): ScenarioStep {
    return { kind: "agent" };
  },
  proceed(maxTurns: number, persona?: SimulatedUserPersona): ScenarioStep {
    return { kind: "proceed", maxTurns, persona };
  },
  assert(
    label: string,
    check: (state: ScenarioState) => void | string | string[] | Promise<void | string | string[]>,
  ): ScenarioStep {
    return { kind: "assert", label, check };
  },
  checkpoint(name: string): ScenarioStep {
    return { kind: "checkpoint", name };
  },
  rollbackTo(name: string): ScenarioStep {
    return { kind: "rollback", name };
  },
};

export interface RunScenarioScriptOptions {
  agent: DialogueAgent;
  steps: ScenarioStep[];
  defaultPersona?: SimulatedUserPersona;
  recorder?: TraceRecorder;
  budget?: RunBudget;
  /** Fail fast if agent returns empty/whitespace reply instead of looping (default: true). */
  failOnEmptyReply?: boolean;
  /** Circuit breaker: stop if assistant repeats identical text N times (default: 2). */
  maxIdenticalAssistantReplies?: number;
  snapshotState?: () => unknown;
  restoreState?: (snapshot: unknown) => void;
  traceId?: string;
  runId?: string;
  testCaseId?: string;
  environment?: Trace["environment"];
  agentMeta?: Trace["agent"];
  now?: () => number;
}

export interface ScenarioScriptResult {
  passed: boolean;
  trace: Trace;
  turns: DialogueTurn[];
  assertionFailures: string[];
  checkpoints: string[];
  branches: number;
  stoppedReason: "completed" | "empty_reply" | "loop_breaker" | "budget_exceeded" | "agent_error";
}

/**
 * Runs a hybrid scripted + dynamic multi-turn scenario with inline assertions,
 * empty-reply/loop circuit breakers, and Petri-style conversation rollback checkpoints.
 */
export async function runScenarioScript(opts: RunScenarioScriptOptions): Promise<ScenarioScriptResult> {
  const recorder =
    opts.recorder ??
    new TraceRecorder({
      traceId: opts.traceId ?? `scenario-${Date.now()}`,
      runId: opts.runId ?? `run-${Date.now()}`,
      testCaseId: opts.testCaseId,
      environment: opts.environment ?? "ci",
      agent: opts.agentMeta ?? { gitSha: "local", promptHash: "local", toolsetHash: "local" },
      now: opts.now,
    });

  const failOnEmpty = opts.failOnEmptyReply ?? true;
  const maxIdentical = opts.maxIdenticalAssistantReplies ?? 2;
  const turns: DialogueTurn[] = [];
  const assertionFailures: string[] = [];
  const checkpointMap = new Map<string, { turns: DialogueTurn[]; stateSnapshot?: unknown }>();
  let pendingUserMessage: string | undefined;
  let stoppedReason: ScenarioScriptResult["stoppedReason"] = "completed";
  let branches = 0;

  const state = (): ScenarioState => ({
    turns,
    lastAssistantReply: turns.length > 0 ? turns[turns.length - 1]?.assistantReply : undefined,
    recorder,
  });

  const runAgentTurn = async (userMessage: string): Promise<boolean> => {
    if (opts.budget?.stoppedBy) {
      recorder.guardrail("tripped", opts.budget.stoppedBy, "scenario budget exceeded");
      stoppedReason = "budget_exceeded";
      return false;
    }
    recorder.userTurn(userMessage);
    let out: DialogueAgentOutput;
    try {
      out = await opts.agent({
        message: userMessage,
        turnIndex: turns.length,
        history: turns,
        recorder,
      });
    } catch {
      stoppedReason = "agent_error";
      return false;
    }
    if (failOnEmpty && out.reply.trim() === "") {
      assertionFailures.push("agent returned empty reply (circuit breaker triggered)");
      stoppedReason = "empty_reply";
      return false;
    }
    if (out.recordedModelTurn !== true) {
      recorder.modelTurn({
        outputText: out.reply,
        finishReason: out.finishReason ?? "stop",
        costUsd: out.costUsd ?? 0,
        latencyMs: out.latencyMs ?? 0,
        model: out.model,
        usage: {
          inputTokens: out.inputTokens ?? 0,
          outputTokens: out.outputTokens ?? 0,
        },
      });
    }
    turns.push({
      turnIndex: turns.length,
      userMessage,
      assistantReply: out.reply,
      stopReason: out.finishReason,
    });
    const norm = out.reply.trim();
    const identicalCount = turns.filter((t) => t.assistantReply.trim() === norm).length;
    if (norm.length > 0 && identicalCount >= maxIdentical + 1) {
      recorder.guardrail("tripped", "maxIdenticalCalls", `identical assistant reply repeated ${identicalCount} times`);
      stoppedReason = "loop_breaker";
      return false;
    }
    return true;
  };

  for (const step of opts.steps) {
    if (stoppedReason !== "completed") break;

    if (step.kind === "user") {
      pendingUserMessage = typeof step.message === "function" ? step.message(state()) : step.message;
    } else if (step.kind === "agent") {
      if (pendingUserMessage === undefined) {
        assertionFailures.push("scenarioStep.agent() called without a preceding user() message");
        break;
      }
      const msg = pendingUserMessage;
      pendingUserMessage = undefined;
      await runAgentTurn(msg);
    } else if (step.kind === "proceed") {
      const persona = step.persona ?? opts.defaultPersona;
      if (!persona) {
        assertionFailures.push("scenarioStep.proceed() requires a persona or defaultPersona");
        break;
      }
      for (let i = 0; i < step.maxTurns; i++) {
        const nextMsg = await persona.nextUserMessage({
          turnIndex: turns.length,
          history: turns,
          lastAssistantReply: state().lastAssistantReply,
        });
        if (nextMsg === null) break;
        const ok = await runAgentTurn(nextMsg);
        if (!ok) break;
        if (
          persona.isGoalAchieved?.({
            turnIndex: turns.length,
            history: turns,
            lastAssistantReply: state().lastAssistantReply,
          })
        ) {
          break;
        }
      }
    } else if (step.kind === "assert") {
      try {
        const res = await step.check(state());
        if (typeof res === "string" && res.length > 0) {
          assertionFailures.push(`[${step.label}] ${res}`);
        } else if (Array.isArray(res) && res.length > 0) {
          for (const msg of res) assertionFailures.push(`[${step.label}] ${msg}`);
        }
      } catch (err) {
        assertionFailures.push(`[${step.label}] ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (step.kind === "checkpoint") {
      checkpointMap.set(step.name, {
        turns: turns.map((t) => ({ ...t })),
        stateSnapshot: opts.snapshotState?.(),
      });
    } else if (step.kind === "rollback") {
      const snap = checkpointMap.get(step.name);
      if (!snap) {
        assertionFailures.push(`rollbackTo('${step.name}'): checkpoint not found`);
        break;
      }
      turns.splice(0, turns.length, ...snap.turns.map((t) => ({ ...t })));
      if (opts.restoreState && snap.stateSnapshot !== undefined) {
        opts.restoreState(snap.stateSnapshot);
      }
      pendingUserMessage = undefined;
      branches += 1;
    }
  }

  const finalText = turns.length > 0 ? (turns[turns.length - 1]?.assistantReply ?? "") : "";
  const trace = recorder.build({
    status:
      stoppedReason === "completed"
        ? "completed"
        : stoppedReason === "agent_error"
          ? "crashed"
          : "stopped",
    stoppedBy: stoppedReason === "completed" ? undefined : stoppedReason,
    finalText,
  });

  return {
    passed: assertionFailures.length === 0 && stoppedReason === "completed",
    trace,
    turns,
    assertionFailures,
    checkpoints: [...checkpointMap.keys()],
    branches,
    stoppedReason,
  };
}

export interface PersonaPreset {
  id: string;
  label: string;
  description: string;
}

export interface PersonaScenarioCase<TScenario> {
  id: string;
  persona: PersonaPreset;
  scenario: TScenario;
}

/** Cross-product expansion of personas x scenarios ready for Vitest `it.each(...)`. */
export function expandPersonaMatrix<TScenario extends { id: string }>(
  personas: ReadonlyArray<PersonaPreset>,
  scenarios: ReadonlyArray<TScenario>,
): Array<PersonaScenarioCase<TScenario>> {
  const out: Array<PersonaScenarioCase<TScenario>> = [];
  for (const persona of personas) {
    for (const scenario of scenarios) {
      out.push({
        id: `${persona.id}__${scenario.id}`,
        persona,
        scenario,
      });
    }
  }
  return out;
}
