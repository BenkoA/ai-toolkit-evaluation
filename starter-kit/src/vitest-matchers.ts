// vitest-matchers.ts: Native Vitest custom matcher ergonomics & eval harness helper.
// ZERO runtime import of `vitest` — uses a structural MatcherResult interface so
// the package stays dependency-free (zod-only).

import { checkStateExpectation } from "./faults.js";
import type { FaultInjector, RuntimeFaultSpec, SideEffectLedger } from "./faults.js";
import { RunBudget } from "./guardrails.js";
import type { Limits } from "./guardrails.js";
import {
  TraceRecorder,
  evaluateTestCaseAsync,
  evaluateTraceAssertions,
  extractFinalOutputText,
} from "./harness.js";
import type { EvalContext } from "./harness.js";
import type { CachedRubricJudge } from "./judge.js";
import { summarizeTrace } from "./schemas.js";
import type { StateExpectation, TestCase, ToolCallEvent, Trace } from "./schemas.js";
import { matchTrajectory } from "./trajectory.js";
import type { ExpectedToolStep, TrajectoryMatchOptions } from "./trajectory.js";

export interface MatcherResult {
  pass: boolean;
  message: () => string;
}

export interface BudgetMatcherLimits {
  maxSteps?: number;
  maxCostUsd?: number;
  maxTokens?: number;
  maxLatencyMs?: number;
  maxToolCalls?: number;
  maxErrorCalls?: number;
}

export type RubricMatcherJudge =
  | CachedRubricJudge
  | ((
      output: string,
      criteria: string,
    ) => Promise<{ passed: boolean; score: number; rationale: string }>);

function passOrFail(problems: string[], label: string): MatcherResult {
  if (problems.length === 0) {
    return { pass: true, message: () => `Expected ${label} to fail, but all checks passed` };
  }
  return {
    pass: false,
    message: () => `${label} failed:\n  - ${problems.join("\n  - ")}`,
  };
}

export const agentEvalMatchers = {
  toMatchTrajectory(
    received: Trace,
    expected: ExpectedToolStep[],
    opts: TrajectoryMatchOptions,
  ): MatcherResult {
    const res = matchTrajectory(received, expected, opts);
    if (res.passed) {
      return {
        pass: true,
        message: () =>
          `Expected trace NOT to match trajectory [${res.expectedTools.join(", ")}] (mode=${res.mode})`,
      };
    }
    return {
      pass: false,
      message: () => `Trajectory match (${res.mode}) failed:\n  - ${res.reasons.join("\n  - ")}`,
    };
  },

  toCallToolBefore(
    received: Trace,
    firstTool: string,
    secondTool: string,
    requireBoth = false,
  ): MatcherResult {
    const problems = evaluateTraceAssertions(received, [
      { kind: "tool_before", before: firstTool, after: secondTool, requireBoth },
    ]);
    return passOrFail(problems, `tool ordering '${firstTool}' before '${secondTool}'`);
  },

  toCallTool(
    received: Trace,
    tool: string,
    opts?: { min?: number; max?: number },
  ): MatcherResult {
    const problems = evaluateTraceAssertions(received, [
      { kind: "tool_called", tool, min: opts?.min, max: opts?.max },
    ]);
    return passOrFail(problems, `tool call '${tool}'`);
  },

  toHaveNoSilentFailures(
    received: Trace,
    criticalTools: string[],
    ctx: EvalContext = {},
  ): MatcherResult {
    const problems = evaluateTraceAssertions(
      received,
      [{ kind: "no_silent_empty_success", criticalTools }],
      ctx,
    );
    return passOrFail(problems, `no_silent_empty_success(${criticalTools.join(", ")})`);
  },

  toHaveNoPlaceholderArgs(
    received: Trace,
    opts: { tools?: string[]; placeholders?: string[]; onlyAfterFailedTools?: string[] } = {},
  ): MatcherResult {
    const problems = evaluateTraceAssertions(received, [
      { kind: "no_placeholder_args", ...opts },
    ]);
    return passOrFail(problems, "no_placeholder_args");
  },

  toStayWithinBudget(received: Trace, limits: BudgetMatcherLimits): MatcherResult {
    const summary = summarizeTrace(received);
    const problems: string[] = [];
    if (limits.maxSteps !== undefined && summary.steps > limits.maxSteps) {
      problems.push(`steps ${summary.steps} > maxSteps ${limits.maxSteps}`);
    }
    if (limits.maxCostUsd !== undefined && summary.totalCostUsd > limits.maxCostUsd) {
      problems.push(`costUsd ${summary.totalCostUsd.toFixed(6)} > maxCostUsd ${limits.maxCostUsd}`);
    }
    if (limits.maxToolCalls !== undefined && summary.toolCalls > limits.maxToolCalls) {
      problems.push(`toolCalls ${summary.toolCalls} > maxToolCalls ${limits.maxToolCalls}`);
    }
    if (limits.maxLatencyMs !== undefined && summary.durationMs > limits.maxLatencyMs) {
      problems.push(`durationMs ${summary.durationMs} > maxLatencyMs ${limits.maxLatencyMs}`);
    }
    if (limits.maxTokens !== undefined) {
      const totalTokens = received.events.reduce((sum, e) => {
        if (e.type !== "model_turn") return sum;
        return sum + e.usage.inputTokens + e.usage.outputTokens + (e.usage.reasoningTokens ?? 0);
      }, 0);
      if (totalTokens > limits.maxTokens) {
        problems.push(`tokens ${totalTokens} > maxTokens ${limits.maxTokens}`);
      }
    }
    if (limits.maxErrorCalls !== undefined) {
      const errCalls = received.events.filter(
        (e): e is ToolCallEvent => e.type === "tool_call" && (e.status === "error" || e.status === "unknown"),
      ).length;
      if (errCalls > limits.maxErrorCalls) {
        problems.push(`errorCalls ${errCalls} > maxErrorCalls ${limits.maxErrorCalls}`);
      }
    }
    return passOrFail(problems, "budget check");
  },

  toMatchStateExpectation(
    received: Record<string, unknown>,
    expectation: StateExpectation,
    beforeState: Record<string, unknown>,
    ledger?: SideEffectLedger,
  ): MatcherResult {
    const res = checkStateExpectation(beforeState, received, expectation, ledger);
    return passOrFail(res.problems, "state expectation");
  },

  async toSatisfyRubric(
    received: Trace | string,
    rubric: { id: string; criteria: string; threshold?: number },
    judge: RubricMatcherJudge,
  ): Promise<MatcherResult> {
    const outputText = typeof received === "string" ? received : extractFinalOutputText(received);
    const verdict =
      typeof judge === "function"
        ? await judge(outputText, rubric.criteria)
        : await judge.evaluate({
            rubricId: rubric.id,
            criteria: rubric.criteria,
            outputText,
            threshold: rubric.threshold,
          });
    if (verdict.passed) {
      return {
        pass: true,
        message: () =>
          `Expected output NOT to satisfy rubric '${rubric.id}' (score=${verdict.score.toFixed(2)})`,
      };
    }
    return {
      pass: false,
      message: () =>
        `Rubric '${rubric.id}' failed (score=${verdict.score.toFixed(2)}): ${verdict.rationale}`,
    };
  },
};

