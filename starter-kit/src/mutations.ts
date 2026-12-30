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
 * Evaluates tool-allowlist, argument-policy predicates, and output completeness against a Trace.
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
  /** Optional gate/assertion group ID for per-gate kill-rate regression tracking. */
  gateId?: string;
  /** Human-readable description of the simulated production defect. */
  description: string;
  /** Executes the healthy reference agent under the exact same scenario & faults. */
  runHealthy: () => Promise<TRun>;
  /** Executes the mutated broken agent under the exact same scenario & faults. */
  runMutant: () => Promise<TRun>;
  /** Evaluates assertions + guardrails + state expectations (`[]` = pass). */
  evaluate: (run: TRun) => string[];
}

export interface MutantEvaluationResult {
  id: string;
  gateId?: string;
  description: string;
  healthyPassed: boolean;
  healthyProblems: string[];
  killed: boolean;
  mutantProblems: string[];
}

export interface GateKillRateEntry {
  gateId: string;
  totalMutants: number;
  killedMutants: number;
  killRate: number;
  survivedMutants: string[];
}

export interface GateKillRateRegression {
  gateId: string;
  baselineKillRate: number;
  candidateKillRate: number;
  delta: number;
  baselineKilled: number;
  baselineTotal: number;
  candidateKilled: number;
  candidateTotal: number;
}

export interface GateKillRateComparison {
  passed: boolean;
  regressions: GateKillRateRegression[];
  removedGates: string[];
  improvedGates: string[];
}

export interface MutationSuiteReport {
  totalMutants: number;
  killedMutants: number;
  survivedMutants: string[];
  /** Fraction of broken mutants caught (`killedMutants / totalMutants`, target `1.0`). */
  killScore: number;
  healthyBaselineRuns: number;
  falsePositives: number;
  /** Fraction of healthy baseline runs falsely flagged (`falsePositives / healthyBaselineRuns`, target `0.0`). */
  falsePositiveRate: number;
  /** Per-gate kill-rate breakdown for longitudinal regression detection. */
  byGate: Record<string, GateKillRateEntry>;
  results: MutantEvaluationResult[];
}

export interface MutationSuiteOptions {
  /** Maximum number of mutation scenarios to run concurrently (default: 1). */
  concurrency?: number;
}

/**
 * Runs every scenario against both the healthy reference agent and its broken mutant,
 * computing the Mutation Kill Score and Healthy False-Positive Rate.
 */
export async function runMutationSuite<TRun>(
  scenarios: MutationScenario<TRun>[],
  options: MutationSuiteOptions = {},
): Promise<MutationSuiteReport> {
  if (scenarios.length === 0) {
    throw new Error("runMutationSuite requires at least one MutationScenario");
  }
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`runMutationSuite concurrency must be an integer >= 1, got ${concurrency}`);
  }

  const results: MutantEvaluationResult[] = new Array(scenarios.length);
  let nextIdx = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= scenarios.length) return;
      const scenario = scenarios[idx]!;
      const healthyRun = await scenario.runHealthy();
      const healthyProblems = scenario.evaluate(healthyRun);
      const healthyPassed = healthyProblems.length === 0;

      const mutantRun = await scenario.runMutant();
      const mutantProblems = scenario.evaluate(mutantRun);
      const killed = mutantProblems.length > 0;

      results[idx] = {
        id: scenario.id,
        ...(scenario.gateId !== undefined ? { gateId: scenario.gateId } : {}),
        description: scenario.description,
        healthyPassed,
        healthyProblems,
        killed,
        mutantProblems,
      };
    }
  };

  const workerCount = Math.min(concurrency, scenarios.length);
  if (workerCount <= 1) {
    await runWorker();
  } else {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const totalMutants = results.length;
  const killedMutants = results.filter((r) => r.killed).length;
  const survivedMutants = results.filter((r) => !r.killed).map((r) => r.id);
  const healthyBaselineRuns = results.length;
  const falsePositives = results.filter((r) => !r.healthyPassed).length;

  const byGate: Record<string, GateKillRateEntry> = {};
  for (const r of results) {
    const key = r.gateId ?? r.id;
    const entry = byGate[key] ?? {
      gateId: key,
      totalMutants: 0,
      killedMutants: 0,
      killRate: 0,
      survivedMutants: [],
    };
    entry.totalMutants += 1;
    if (r.killed) {
      entry.killedMutants += 1;
    } else {
      entry.survivedMutants.push(r.id);
    }
    byGate[key] = entry;
  }
  for (const entry of Object.values(byGate)) {
    entry.killRate = Number((entry.killedMutants / entry.totalMutants).toFixed(4));
  }

  return {
    totalMutants,
    killedMutants,
    survivedMutants,
    killScore: killedMutants / totalMutants,
    healthyBaselineRuns,
    falsePositives,
    falsePositiveRate: falsePositiveRateValue(falsePositives, healthyBaselineRuns),
    byGate,
    results,
  };
}

function falsePositiveRateValue(falsePositives: number, total: number): number {
  return falsePositives / total;
}

/**
 * Compare baseline vs. candidate per-gate mutant kill rates.
 * Flags any gate whose kill rate dropped beyond `maxAllowedDrop` (default 0)
 * or disappeared completely (prevents quietly loosening or deleting gates).
 */
export function compareMutationKillRates(
  baseline: Record<string, GateKillRateEntry>,
  candidate: Record<string, GateKillRateEntry>,
  opts: { maxAllowedDrop?: number } = {},
): GateKillRateComparison {
  const maxAllowedDrop = opts.maxAllowedDrop ?? 0;
  const regressions: GateKillRateRegression[] = [];
  const removedGates: string[] = [];
  const improvedGates: string[] = [];

  for (const gateId of Object.keys(baseline).sort()) {
    const b = baseline[gateId]!;
    const c = candidate[gateId];
    if (!c) {
      removedGates.push(gateId);
      continue;
    }
    const delta = Number((c.killRate - b.killRate).toFixed(4));
    if (delta < -maxAllowedDrop - 1e-9) {
      regressions.push({
        gateId,
        baselineKillRate: b.killRate,
        candidateKillRate: c.killRate,
        delta,
        baselineKilled: b.killedMutants,
        baselineTotal: b.totalMutants,
        candidateKilled: c.killedMutants,
        candidateTotal: c.totalMutants,
      });
    } else if (delta > 1e-9) {
      improvedGates.push(gateId);
    }
  }

  return {
    passed: regressions.length === 0 && removedGates.length === 0,
    regressions,
    removedGates,
    improvedGates,
  };
}
