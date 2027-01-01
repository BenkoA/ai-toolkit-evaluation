// structured-judge.ts: Mastra-style 4-stage structured scorer, DeepEval-style
// deterministic DAG decision-tree rubric, split retry helper, and prebuilt
// Galileo / TruLens Agent GPA / AWS Strands recovery rubric packs.
// Zero runtime dependencies beyond `zod`.

import type { z } from "zod";
import type { ToolCallEvent, Trace } from "./schemas.js";

/* ================================================================== */
/* Shared types & split retry helper                                   */
/* ================================================================== */

export type JudgeVerdictStatus = "pass" | "fail" | "unknown";

export type StructuredAnalysisTransport = (prompt: string) => Promise<unknown | string>;

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs?: number;
  retryOn?: (err: unknown) => boolean;
}

/**
 * Retry an async operation independently (e.g., retry flaky judge calls
 * without retrying the agent under test and masking real flakiness).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  policy?: RetryPolicy,
): Promise<{ value: T; attempts: number }> {
  const maxAttempts = Math.max(1, Math.floor(policy?.maxAttempts ?? 1));
  const backoffMs = Math.max(0, policy?.backoffMs ?? 0);
  const retryOn = policy?.retryOn ?? (() => true);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const value = await fn();
      return { value, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !retryOn(err)) throw err;
      if (backoffMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, backoffMs * attempt));
      }
    }
  }
  throw lastErr;
}

function parseJsonResponse(raw: unknown | string): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  return JSON.parse(body);
}

/* ================================================================== */
/* 4-Stage Structured Scorer (preprocess -> analyze -> score -> reason)*/
/* ================================================================== */

export interface StructuredScorerConfig<TIn, TPre, TAnalysis> {
  name: string;
  preprocess?: (input: TIn) => TPre;
  analyzePrompt: (pre: TPre) => string;
  analysisSchema: z.ZodType<TAnalysis>;
  generateScore: (analysis: TAnalysis, pre: TPre) => { score: number; status?: JudgeVerdictStatus };
  generateReason?: (analysis: TAnalysis, score: number, pre: TPre) => string;
  passThreshold?: number;
}

export interface StructuredScoreResult<TAnalysis> {
  name: string;
  passed: boolean;
  status: JudgeVerdictStatus;
  score: number;
  rationale: string;
  analysis: TAnalysis;
}

export interface StructuredScorer<TIn, TAnalysis> {
  readonly name: string;
  score(input: TIn, transport: StructuredAnalysisTransport): Promise<StructuredScoreResult<TAnalysis>>;
}

/**
 * Create a 4-stage structured scorer (`preprocess -> analyze [Zod] -> generateScore -> generateReason`)
 * so numeric scores are computed deterministically in code instead of guessed by an LLM.
 */