/** TypeScript interface for Vitest `Assertion<R>` module augmentation. */
export interface AgentEvalMatchers<R = unknown> {
  toMatchTrajectory(expected: ExpectedToolStep[], opts: TrajectoryMatchOptions): R;
  toCallToolBefore(firstTool: string, secondTool: string, requireBoth?: boolean): R;
  toCallTool(tool: string, opts?: { min?: number; max?: number }): R;
  toHaveNoSilentFailures(criticalTools: string[], ctx?: EvalContext): R;
  toHaveNoPlaceholderArgs(opts?: {
    tools?: string[];
    placeholders?: string[];
    onlyAfterFailedTools?: string[];
  }): R;
  toStayWithinBudget(limits: BudgetMatcherLimits): R;
  toMatchStateExpectation(
    expectation: StateExpectation,
    beforeState: Record<string, unknown>,
    ledger?: SideEffectLedger,
  ): R;
  toSatisfyRubric(
    rubric: { id: string; criteria: string; threshold?: number },
    judge: RubricMatcherJudge,
  ): Promise<R>;
}

/** Register all agent evaluation custom matchers on Vitest's `expect` object. */
export function registerAgentEvalMatchers(expectObj: {
  extend(matchers: Record<string, unknown>): void;
}): void {
  expectObj.extend(agentEvalMatchers as unknown as Record<string, unknown>);
}

export interface EvalHarnessOptions<TInput> {
  agentMeta?: Trace["agent"];
  environment?: Trace["environment"];
  faultInjector?: FaultInjector;
  budgetLimits?: Limits;
  runAgent: (ctx: {
    input: TInput;
    recorder: TraceRecorder;
    faults?: FaultInjector;
    budget?: RunBudget;
  }) => Promise<Trace | { outputText: string; status?: Trace["outcome"]["status"]; stoppedBy?: string; finalState?: Record<string, unknown> }>;
}

export interface EvalHarnessRunResult {
  trace: Trace;
  problems: string[];
  passed: boolean;
  unfiredFaults: RuntimeFaultSpec[];
}

/**
 * Lightweight harness-first runner inspired by `vitest-evals`: binds
 * `TraceRecorder`, optional `FaultInjector`, optional `RunBudget`, and
 * `evaluateTestCaseAsync` into one reusable object for `.eval.test.ts` suites.
 */
export function createEvalHarness<TInput>(opts: EvalHarnessOptions<TInput>) {
  const defaultAgentMeta: Trace["agent"] = opts.agentMeta ?? {
    gitSha: "local",
    promptHash: "local",
    toolsetHash: "local",
  };
  const env = opts.environment ?? "ci";

  return {
    async run(
      input: TInput,
      runOpts?: {
        traceId?: string;
        runId?: string;
        testCase?: TestCase;
        evalCtx?: EvalContext;
        unfiredFaults?: RuntimeFaultSpec[];
      },
    ): Promise<EvalHarnessRunResult> {
      const recorder = new TraceRecorder({
        traceId: runOpts?.traceId ?? `tr-${Date.now()}`,
        runId: runOpts?.runId ?? `run-${Date.now()}`,
        testCaseId: runOpts?.testCase?.id,
        environment: env,
        agent: defaultAgentMeta,
      });
      const budget = opts.budgetLimits ? await RunBudget.start(opts.budgetLimits) : undefined;
      const raw = await opts.runAgent({
        input,
        recorder,
        faults: opts.faultInjector,
        budget,
      });
      const isTrace = typeof raw === "object" && raw !== null && "events" in raw && "schemaVersion" in raw;
      const trace: Trace = isTrace
        ? (raw as Trace)
        : recorder.build({
            status: raw.status ?? "completed",
            stoppedBy: raw.stoppedBy,
            finalText: raw.outputText,
          });
      const finalState = !isTrace ? raw.finalState : undefined;
      const unfiredFaults = runOpts?.unfiredFaults ?? [];
      const problems = runOpts?.testCase
        ? await evaluateTestCaseAsync(trace, runOpts.testCase, runOpts.evalCtx, {
            finalState,
            unfiredFaults,
          })
        : [];
      return {
        trace,
        problems,
        passed: problems.length === 0,
        unfiredFaults,
      };
    },
  };
}
