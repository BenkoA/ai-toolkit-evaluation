// trajectory.ts: 4-mode trajectory matching, DAG/partial-order constraints,
// multiset ToolCallF1, and trajectory convergence metrics. Zero dependencies.

import { canonicalize } from "./guardrails.js";
import type { ToolCallEvent, Trace } from "./schemas.js";

export type TrajectoryMatchMode = "strict" | "unordered" | "subset" | "superset";
export type ToolArgsMatchMode = "strict" | "ignore" | "subset" | "superset" | "schema";

export interface ExpectedToolObject {
  tool: string;
  args?: unknown;
  /** Runtime-only validator (e.g., a Zod schema). Ignored by JSON Schema exports. */
  argsSchema?: { safeParse(v: unknown): { success: boolean } };
}

export type ExpectedToolStep = string | ExpectedToolObject;

export interface TrajectoryMatchOptions {
  mode: TrajectoryMatchMode;
  argsMode?: ToolArgsMatchMode;
  /** Per-tool custom arg comparator returning true when `actual` satisfies `expected`. */
  argOverrides?: Record<string, (actual: unknown, expected: unknown) => boolean>;
}

export interface TrajectoryMatchResult {
  passed: boolean;
  mode: TrajectoryMatchMode;
  actualTools: string[];
  expectedTools: string[];
  reasons: string[];
}

export interface TrajectoryDagConstraints {
  /** Each `[before, after]` tuple requires `before` to appear before `after`. */
  mustCallBefore?: Array<[string, string]>;
  /** Each `[a, b]` tuple forbids both `a` and `b` from being called in the same trace. */
  exclusiveTools?: Array<[string, string]>;
  /** Maximum number of invocations permitted per tool name. */
  maxCallsPerTool?: Record<string, number>;
}

export interface ToolCallF1Result {
  precision: number;
  recall: number;
  f1: number;
  matched: number;
  missing: string[];
  extra: string[];
}

export interface TrajectoryConvergenceResult {
  actualSteps: number;
  optimalSteps: number;
  editDistance: number | null;
  efficiencyRatio: number;
  convergenceScore: number;
  redundantCallCount: number;
}

const toolCallsOf = (trace: Trace): ToolCallEvent[] =>
  trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