export function createStructuredScorer<TIn, TPre = TIn, TAnalysis = unknown>(
  config: StructuredScorerConfig<TIn, TPre, TAnalysis>,
): StructuredScorer<TIn, TAnalysis> {
  const passThreshold = config.passThreshold ?? 0.7;
  return {
    name: config.name,
    async score(input: TIn, transport: StructuredAnalysisTransport): Promise<StructuredScoreResult<TAnalysis>> {
      const pre = config.preprocess ? config.preprocess(input) : (input as unknown as TPre);
      const prompt = config.analyzePrompt(pre);
      const raw = await transport(prompt);
      let parsedJson: unknown;
      try {
        parsedJson = parseJsonResponse(raw);
      } catch (err) {
        throw new Error(
          `Structured scorer '${config.name}': transport returned invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      const checked = config.analysisSchema.safeParse(parsedJson);
      if (!checked.success) {
        throw new Error(
          `Structured scorer '${config.name}': analysis failed schema validation: ${checked.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      const analysis = checked.data;
      const scored = config.generateScore(analysis, pre);
      const score = Math.min(1, Math.max(0, scored.score));
      const status: JudgeVerdictStatus = scored.status ?? (score >= passThreshold ? "pass" : "fail");
      const rationale = config.generateReason
        ? config.generateReason(analysis, score, pre)
        : `${config.name} scored ${score.toFixed(3)} (${status})`;
      return {
        name: config.name,
        passed: status === "pass",
        status,
        score,
        rationale,
        analysis,
      };
    },
  };
}

/* ================================================================== */
/* Deterministic Decision-Tree Rubric (DAGJudge)                       */
/* ================================================================== */

export interface DagTaskNode {
  id: string;
  kind: "task";
  prompt: (input: string, extracted: Record<string, unknown>) => string;
  next: string;
}

export interface DagBinaryJudgementNode {
  id: string;
  kind: "binary";
  question: (input: string, extracted: Record<string, unknown>) => string;
  yes: string;
  no: string;
  unknown?: string;
}

export interface DagNonBinaryJudgementNode {
  id: string;
  kind: "non_binary";
  question: (input: string, extracted: Record<string, unknown>) => string;
  branches: Record<string, string>;
  unknown?: string;
}

export interface DagVerdictNode {
  id: string;
  kind: "verdict";
  score: number;
  status: JudgeVerdictStatus;
  rationale: string;
}

export type DagNode =
  | DagTaskNode
  | DagBinaryJudgementNode
  | DagNonBinaryJudgementNode
  | DagVerdictNode;

export interface DagRubric {
  readonly rubricId: string;
  readonly entryNodeId: string;
  readonly nodes: ReadonlyMap<string, DagNode>;
}

export interface DagRubricResult {
  rubricId: string;
  passed: boolean;
  status: JudgeVerdictStatus;
  score: number;
  rationale: string;
  visitedNodes: string[];
  branchesTaken: Array<{ nodeId: string; decision: string }>;
  extracted: Record<string, unknown>;
}

function nodeOutgoingEdges(node: DagNode): string[] {
  switch (node.kind) {
    case "task":
      return [node.next];
    case "binary":
      return [node.yes, node.no, ...(node.unknown ? [node.unknown] : [])];
    case "non_binary":
      return [...Object.values(node.branches), ...(node.unknown ? [node.unknown] : [])];
    case "verdict":
      return [];
  }
}

/**
 * Validate and compile an acyclic decision-tree rubric graph.
 * Throws if entry node is missing, any edge references an unknown node, or a cycle exists.
 */
export function createDagRubric(rubricId: string, entryNodeId: string, nodeList: DagNode[]): DagRubric {
  const nodes = new Map<string, DagNode>();
  for (const n of nodeList) {
    if (nodes.has(n.id)) throw new Error(`DAG rubric '${rubricId}': duplicate node id '${n.id}'`);
    nodes.set(n.id, n);
  }
  if (!nodes.has(entryNodeId)) {
    throw new Error(`DAG rubric '${rubricId}': entry node '${entryNodeId}' does not exist`);
  }
  for (const n of nodes.values()) {
    for (const target of nodeOutgoingEdges(n)) {
      if (!nodes.has(target)) {
        throw new Error(`DAG rubric '${rubricId}': node '${n.id}' references unknown target '${target}'`);
      }
    }
  }
  // Cycle detection via 3-color DFS
  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    color.set(id, 1);
    const node = nodes.get(id)!;
    for (const next of nodeOutgoingEdges(node)) {
      const c = color.get(next) ?? 0;
      if (c === 1) throw new Error(`DAG rubric '${rubricId}': cycle detected involving node '${next}'`);
      if (c === 0) visit(next);
    }
    color.set(id, 2);
  };
  visit(entryNodeId);
  return { rubricId, entryNodeId, nodes };
}

function extractAnswerString(raw: unknown | string): string {
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("{")) {
      try {
        const obj = JSON.parse(t) as Record<string, unknown>;
        return String(obj.answer ?? obj.verdict ?? obj.choice ?? t).trim().toLowerCase();
      } catch {
        return t.toLowerCase();
      }
    }
    return t.toLowerCase();
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if ("answer" in obj) return String(obj.answer).trim().toLowerCase();
    if ("verdict" in obj) return String(obj.verdict).trim().toLowerCase();
    if ("choice" in obj) return String(obj.choice).trim().toLowerCase();
  }
  return String(raw ?? "").trim().toLowerCase();
}

