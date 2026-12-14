// mutations.ts: mutation testing ("test the tests") for agent evaluation suites.
// Verifies that an assertion suite achieves a 100% kill score against known broken-agent
// mutants while maintaining a 0% false-positive rate on the healthy reference agent.

import { summarizeTrace } from "./schemas.js";
import type { ToolCallEvent, Trace } from "./schemas.js";

export interface ToolPolicySpec {
  /** Exhaustive allowlist of tools the agent may invoke in this scenario. */
  allowedTools?: string[];
  /** Per-tool argument predicate returning an error message string when invalid, or null/undefined when valid. */
  argPredicates?: Record<string, (args: unknown) => string | null | undefined>;
  /** Optional completeness predicate on final output / trace summary. */
  outputPredicate?: (finalText: string, trace: Trace) => string | null | undefined;
}

/**
 * Evaluates tool-allowlist, argument-policy predicates, and output completeness against a v2 Trace.
 */
export function checkToolPolicyAssertions(trace: Trace, policy: ToolPolicySpec): string[] {
  const problems: string[] = [];
  const allowed = policy.allowedTools ? new Set(policy.allowedTools) : undefined;
  const toolCalls = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

  for (const call of toolCalls) {
    if (allowed && !allowed.has(call.tool)) {
      problems.push(`allowedTools: disallowed tool '${call.tool}' was called (callId ${call.callId})`);
    }
    const predicate = policy.argPredicates?.[call.tool];
    if (predicate) {
      const violation = predicate(call.args);
      if (violation) {
        problems.push(`argPredicate[${call.tool}]: ${violation}`);
      }
    }
  }

  if (policy.outputPredicate) {
    const outIssue = policy.outputPredicate(trace.outcome.finalText, trace);
    if (outIssue) {
      problems.push(`outputCompleteness: ${outIssue}`);
    }
  }

  const summary = summarizeTrace(trace);
  if (summary.truncatedTurns > 0 && policy.outputPredicate) {
    problems.push(`outputCompleteness: trace contains ${summary.truncatedTurns} truncated model turn(s)`);
  }

  return problems;
}

export interface MutationScenario<TRun> {
  /** Unique mutant identifier (e.g. 'blind_retry_without_readback'). */
  id: string;
  /** Human-readable description of the simulated production defect. */
  description: string;
  /** Executes the healthy reference agent under the exact same scenario & faults. */
  runHealthy: () => Promise<TRun>;
  /** Executes the mutated broken agent under the exact same scenario & faults. */
  runMutant: () => Promise<TRun>;
  /** Evaluates v2 assertions + guardrails + state expectations (`[]` = pass). */
  evaluateV2: (run: TRun) => string[];
  /** Optional v1 `assert*` evaluator (`[]` = pass) to verify v1/v2 detector parity. */
  evaluateV1?: (run: TRun) => string[];
}

export interface MutantEvaluationResult {
  id: string;
  description: string;
  healthyPassed: boolean;
  healthyV2Problems: string[];
  healthyV1Errors: string[];
  killed: boolean;
  killedByV2: boolean;
  killedByV1: boolean;
  mutantV2Problems: string[];
  mutantV1Errors: string[];
}

export interface MutationSuiteReport {
  totalMutants: number;
  killedMutants: number;
  survivedMutants: string[];
  /** Fraction of broken mutants caught (`killedMutants / totalMutants`, target `1.0`). */
  killScore: number;
  v2KillScore: number;
  v1KillScore: number;
  healthyBaselineRuns: number;
  falsePositives: number;
  /** Fraction of healthy baseline runs falsely flagged (`falsePositives / healthyBaselineRuns`, target `0.0`). */
  falsePositiveRate: number;
  results: MutantEvaluationResult[];
}

/**
 * Runs every scenario against both the healthy reference agent and its broken mutant,
 * computing the Mutation Kill Score and Healthy False-Positive Rate across v2 and v1 assertions.
 */
export async function runMutationSuite<TRun>(
  scenarios: MutationScenario<TRun>[],
): Promise<MutationSuiteReport> {
  if (scenarios.length === 0) {
    throw new Error("runMutationSuite requires at least one MutationScenario");
  }

  const results: MutantEvaluationResult[] = [];

  for (const scenario of scenarios) {
    const healthyRun = await scenario.runHealthy();
    const healthyV2Problems = scenario.evaluateV2(healthyRun);
    const healthyV1Errors = scenario.evaluateV1 ? scenario.evaluateV1(healthyRun) : [];
    const healthyPassed = healthyV2Problems.length === 0 && healthyV1Errors.length === 0;

    const mutantRun = await scenario.runMutant();
    const mutantV2Problems = scenario.evaluateV2(mutantRun);
    const mutantV1Errors = scenario.evaluateV1 ? scenario.evaluateV1(mutantRun) : [];
    const killedByV2 = mutantV2Problems.length > 0;
    const killedByV1 = scenario.evaluateV1 ? mutantV1Errors.length > 0 : killedByV2;
    const killed = killedByV2 && killedByV1;

    results.push({
      id: scenario.id,
      description: scenario.description,
      healthyPassed,
      healthyV2Problems,
      healthyV1Errors,
      killed,
      killedByV2,
      killedByV1,
      mutantV2Problems,
      mutantV1Errors,
    });
  }

  const totalMutants = results.length;
  const killedMutants = results.filter((r) => r.killed).length;
  const killedV2Count = results.filter((r) => r.killedByV2).length;
  const killedV1Count = results.filter((r) => r.killedByV1).length;
  const survivedMutants = results.filter((r) => !r.killed).map((r) => r.id);
  const healthyBaselineRuns = results.length;
  const falsePositives = results.filter((r) => !r.healthyPassed).length;

  return {
    totalMutants,
    killedMutants,
    survivedMutants,
    killScore: killedMutants / totalMutants,
    v2KillScore: killedV2Count / totalMutants,
    v1KillScore: killedV1Count / totalMutants,
    healthyBaselineRuns,
    falsePositives,
    falsePositiveRate: falsePositives / healthyBaselineRuns,
    results,
  };
}