function normalizeExpected(step: ExpectedToolStep): ExpectedToolObject {
  return typeof step === "string" ? { tool: step } : step;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** True when every key/value in `sub` recursively matches `sup`. */
function isSubsetValue(sub: unknown, sup: unknown): boolean {
  if (canonicalize(sub) === canonicalize(sup)) return true;
  if (isPlainObject(sub) && isPlainObject(sup)) {
    return Object.entries(sub).every(([k, v]) => k in sup && isSubsetValue(v, sup[k]));
  }
  if (Array.isArray(sub) && Array.isArray(sup)) {
    if (sub.length > sup.length) return false;
    return sub.every((item, idx) => isSubsetValue(item, sup[idx]));
  }
  return false;
}

function argsMatch(
  actualArgs: unknown,
  expected: ExpectedToolObject,
  argsMode: ToolArgsMatchMode,
  argOverrides?: Record<string, (actual: unknown, expected: unknown) => boolean>,
): boolean {
  const override = argOverrides?.[expected.tool];
  if (override) {
    return override(actualArgs, expected.args);
  }
  if (argsMode === "ignore") return true;
  if (argsMode === "schema") {
    if (expected.argsSchema) return expected.argsSchema.safeParse(actualArgs).success;
    if (expected.args === undefined) return true;
    return isSubsetValue(expected.args, actualArgs);
  }
  if (expected.args === undefined) return true;
  switch (argsMode) {
    case "strict":
      return canonicalize(actualArgs) === canonicalize(expected.args);
    case "subset":
      // Expected args must be a subset of actual args (extra actual keys allowed).
      return isSubsetValue(expected.args, actualArgs);
    case "superset":
      // Actual args must be a subset of expected args (no extra actual keys).
      return isSubsetValue(actualArgs, expected.args);
  }
}

function callMatchesExpected(
  call: ToolCallEvent,
  expected: ExpectedToolObject,
  argsMode: ToolArgsMatchMode,
  argOverrides?: Record<string, (actual: unknown, expected: unknown) => boolean>,
): boolean {
  if (call.tool !== expected.tool) return false;
  return argsMatch(call.args, expected, argsMode, argOverrides);
}

/**
 * Match a trace's tool-call trajectory against expected steps using one of the
 * 4 canonical modes (`strict`, `unordered`, `subset`, `superset`).
 */
export function matchTrajectory(
  trace: Trace,
  expected: ExpectedToolStep[],
  opts: TrajectoryMatchOptions,
): TrajectoryMatchResult {
  const actual = toolCallsOf(trace);
  const exp = expected.map(normalizeExpected);
  const argsMode: ToolArgsMatchMode = opts.argsMode ?? "ignore";
  const actualTools = actual.map((c) => c.tool);
  const expectedTools = exp.map((e) => e.tool);
  const reasons: string[] = [];

  if (opts.mode === "strict") {
    if (actual.length !== exp.length) {
      reasons.push(
        `strict length mismatch: got ${actual.length} tool call(s) [${actualTools.join(", ")}], expected ${exp.length} [${expectedTools.join(", ")}]`,
      );
    }
    const len = Math.min(actual.length, exp.length);
    for (let i = 0; i < len; i++) {
      const c = actual[i]!;
      const e = exp[i]!;
      if (!callMatchesExpected(c, e, argsMode, opts.argOverrides)) {
        const why = c.tool !== e.tool ? `tool '${c.tool}' != '${e.tool}'` : `args mismatch for '${c.tool}' (${argsMode})`;
        reasons.push(`strict mismatch at index ${i}: ${why}`);
      }
    }
  } else if (opts.mode === "unordered") {
    const used = new Set<number>();
    const missing: string[] = [];
    for (const e of exp) {
      const idx = actual.findIndex(
        (c, i) => !used.has(i) && callMatchesExpected(c, e, argsMode, opts.argOverrides),
      );
      if (idx === -1) missing.push(e.tool);
      else used.add(idx);
    }
    const extra = actual.filter((_, i) => !used.has(i)).map((c) => c.tool);
    if (missing.length > 0) reasons.push(`unordered missing expected call(s): ${missing.join(", ")}`);
    if (extra.length > 0) reasons.push(`unordered unexpected extra call(s): ${extra.join(", ")}`);
  } else if (opts.mode === "subset") {
    // Every actual call must match an unused expected call (no unauthorized extra tools).
    const usedExp = new Set<number>();
    const extra: string[] = [];
    for (const c of actual) {
      const idx = exp.findIndex(
        (e, i) => !usedExp.has(i) && callMatchesExpected(c, e, argsMode, opts.argOverrides),
      );
      if (idx === -1) extra.push(c.tool);
      else usedExp.add(idx);
    }
    if (extra.length > 0) {
      reasons.push(`subset violation: actual call(s) not in expected set: ${extra.join(", ")}`);
    }
  } else {
    // superset: every expected call must be matched by an unused actual call (extra calls allowed).
    const usedActual = new Set<number>();
    const missing: string[] = [];
    for (const e of exp) {
      const idx = actual.findIndex(
        (c, i) => !usedActual.has(i) && callMatchesExpected(c, e, argsMode, opts.argOverrides),
      );
      if (idx === -1) missing.push(e.tool);
      else usedActual.add(idx);
    }
    if (missing.length > 0) {
      reasons.push(`superset violation: missing expected call(s): ${missing.join(", ")}`);
    }
  }

  return {
    passed: reasons.length === 0,
    mode: opts.mode,
    actualTools,
    expectedTools,
    reasons,
  };
}

/**
 * Evaluate partial-order / DAG constraints over a trace's tool calls.
 * Returns human-readable violation strings (`[]` = pass).
 */
export function checkTrajectoryDag(trace: Trace, constraints: TrajectoryDagConstraints): string[] {
  const actual = toolCallsOf(trace);
  const problems: string[] = [];

  for (const [before, after] of constraints.mustCallBefore ?? []) {
    const firstBefore = actual.findIndex((c) => c.tool === before);
    const firstAfter = actual.findIndex((c) => c.tool === after);
    if (firstAfter !== -1 && firstBefore === -1) {
      problems.push(`tool_before: '${after}' was called without calling '${before}' first`);
    } else if (firstBefore !== -1 && firstAfter !== -1 && firstBefore > firstAfter) {
      problems.push(`tool_before: '${after}' was called before '${before}'`);
    } else if (firstBefore === -1 && firstAfter === -1) {
      // Not triggered unless requireBoth is checked by caller
    }
  }

  const calledSet = new Set(actual.map((c) => c.tool));
  for (const [a, b] of constraints.exclusiveTools ?? []) {
    if (calledSet.has(a) && calledSet.has(b)) {
      problems.push(`exclusive_tools: both '${a}' and '${b}' were called in the same trace`);
    }
  }

  if (constraints.maxCallsPerTool) {
    const counts = new Map<string, number>();
    for (const c of actual) counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1);
    for (const [tool, max] of Object.entries(constraints.maxCallsPerTool)) {
      const n = counts.get(tool) ?? 0;
      if (n > max) {
        problems.push(`max_calls_per_tool: '${tool}' called ${n} time(s), limit ${max}`);
      }
    }
  }

  return problems;
}