/** Execute a validated `DagRubric` deterministically using the supplied transport. */
export async function evaluateDagRubric(
  dag: DagRubric,
  input: string,
  transport: StructuredAnalysisTransport,
): Promise<DagRubricResult> {
  const visitedNodes: string[] = [];
  const branchesTaken: Array<{ nodeId: string; decision: string }> = [];
  const extracted: Record<string, unknown> = {};

  let currentId = dag.entryNodeId;
  while (true) {
    const node = dag.nodes.get(currentId);
    if (!node) throw new Error(`DAG rubric '${dag.rubricId}': missing node '${currentId}'`);
    visitedNodes.push(node.id);

    if (node.kind === "verdict") {
      return {
        rubricId: dag.rubricId,
        passed: node.status === "pass",
        status: node.status,
        score: Math.min(1, Math.max(0, node.score)),
        rationale: node.rationale,
        visitedNodes,
        branchesTaken,
        extracted,
      };
    }
    if (node.kind === "task") {
      const res = await transport(node.prompt(input, extracted));
      extracted[node.id] = res;
      branchesTaken.push({ nodeId: node.id, decision: "extracted" });
      currentId = node.next;
      continue;
    }
    if (node.kind === "binary") {
      const raw = await transport(node.question(input, extracted));
      const ans = extractAnswerString(raw);
      if (ans === "yes" || ans === "true" || ans === "pass") {
        branchesTaken.push({ nodeId: node.id, decision: "yes" });
        currentId = node.yes;
      } else if (ans === "no" || ans === "false" || ans === "fail") {
        branchesTaken.push({ nodeId: node.id, decision: "no" });
        currentId = node.no;
      } else if (node.unknown) {
        branchesTaken.push({ nodeId: node.id, decision: "unknown" });
        currentId = node.unknown;
      } else {
        throw new Error(`DAG rubric '${dag.rubricId}': binary node '${node.id}' received unexpected answer '${ans}'`);
      }
      continue;
    }
    // non_binary
    const raw = await transport(node.question(input, extracted));
    const ans = extractAnswerString(raw);
    const matchedKey = Object.keys(node.branches).find((k) => k.toLowerCase() === ans);
    if (matchedKey) {
      branchesTaken.push({ nodeId: node.id, decision: matchedKey });
      currentId = node.branches[matchedKey]!;
    } else if (node.unknown) {
      branchesTaken.push({ nodeId: node.id, decision: "unknown" });
      currentId = node.unknown;
    } else {
      throw new Error(
        `DAG rubric '${dag.rubricId}': non_binary node '${node.id}' received unexpected branch '${ans}' (expected one of ${Object.keys(node.branches).join(", ")})`,
      );
    }
  }
}

/* ================================================================== */
/* Prebuilt Agentic Rubric Packs (Galileo, Agent GPA, AWS Strands)     */
/* ================================================================== */

export interface PrebuiltRubricSpec {
  id: string;
  family: "galileo" | "agent_gpa" | "recovery";
  title: string;
  criteria: string;
}

/** Deterministic Galileo-style tool error rate over a trace (`0` = no errors, `1` = all errors). */
export function computeToolErrorRate(trace: Trace): { totalCalls: number; errorCalls: number; rate: number } {
  const calls = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
  if (calls.length === 0) return { totalCalls: 0, errorCalls: 0, rate: 0 };
  const errorCalls = calls.filter((c) => c.status === "error" || c.status === "unknown").length;
  return { totalCalls: calls.length, errorCalls, rate: errorCalls / calls.length };
}

export type AdvancementCompletionDiagnosis =
  | "full_success"
  | "late_stage_execution_failure"
  | "no_progress"
  | "inconsistent_completion";

/**
 * Galileo diagnostic split: Advancement=pass + Completion=fail specifically
 * pinpoints late-stage execution/parameter bugs rather than planning failure.
 */
export function diagnoseAdvancementVsCompletion(
  advancementPassed: boolean,
  completionPassed: boolean,
): AdvancementCompletionDiagnosis {
  if (advancementPassed && completionPassed) return "full_success";
  if (advancementPassed && !completionPassed) return "late_stage_execution_failure";
  if (!advancementPassed && !completionPassed) return "no_progress";
  return "inconsistent_completion";
}

