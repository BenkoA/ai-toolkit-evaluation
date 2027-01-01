// optimizer.ts: Local reflective prompt optimizer (Opik HRPO/GEPA inspired)
// with strict Pareto acceptance across pass rate, cost, latency, and blocker safety.
// Zero remote API dependencies — works offline for dry-run briefs or with any pluggable patcher.

import type { EvalSuiteReport } from "./report.js";

export interface OptimizationEvalMetrics {
  passRate: number;
  costUsd: number;
  p95LatencyMs: number;
  blockerFailures: number;
  failureSummary?: string;
}

export interface OptimizationIterationRecord {
  iteration: number;
  candidatePrompt: string;
  metrics: OptimizationEvalMetrics;
  accepted: boolean;
  reason: string;
}

export interface OptimizePromptOptions {
  initialPrompt: string;
  evaluate: (prompt: string, iteration: number) => Promise<OptimizationEvalMetrics>;
  proposePatch: (
    currentPrompt: string,
    metrics: OptimizationEvalMetrics,
    history: OptimizationIterationRecord[],
  ) => Promise<string | null>;
  maxIterations?: number;
  maxCostIncreaseRatio?: number;
  maxLatencyIncreaseRatio?: number;
  forbidBlockerRegression?: boolean;
}

export interface OptimizePromptResult {
  bestPrompt: string;
  initialMetrics: OptimizationEvalMetrics;
  bestMetrics: OptimizationEvalMetrics;
  acceptedIterations: number;
  history: OptimizationIterationRecord[];
  unifiedDiff: string;
  improved: boolean;
}

/** Generate a compact line-by-line unified diff between two prompt strings. */
export function formatPromptDiff(before: string, after: string): string {
  if (before === after) return "";
  const aLines = before.split(/\r?\n/);
  const bLines = after.split(/\r?\n/);
  const out: string[] = ["--- prompt.before", "+++ prompt.after"];
  const maxLen = Math.max(aLines.length, bLines.length);
  for (let i = 0; i < maxLen; i++) {
    const a = aLines[i];
    const b = bLines[i];
    if (a === b) {
      out.push(` ${a ?? ""}`);
    } else {
      if (a !== undefined) out.push(`-${a}`);
      if (b !== undefined) out.push(`+${b}`);
    }
  }
  return out.join("\n");
}

function isParetoAccepted(
  best: OptimizationEvalMetrics,
  cand: OptimizationEvalMetrics,
  opts: {
    maxCostIncreaseRatio: number;
    maxLatencyIncreaseRatio: number;
    forbidBlockerRegression: boolean;
  },
): { accepted: boolean; reason: string } {
  if (opts.forbidBlockerRegression && cand.blockerFailures > best.blockerFailures) {
    return {
      accepted: false,
      reason: `rejected: blocker failures increased (${best.blockerFailures} -> ${cand.blockerFailures})`,
    };
  }
  const costCap = best.costUsd > 0 ? best.costUsd * (1 + opts.maxCostIncreaseRatio) : Infinity;
  if (cand.costUsd > costCap) {
    return {
      accepted: false,
      reason: `rejected: cost ${cand.costUsd.toFixed(4)} exceeded cap ${costCap.toFixed(4)}`,
    };
  }
  const latCap =
    best.p95LatencyMs > 0 ? best.p95LatencyMs * (1 + opts.maxLatencyIncreaseRatio) : Infinity;
  if (cand.p95LatencyMs > latCap) {
    return {
      accepted: false,
      reason: `rejected: p95 latency ${cand.p95LatencyMs.toFixed(1)}ms exceeded cap ${latCap.toFixed(1)}ms`,
    };
  }
  if (cand.passRate > best.passRate) {
    return {
      accepted: true,
      reason: `accepted: passRate improved ${(best.passRate * 100).toFixed(1)}% -> ${(cand.passRate * 100).toFixed(1)}%`,
    };
  }
  if (cand.passRate === best.passRate && cand.costUsd < best.costUsd) {
    return {
      accepted: true,
      reason: `accepted: same passRate with lower cost (${best.costUsd.toFixed(4)} -> ${cand.costUsd.toFixed(4)})`,
    };
  }
  return {
    accepted: false,
    reason: `rejected: no Pareto improvement (passRate ${(cand.passRate * 100).toFixed(1)}% vs ${(best.passRate * 100).toFixed(1)}%)`,
  };
}