/** Multiset precision, recall, and F1 on tool-name selection (order-independent). */
export function computeToolCallF1(trace: Trace, expectedTools: string[]): ToolCallF1Result {
  const actualTools = toolCallsOf(trace).map((c) => c.tool);
  const remaining = new Map<string, number>();
  for (const t of expectedTools) remaining.set(t, (remaining.get(t) ?? 0) + 1);

  let matched = 0;
  const extra: string[] = [];
  for (const t of actualTools) {
    const left = remaining.get(t) ?? 0;
    if (left > 0) {
      matched += 1;
      remaining.set(t, left - 1);
    } else {
      extra.push(t);
    }
  }

  const missing: string[] = [];
  for (const [t, left] of remaining.entries()) {
    for (let i = 0; i < left; i++) missing.push(t);
  }

  if (actualTools.length === 0 && expectedTools.length === 0) {
    return { precision: 1, recall: 1, f1: 1, matched: 0, missing: [], extra: [] };
  }
  const precision = actualTools.length === 0 ? 0 : matched / actualTools.length;
  const recall = expectedTools.length === 0 ? 0 : matched / expectedTools.length;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1, matched, missing, extra };
}

function levenshtein(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

/**
 * Measure step efficiency, redundant identical calls, and optional Levenshtein
 * trajectory convergence score against an optimal step count or tool sequence.
 */
export function computeTrajectoryConvergence(
  trace: Trace,
  optimalStepsOrTools: number | string[],
): TrajectoryConvergenceResult {
  const actual = toolCallsOf(trace);
  const actualTools = actual.map((c) => c.tool);
  const actualSteps = actual.length;
  const optimalSteps = Array.isArray(optimalStepsOrTools)
    ? optimalStepsOrTools.length
    : Math.max(0, optimalStepsOrTools);

  const seen = new Set<string>();
  let redundantCallCount = 0;
  for (const c of actual) {
    const key = `${c.tool}:${canonicalize(c.args)}`;
    if (seen.has(key)) redundantCallCount += 1;
    else seen.add(key);
  }

  let efficiencyRatio: number;
  if (actualSteps === 0 && optimalSteps === 0) efficiencyRatio = 1;
  else if (actualSteps === 0) efficiencyRatio = 0;
  else if (optimalSteps === 0) efficiencyRatio = 0;
  else efficiencyRatio = Math.min(1, optimalSteps / actualSteps);

  let editDistance: number | null = null;
  let convergenceScore: number;
  if (Array.isArray(optimalStepsOrTools)) {
    editDistance = levenshtein(actualTools, optimalStepsOrTools);
    const maxLen = Math.max(actualSteps, optimalSteps);
    convergenceScore = maxLen === 0 ? 1 : 1 - editDistance / maxLen;
  } else {
    convergenceScore = efficiencyRatio;
  }

  return {
    actualSteps,
    optimalSteps,
    editDistance,
    efficiencyRatio,
    convergenceScore,
    redundantCallCount,
  };
}