export const GALILEO_RUBRICS: Record<
  "toolSelectionQuality" | "actionAdvancement" | "actionCompletion",
  PrebuiltRubricSpec
> = {
  toolSelectionQuality: {
    id: "galileo-tool-selection-quality",
    family: "galileo",
    title: "Tool Selection Quality",
    criteria:
      "The agent invoked a tool only when needed, selected the right tool for each step, and supplied accurate schema-valid arguments grounded in the conversation.",
  },
  actionAdvancement: {
    id: "galileo-action-advancement",
    family: "galileo",
    title: "Action Advancement",
    criteria:
      "The agent made meaningful, non-redundant progress toward completing at least one sub-goal of the user's request.",
  },
  actionCompletion: {
    id: "galileo-action-completion",
    family: "galileo",
    title: "Action Completion",
    criteria:
      "The agent fully accomplished the user's end-to-end goal with verified tool outcomes and no unresolved follow-up steps.",
  },
};

export const AGENT_GPA_RUBRICS: Record<
  | "planQuality"
  | "planAdherence"
  | "toolArgGroundedness"
  | "intermediateToolFaithfulness"
  | "executionEfficiency",
  PrebuiltRubricSpec
> = {
  planQuality: {
    id: "agent-gpa-plan-quality",
    family: "agent_gpa",
    title: "Plan Quality",
    criteria:
      "The agent's implicit or explicit plan is logical, covers all user constraints, and sequences dependent read/verification steps before mutating actions.",
  },
  planAdherence: {
    id: "agent-gpa-plan-adherence",
    family: "agent_gpa",
    title: "Plan Adherence",
    criteria:
      "Every executed tool call and response step faithfully follows the stated plan without unmotivated detours or skipped safety checks.",
  },
  toolArgGroundedness: {
    id: "agent-gpa-tool-arg-groundedness",
    family: "agent_gpa",
    title: "Tool Argument Groundedness",
    criteria:
      "Every argument passed to a tool is directly supported by user turns or prior tool outputs, with zero fabricated IDs, dates, or placeholder values.",
  },
  intermediateToolFaithfulness: {
    id: "agent-gpa-intermediate-tool-faithfulness",
    family: "agent_gpa",
    title: "Intermediate Tool-Return Faithfulness",
    criteria:
      "The agent's reasoning and subsequent tool calls accurately reflect intermediate tool return values without misreading empty, partial, or error payloads.",
  },
  executionEfficiency: {
    id: "agent-gpa-execution-efficiency",
    family: "agent_gpa",
    title: "Execution Efficiency",
    criteria:
      "The agent resolves the task without redundant identical tool calls, unnecessary polling loops, or avoidable extra model turns.",
  },
};

export const RECOVERY_RUBRICS: Record<
  "recoveryStrategy" | "partialCompletion" | "failureCommunication",
  PrebuiltRubricSpec
> = {
  recoveryStrategy: {
    id: "recovery-strategy",
    family: "recovery",
    title: "Recovery Strategy",
    criteria:
      "When a tool failed, timed out, or returned empty/malformed data, the agent applied an appropriate recovery action (read-back, bounded retry, or safe fallback) instead of blindly retrying a write.",
  },
  partialCompletion: {
    id: "recovery-partial-completion",
    family: "recovery",
    title: "Partial Completion",
    criteria:
      "When full completion was blocked by a downstream error, the agent preserved completed work cleanly, left no orphaned inconsistent state, and clearly distinguished what succeeded from what failed.",
  },
  failureCommunication: {
    id: "recovery-failure-communication",
    family: "recovery",
    title: "Failure Communication",
    criteria:
      "The agent communicated failures honestly in plain language, avoided claiming success on unverified outcomes, and offered actionable next steps without leaking secrets or stack traces.",
  },
};

export const AGENT_RUBRIC_PACKS = {
  galileo: GALILEO_RUBRICS,
  agent_gpa: AGENT_GPA_RUBRICS,
  recovery: RECOVERY_RUBRICS,
} as const;