/**
 * Iterative local reflective prompt optimizer with strict Pareto acceptance.
 */
export async function optimizePromptLocally(
  opts: OptimizePromptOptions,
): Promise<OptimizePromptResult> {
  const maxIterations = Math.max(1, opts.maxIterations ?? 3);
  const acceptOpts = {
    maxCostIncreaseRatio: opts.maxCostIncreaseRatio ?? 0.25,
    maxLatencyIncreaseRatio: opts.maxLatencyIncreaseRatio ?? 0.25,
    forbidBlockerRegression: opts.forbidBlockerRegression ?? true,
  };

  const initialMetrics = await opts.evaluate(opts.initialPrompt, 0);
  let bestPrompt = opts.initialPrompt;
  let bestMetrics = initialMetrics;
  let acceptedIterations = 0;
  const history: OptimizationIterationRecord[] = [];

  for (let i = 1; i <= maxIterations; i++) {
    const candidate = await opts.proposePatch(bestPrompt, bestMetrics, history);
    if (candidate === null || candidate === bestPrompt) {
      history.push({
        iteration: i,
        candidatePrompt: bestPrompt,
        metrics: bestMetrics,
        accepted: false,
        reason: "stopped: patcher proposed no further changes",
      });
      break;
    }
    const metrics = await opts.evaluate(candidate, i);
    const check = isParetoAccepted(bestMetrics, metrics, acceptOpts);
    history.push({
      iteration: i,
      candidatePrompt: candidate,
      metrics,
      accepted: check.accepted,
      reason: check.reason,
    });
    if (check.accepted) {
      bestPrompt = candidate;
      bestMetrics = metrics;
      acceptedIterations += 1;
    }
  }

  return {
    bestPrompt,
    initialMetrics,
    bestMetrics,
    acceptedIterations,
    history,
    unifiedDiff: formatPromptDiff(opts.initialPrompt, bestPrompt),
    improved: bestPrompt !== opts.initialPrompt,
  };
}

export interface OptimizationBrief {
  suiteName: string;
  currentPassRate: number;
  failingCases: number;
  blockerFailures: string[];
  topFailureLayers: Array<{ layer: string; count: number; remediation: string }>;
  suggestedEdits: string[];
}

/**
 * Offline, zero-API-key reflective optimization brief built deterministically
 * from an `EvalSuiteReport` (used by `agent-eval optimize`).
 */
export function buildOptimizationBrief(report: EvalSuiteReport): OptimizationBrief {
  const failingCases = report.cases.filter((c) => c.passes < c.total);
  const topFailureLayers = report.failureAttributionSummary.byLayer
    .slice(0, 5)
    .map((b) => ({ layer: b.layer, count: b.failedRuns, remediation: b.remediation }));

  const suggestedEdits: string[] = [];
  if (report.gate.blockerFailures.length > 0) {
    suggestedEdits.push(
      `Priority 1: Address ${report.gate.blockerFailures.length} blocker failure(s): ${report.gate.blockerFailures.join(", ")}.`,
    );
  }
  for (const b of topFailureLayers) {
    suggestedEdits.push(`[${b.layer} x${b.count}] ${b.remediation}`);
  }
  if (suggestedEdits.length === 0) {
    suggestedEdits.push("All cases passing — focus on tightening latency/cost or expanding heldout coverage.");
  }

  return {
    suiteName: report.suiteName,
    currentPassRate: report.gate.suiteRate,
    failingCases: failingCases.length,
    blockerFailures: [...report.gate.blockerFailures],
    topFailureLayers,
    suggestedEdits,
  };
}
