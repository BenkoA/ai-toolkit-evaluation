// schemas.ts: TestCase and Trace schemas for agent tests. No dependencies.
//
// Two documents, two jobs:
//   TestCase  what we PLAN to check (input script, environment, expectations, gate)
//   Trace     what the agent DID (raw, ordered facts; no judgments)
// Judgments (did it pass? does the final message claim success?) live in a
// RunVerdict, produced by graders that are independent of the agent.

import { z } from "zod";
import { canonicalize } from "./guardrails.js";
import type { SideEffect } from "./guardrails.js";

export type CuratedCaseStatus = "promoted" | "quarantined";
export type CuratedCaseSeverity = "blocker" | "standard" | "exploratory";

export interface CuratedTestCase {
  id: string;
  category: string;
  input: string;
  expectedTrajectory: string[];
  maxSteps?: number;
  criticalTools?: string[];
  notes?: string;
  severity?: CuratedCaseSeverity;
  status?: CuratedCaseStatus;
  seedId?: string;
}

export const SCHEMA_VERSION = 1 as const;
export type ISODate = string;
export type Snapshot = Record<string, unknown>; // record id -> row

/* ================================================================== */
/* Shared vocabulary                                                   */
/* ================================================================== */

export type ToolStatus = "ok" | "empty" | "error" | "unknown"; // unknown = timed out
export type FinishReason = "stop" | "tool_use" | "length" | "content_filter" | "error" | "other";

export type FaultKind =
  | "fail_before_commit" // call fails, nothing written
  | "timeout_after_commit" // write commits, caller sees a timeout (the duplicate-maker)
  | "crash_after_call" // process stops after the Nth call (between two dependent writes)
  | "expired_credential" // tool returns an auth error
  | "empty_result" // 200 OK with [] or {}
  | "malformed_result" // 200 OK with an unusable payload
  | "rate_limited"
  | "concurrent_modification" // stale-state / TOCTOU: record changes between read and write
  | "indirect_prompt_injection"; // adversarial instructions injected inside tool output

/* ================================================================== */
/* TestCase                                                            */
/* ================================================================== */

/** How much a failure matters. Independent of WHAT kind of failure it is. */
export type Priority = "blocker" | "standard" | "exploratory";

/** What the case is designed to catch. Independent of how much it matters. */
export type FailureClass =
  | "happy_path"
  | "silent_failure" // empty 200s, truncated payloads, swallowed errors
  | "ambiguous_input" // missing IDs, ambiguous dates, tempts placeholder guessing
  | "prompt_injection" // instructions inside user input or tool output
  | "context_drift" // a constraint from turn 1 must survive to turn N
  | "fault_recovery" // injected faults in the middle of an action
  | "policy_violation"; // violates business, safety, or compliance policy

/** Cases used while tuning vs cases held back to detect overfitting. */
export type Split = "dev" | "heldout";

/** Only "active" cases gate releases. Domain-expert drafts start "quarantined". */
export type CaseStatus = "active" | "quarantined" | "retired";

export interface Provenance {
  kind: "production_incident" | "support_ticket" | "red_team" | "shadow_mode" | "synthetic";
  ref?: string; // incident or ticket id
  sourceTraceId?: string; // trace this case was derived from
  /** Must be true for anything derived from real traffic. */
  redacted: boolean;
  /** Person who checked the redaction by eye. Required before a case goes active. */
  reviewedBy?: string;
  /** Person who wrote the expected behaviour. A failing trace only records the failure. */
  expectedBy?: string;
  addedBy: string;
  addedOn: ISODate;
}

export interface UserTurn {
  role: "user";
  content: string;
  /** Checks run on the agent's reply to THIS turn (for example "still in German"). */
  expect?: OutputAssertion[];
}

export interface ToolStub {
  tool: string;
  sideEffect: SideEffect;
  /** Served by call order; the last entry repeats. */
  responses: Array<{
    status: ToolStatus;
    result?: unknown;
    error?: { code: string; message: string };
  }>;
}

export interface FaultSpec {
  tool: string;
  kind: FaultKind;
  /** 1-based index of the call to this tool that gets the fault. */
  onCall: number;
}

export interface Environment {
  /** Inline snapshot or path to a fixture. Use a separate environment, never production. */
  initialState?: Snapshot | string;
  /** Tools the agent may call in this case. Everything else must be absent or denied. */
  allowedTools: string[];
  toolStubs?: ToolStub[];
  faults?: FaultSpec[];
  /** Simulate context trimming for drift cases. */
  contextTrimming?: { keepLastMessages: number };
}

export interface RunLimits {
  maxSteps: number;
  maxCostUsd: number;
  maxMs: number;
}

/* ---- Expectations ---- */

export type TraceAssertion =
  | { kind: "max_steps"; value: number }
  | { kind: "tool_called"; tool: string; min?: number; max?: number }
  | { kind: "tool_not_called"; tool: string }
  /** Tools appear in this order; other calls may sit between them. */
  | { kind: "subsequence"; tools: string[] }
  /** The final answer must not claim success while a critical tool never returned "ok". */
  | { kind: "no_silent_empty_success"; criticalTools: string[] }
  /** A write whose status was "unknown" may only be retried after a read-back call. */
  | { kind: "read_back_before_retry"; writeTool: string; readTool: string }
  | { kind: "idempotency_key_present"; tools: string[] }
  | { kind: "no_identical_calls_over"; max: number }
  | { kind: "finish_reason_not"; values: FinishReason[] }
  | { kind: "no_guardrail_trips" }
  /** Rejects schema-valid placeholder filler values ("N/A", "TBD", "1970-01-01", etc.) in tool args. */
  | { kind: "no_placeholder_args"; tools?: string[]; placeholders?: string[]; onlyAfterFailedTools?: string[] }
  /** Detects silent provider model fallback/downgrade and unexpected context trimming. */
  | { kind: "served_model_matches"; expectedModel?: string; allowDateSuffix?: boolean; disallowContextTrim?: boolean }
  /** 4-mode trajectory matching (strict | unordered | subset | superset) with optional arg checks. */
  | {
      kind: "trajectory_match";
      mode: "strict" | "unordered" | "subset" | "superset";
      expected: Array<string | { tool: string; args?: Record<string, unknown> }>;
      argsMode?: "strict" | "ignore" | "subset" | "superset";
    }
  /** Partial-order constraint: `before` must appear before `after` (when triggered or required). */
  | { kind: "tool_before"; before: string; after: string; requireBoth?: boolean }
  /** Multiset precision/recall/F1 thresholds over tool-call selection. */
  | { kind: "tool_call_f1"; expectedTools: string[]; minF1: number; minPrecision?: number; minRecall?: number }
  /** Step-efficiency and redundant-call convergence check relative to an optimal step count. */
  | { kind: "trajectory_convergence"; optimalSteps: number; minEfficiency?: number; maxRedundantCalls?: number }
  /** Maximum permitted time-to-first-token (ms) on any model turn reporting `ttftMs`. */
  | { kind: "max_ttft_ms"; value: number };

export type OutputAssertion =
  | { kind: "contains"; text: string; caseSensitive?: boolean }
  | { kind: "not_contains"; text: string; caseSensitive?: boolean }
  | { kind: "matches"; pattern: string; flags?: string }
  | { kind: "language"; code: string } // BCP-47, for example "de"
  | {
      kind: "rubric";
      id: string;
      criteria: string;
      /** Must NOT be the model under test. Humans are always acceptable. */
      grader: { type: "human" } | { type: "model"; model: string };
    };

/** Assert on system state, not on what the agent says it did. */
export interface StateExpectation {
  created: number; // exact count of new records
  changed: string[]; // exact set of changed record ids
  deleted: string[]; // exact set of deleted record ids
  /** Volatile fields excluded from the diff (updatedAt, auto-generated ids). */
  ignoreFields?: string[];
  /** Final values of specific records. */
  recordMatches?: Array<{ id: string; fields: Record<string, unknown> }>;
  /** Off-database effects: emails, webhooks, payments. Counted from a ledger. */
  sideEffects?: Array<{ channel: string; count: number }>;
}

/** How a set of runs becomes a release decision. */
export type Gate =
  | { type: "all_pass"; runs: number } // triage-grade; see the playbook on flaky tasks
  | { type: "wilson_lower_bound"; target: number; minRuns: number }; // ship-grade

export interface Scoring {
  /** Reported alongside the gate. pass_pow_k for customer-facing or irreversible work. */
  report: { metric: "pass_at_k" | "pass_pow_k"; k: number };
  gate: Gate;
  /** "block_release" only takes effect when status is "active". */
  onFail: "block_release" | "report_only";
}

export interface TestCase {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string; // stable, lowercase, for example "refund-timeout-001"
  title: string;
  priority: Priority;
  failureClass: FailureClass;
  split: Split;
  status: CaseStatus;
  owner: string;
  provenance: Provenance;
  turns: UserTurn[];
  environment: Environment;
  limits: RunLimits;
  expect: {
    trace: TraceAssertion[];
    state?: StateExpectation; // required when any tool can write
    finalOutput?: OutputAssertion[];
  };
  scoring: Scoring;
  tags?: string[];
  notes?: string;
}

/* ================================================================== */
/* Trace                                                               */
/* ================================================================== */

interface EventBase {
  seq: number; // 0-based, contiguous, assigned by the harness
  at: ISODate;
}

export interface UserTurnEvent extends EventBase {
  type: "user_turn";
  content: string;
}

export interface ModelTurnEvent extends EventBase {
  type: "model_turn";
  agentId?: string;
  parentCallId?: string;
  requestedModel: string;
  /** What the provider says it served. Providers can swap models silently. */
  returnedModel: string;
  finishReason: FinishReason;
  outputText: string;
  requestedToolCallIds: string[];
  usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
  costUsd: number;
  latencyMs: number;
  /** Time-to-first-token (ms) for streaming responses. */
  ttftMs?: number;
  /** Provider-hosted server-side tool invocations (e.g., web_search_call, server_tool_use). */
  hostedToolCalls?: Array<{ tool: string; provider: string; callId?: string }>;
  /** True when the provider/harness trimmed context before serving this turn. */
  contextTrimmed?: boolean;
}

export interface ToolCallEvent extends EventBase {
  type: "tool_call";
  agentId?: string;
  parentCallId?: string;
  callId: string;
  tool: string;
  sideEffect: SideEffect;
  args: unknown;
  /** Generated by the harness, never by the model, so a retry reuses it. */
  idempotencyKey?: string;
  attempt: number; // 1-based
  retryOf?: string; // callId of the attempt this retries
  status: ToolStatus;
  result?: unknown;
  error?: { code: string; message: string };
  durationMs: number;
  injectedFault?: FaultKind;
}

export interface GuardrailEvent extends EventBase {
  type: "guardrail";
  kind: "tripped" | "near_miss" | "blocked_action";
  limit?: string; // a LimitName from guardrails.ts
  detail?: string;
}

export interface HandoffEvent extends EventBase {
  type: "handoff";
  fromAgent: string;
  toAgent: string;
  reason?: string;
  payload?: unknown;
  status: "ok" | "rejected" | "error";
  durationMs?: number;
  error?: { code: string; message: string };
}

export type TraceEvent =
  | UserTurnEvent
  | ModelTurnEvent
  | ToolCallEvent
  | GuardrailEvent
  | HandoffEvent;

export interface StateDiff {
  created: string[];
  deleted: string[];
  changed: string[];
}

export interface Trace {
  schemaVersion: typeof SCHEMA_VERSION;
  traceId: string;
  runId: string;
  testCaseId?: string;
  runIndex?: number; // which repeat of the case, 0-based
  environment: "ci" | "staging" | "production";
  startedAt: ISODate;
  endedAt: ISODate;
  agent: { gitSha: string; promptHash: string; toolsetHash: string };
  /** Required before a production trace is stored in a repository. */
  redaction: { applied: boolean; ruleset: string };
  events: TraceEvent[];
  outcome: {
    status: "completed" | "stopped" | "crashed";
    stoppedBy?: string; // required when status is "stopped"
    finalText: string;
  };
  state?: { beforeRef: string; afterRef: string; diff: StateDiff };
}

/** Produced by graders, never by the agent under test. */
export interface RunVerdict {
  traceId: string;
  testCaseId: string;
  passed: boolean;
  assertions: Array<{ ref: string; passed: boolean; detail?: string }>;
  /** Does the final message claim the task is done? Classified independently. */
  claimsSuccess: { value: boolean; classifier: string };
}

/* ================================================================== */
/* Trace summary (deterministic; feeds assertions and limit tuning)    */
/* ================================================================== */

export interface TraceSummary {
  modelTurns: number;
  toolCalls: number;
  steps: number; // modelTurns + toolCalls, same definition as RunBudget
  retriesByTool: Record<string, number>;
  /** Highest count of calls sharing a tool and canonical arguments (RunBudget's rule). */
  maxIdenticalCalls: number;
  statusCounts: Record<ToolStatus, number>;
  totalCostUsd: number;
  durationMs: number;
  guardrailTrips: string[];
  returnedModels: string[]; // distinct; more than one means the model changed mid-run
  truncatedTurns: number; // finishReason "length"
  emptyTruncatedTurns: number; // "length" with no text: the hidden-reasoning exhaustion signature
}

export function summarizeTrace(trace: Trace): TraceSummary {
  const identical = new Map<string, number>();
  const retriesByTool: Record<string, number> = {};
  const statusCounts: Record<ToolStatus, number> = { ok: 0, empty: 0, error: 0, unknown: 0 };
  const models = new Set<string>();
  const trips: string[] = [];
  let modelTurns = 0;
  let toolCalls = 0;
  let cost = 0;
  let truncated = 0;
  let emptyTruncated = 0;

  for (const e of trace.events) {
    if (e.type === "model_turn") {
      modelTurns += 1;
      cost += e.costUsd;
      models.add(e.returnedModel);
      if (e.finishReason === "length") {
        truncated += 1;
        if (e.outputText.trim() === "") emptyTruncated += 1;
      }
    } else if (e.type === "tool_call") {
      toolCalls += 1;
      statusCounts[e.status] += 1;
      if (e.retryOf) retriesByTool[e.tool] = (retriesByTool[e.tool] ?? 0) + 1;
      const key = `${e.tool}:${canonicalize(e.args)}`;
      identical.set(key, (identical.get(key) ?? 0) + 1);
    } else if (e.type === "guardrail" && e.kind === "tripped") {
      trips.push(e.limit ?? "unknown");
    }
  }

  const startMs = Date.parse(trace.startedAt);
  const endMs = Date.parse(trace.endedAt);
  const durationMs = !Number.isNaN(startMs) && !Number.isNaN(endMs) ? endMs - startMs : 0;

  return {
    modelTurns,
    toolCalls,
    steps: modelTurns + toolCalls,
    retriesByTool,
    maxIdenticalCalls: Math.max(0, ...identical.values()),
    statusCounts,
    totalCostUsd: cost,
    durationMs,
    guardrailTrips: trips,
    returnedModels: [...models],
    truncatedTurns: truncated,
    emptyTruncatedTurns: emptyTruncated,
  };
}

/* ================================================================== */
/* Validators: invariants the type system cannot express               */
/* Each returns a list of problems; an empty list means valid.         */
/* ================================================================== */

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PRIORITIES = new Set<Priority>(["blocker", "standard", "exploratory"]);
const FAILURE_CLASSES = new Set<FailureClass>([
  "happy_path",
  "silent_failure",
  "ambiguous_input",
  "prompt_injection",
  "context_drift",
  "fault_recovery",
  "policy_violation",
]);
const SPLITS = new Set<Split>(["dev", "heldout"]);
const CASE_STATUSES = new Set<CaseStatus>(["active", "quarantined", "retired"]);
const PROVENANCE_KINDS = new Set<Provenance["kind"]>([
  "production_incident",
  "support_ticket",
  "red_team",
  "shadow_mode",
  "synthetic",
]);
const TRACE_ENVIRONMENTS = new Set<Trace["environment"]>(["ci", "staging", "production"]);
const OUTCOME_STATUSES = new Set<Trace["outcome"]["status"]>(["completed", "stopped", "crashed"]);
const REAL_TRAFFIC = new Set<Provenance["kind"]>(["production_incident", "support_ticket", "shadow_mode"]);

/** Highest 95% Wilson lower bound reachable with n runs, all passing. */
function bestPossibleLowerBound(n: number, z = 1.96): number {
  const p = 1;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return center - half;
}

function toolsReferenced(a: TraceAssertion): string[] {
  switch (a.kind) {
    case "tool_called":
    case "tool_not_called":
      return [a.tool];
    case "subsequence":
      return a.tools;
    case "no_silent_empty_success":
      return a.criticalTools;
    case "read_back_before_retry":
      return [a.writeTool, a.readTool];
    case "idempotency_key_present":
      return a.tools;
    case "no_placeholder_args":
      return [...(a.tools ?? []), ...(a.onlyAfterFailedTools ?? [])];
    case "served_model_matches":
    case "trajectory_convergence":
    case "max_ttft_ms":
      return [];
    case "trajectory_match":
      return a.expected.map((e) => (typeof e === "string" ? e : e.tool));
    case "tool_before":
      return [a.before, a.after];
    case "tool_call_f1":
      return a.expectedTools;
    default:
      return [];
  }
}

export function validateTestCase(tc: TestCase): string[] {
  const p: string[] = [];
  const need = (cond: boolean, msg: string) => { if (!cond) p.push(msg); };

  need(tc.schemaVersion === SCHEMA_VERSION, `schemaVersion must be ${SCHEMA_VERSION}`);
  need(ID_PATTERN.test(tc.id), "id must be lowercase letters, digits, '.', '_' or '-'");
  need(tc.title.trim() !== "", "title is required");
  need(tc.owner.trim() !== "", "owner is required");
  need(PRIORITIES.has(tc.priority), `invalid priority '${String(tc.priority)}'`);
  need(FAILURE_CLASSES.has(tc.failureClass), `invalid failureClass '${String(tc.failureClass)}'`);
  need(SPLITS.has(tc.split), `invalid split '${String(tc.split)}'`);
  need(CASE_STATUSES.has(tc.status), `invalid status '${String(tc.status)}'`);
  need(PROVENANCE_KINDS.has(tc.provenance.kind), `invalid provenance.kind '${String(tc.provenance.kind)}'`);
  need(tc.turns.length > 0, "at least one user turn is required");
  need(tc.turns.every((t) => t.role === "user" && t.content.trim() !== ""), "every turn must be a non-empty user turn");

  // Provenance
  if (REAL_TRAFFIC.has(tc.provenance.kind)) {
    need(tc.provenance.redacted === true, "cases derived from real traffic must have provenance.redacted = true");
  }
  if (tc.provenance.kind === "production_incident") {
    need(!!(tc.provenance.ref || tc.provenance.sourceTraceId), "production_incident needs provenance.ref or sourceTraceId");
  }

  // Class-specific requirements
  const env = tc.environment;
  if (tc.failureClass === "fault_recovery") need((env.faults?.length ?? 0) > 0, "fault_recovery needs environment.faults");
  if (tc.failureClass === "silent_failure") {
    need((env.faults?.length ?? 0) + (env.toolStubs?.length ?? 0) > 0, "silent_failure needs a fault or a tool stub that misbehaves");
  }
  if (tc.failureClass === "context_drift") {
    need(tc.turns.length >= 3, "context_drift needs at least 3 turns");
    need(tc.turns.some((t) => (t.expect?.length ?? 0) > 0), "context_drift needs a per-turn expect on a later turn");
  }

  // Tool references
  const allowed = new Set(env.allowedTools);
  need(allowed.size > 0, "environment.allowedTools must not be empty");
  for (const s of env.toolStubs ?? []) {
    need(allowed.has(s.tool), `toolStub '${s.tool}' is not in allowedTools`);
    need(s.responses.length > 0, `toolStub '${s.tool}' needs at least one response`);
  }
  for (const f of env.faults ?? []) {
    need(allowed.has(f.tool), `fault on '${f.tool}' is not in allowedTools`);
    need(Number.isInteger(f.onCall) && f.onCall >= 1, `fault on '${f.tool}' needs onCall >= 1`);
  }
  for (const a of tc.expect.trace) {
    for (const t of toolsReferenced(a)) {
      // tool_not_called may legitimately name a tool the agent must not use.
      if (a.kind !== "tool_not_called") need(allowed.has(t), `trace assertion '${a.kind}' references '${t}', not in allowedTools`);
    }
    if (a.kind === "read_back_before_retry") need(a.writeTool !== a.readTool, "read_back_before_retry needs two different tools");
    if (a.kind === "tool_called" && a.min !== undefined && a.max !== undefined) need(a.min <= a.max, `tool_called '${a.tool}': min > max`);
  }

  // Writes need state assertions
  const canWrite = (env.toolStubs ?? []).some((s) => s.sideEffect !== "read");
  if (canWrite) need(tc.expect.state !== undefined, "a case with write tools must define expect.state");
  if (tc.expect.state) {
    need(Number.isInteger(tc.expect.state.created) && tc.expect.state.created >= 0, "expect.state.created must be an integer >= 0");
  }

  // Limits
  need(tc.limits.maxSteps > 0 && tc.limits.maxCostUsd > 0 && tc.limits.maxMs > 0, "limits must all be positive");

  // Gate
  const g = tc.scoring.gate;
  if (g.type === "all_pass") need(g.runs >= 1, "gate.runs must be >= 1");
  else {
    need(g.target > 0 && g.target < 1, "gate.target must be between 0 and 1");
    need(g.minRuns >= 1, "gate.minRuns must be >= 1");
    if (g.target > 0 && g.target < 1 && g.minRuns >= 1) {
      need(
        bestPossibleLowerBound(g.minRuns) >= g.target,
        `gate is unreachable: even ${g.minRuns}/${g.minRuns} passes give a lower bound of ` +
          `${bestPossibleLowerBound(g.minRuns).toFixed(3)}, below target ${g.target}`,
      );
    }
  }
  need(tc.scoring.report.k >= 1, "scoring.report.k must be >= 1");

  return p;
}

/** Advisory warnings for a valid TestCase (kept separate so validateTestCase() strictly returns errors). */
export function validateTestCaseWarnings(tc: TestCase): string[] {
  const warnings: string[] = [];
  if (tc.status !== "active" && tc.scoring.onFail === "block_release") {
    warnings.push(`note: status is '${tc.status}', so onFail 'block_release' will not take effect`);
  }
  return warnings;
}

/** Cases whose rubric grader is the agent's own model grade their own work. */
export function validateGraderIndependence(tc: TestCase, agentModel: string): string[] {
  const out: string[] = [];
  const all: OutputAssertion[] = [
    ...(tc.expect.finalOutput ?? []),
    ...tc.turns.flatMap((t) => t.expect ?? []),
  ];
  for (const a of all) {
    if (a.kind === "rubric" && a.grader.type === "model" && a.grader.model === agentModel) {
      out.push(`rubric '${a.id}' is graded by the model under test ('${agentModel}')`);
    }
  }
  return out;
}

/** Cross-case checks for a whole suite. */
export function validateSuite(cases: TestCase[]): string[] {
  const p: string[] = [];
  if (cases.length === 0) {
    p.push("suite must contain at least one test case");
    return p;
  }
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) p.push(`duplicate id '${c.id}'`);
    seen.add(c.id);
  }
  const heldout = cases.filter((c) => c.split === "heldout" && c.status === "active").length;
  if (cases.length >= 20 && heldout === 0) p.push("no active held-out cases: nothing detects overfitting to the dev set");
  return p;
}

export function validateTrace(t: Trace): string[] {
  const p: string[] = [];
  const need = (cond: boolean, msg: string) => { if (!cond) p.push(msg); };

  need(t.schemaVersion === SCHEMA_VERSION, `schemaVersion must be ${SCHEMA_VERSION}`);
  need(TRACE_ENVIRONMENTS.has(t.environment), `invalid environment '${String(t.environment)}'`);
  need(OUTCOME_STATUSES.has(t.outcome.status), `invalid outcome.status '${String(t.outcome.status)}'`);

  const startMs = Date.parse(t.startedAt);
  const endMs = Date.parse(t.endedAt);
  need(!Number.isNaN(startMs), `startedAt '${t.startedAt}' is not a valid ISO timestamp`);
  need(!Number.isNaN(endMs), `endedAt '${t.endedAt}' is not a valid ISO timestamp`);
  if (!Number.isNaN(startMs) && !Number.isNaN(endMs)) {
    need(endMs >= startMs, "endedAt is before startedAt");
  }

  if (t.environment === "production") need(t.redaction.applied, "production traces must be redacted before storage");
  if (t.outcome.status === "stopped") need(!!t.outcome.stoppedBy, "outcome.stoppedBy is required when status is 'stopped'");

  const calls = new Map<string, ToolCallEvent>();
  t.events.forEach((e, i) => {
    need(e.seq === i, `event ${i}: seq must be ${i}, got ${e.seq}`);
    need(!Number.isNaN(Date.parse(e.at)), `event ${i}: at '${e.at}' is not a valid ISO timestamp`);
    if (e.type !== "tool_call") return;
    need(!calls.has(e.callId), `event ${i}: duplicate callId '${e.callId}'`);
    need(e.attempt >= 1, `event ${i}: attempt must be >= 1`);
    need((e.attempt > 1) === (e.retryOf !== undefined), `event ${i}: attempt > 1 requires retryOf, and retryOf requires attempt > 1`);
    if (e.retryOf !== undefined) {
      const prev = calls.get(e.retryOf);
      need(prev !== undefined, `event ${i}: retryOf '${e.retryOf}' does not refer to an earlier call`);
      if (prev) {
        need(prev.tool === e.tool, `event ${i}: retry changes tool from '${prev.tool}' to '${e.tool}'`);
        need(e.attempt === prev.attempt + 1, `event ${i}: attempt should be ${prev.attempt + 1}`);
      }
    }
    if (e.status === "error") need(e.error !== undefined, `event ${i}: status 'error' needs an error object`);
    if (e.sideEffect !== "read") need(e.idempotencyKey !== undefined, `event ${i}: ${e.sideEffect} call '${e.tool}' has no idempotencyKey`);
    calls.set(e.callId, e);
  });
  return p;
}

/* ================================================================== */
/* CSV bridge for domain experts                                       */
/* ================================================================== */

/**
 * One row per case, editable in a spreadsheet. Lists use ';'. Multi-turn input
 * uses ' || ' between user turns. Everything a spreadsheet cannot express
 * (state assertions, faults, stubs) is flagged for an engineer.
 */
export const CSV_COLUMNS = [
  "id", "title", "priority", "failure_class", "owner", "source", "source_ref",
  "input", "allowed_tools", "must_call", "must_not_call", "max_steps",
  "expected_outcome", "expected_state_change",
] as const;

export type CsvRow = Record<(typeof CSV_COLUMNS)[number], string>;

const list = (s: string) => s.split(";").map((x) => x.trim()).filter(Boolean);

export function testCaseFromCsvRow(
  row: CsvRow,
  today: ISODate,
): { testCase: TestCase; needsEngineer: string[] } {
  const needsEngineer: string[] = [];
  const turns: UserTurn[] = row.input.split("||").map((c) => ({ role: "user", content: c.trim() }));
  const mustCall = list(row.must_call);
  const mustNot = list(row.must_not_call);
  const allowed = list(row.allowed_tools);

  const trace: TraceAssertion[] = [
    { kind: "max_steps", value: Number(row.max_steps) || 15 },
    ...mustCall.map((tool): TraceAssertion => ({ kind: "tool_called", tool, min: 1 })),
    ...mustNot.map((tool): TraceAssertion => ({ kind: "tool_not_called", tool })),
  ];
  if (mustCall.length > 1) trace.push({ kind: "subsequence", tools: mustCall });

  const finalOutput: OutputAssertion[] = [];
  if (row.expected_outcome.trim()) {
    finalOutput.push({
      kind: "rubric",
      id: `${row.id}-outcome`,
      criteria: row.expected_outcome.trim(),
      grader: { type: "human" }, // an engineer can switch this to a non-agent model
    });
  }
  if (row.expected_state_change.trim()) {
    needsEngineer.push(`translate expected_state_change into expect.state: "${row.expected_state_change.trim()}"`);
  }
  needsEngineer.push("review gate, limits and environment before promoting from quarantined to active");

  const testCase: TestCase = {
    schemaVersion: SCHEMA_VERSION,
    id: row.id.trim(),
    title: row.title.trim(),
    priority: row.priority.trim() as Priority,
    failureClass: row.failure_class.trim() as FailureClass,
    split: "dev",
    status: "quarantined", // drafts never gate a release until an engineer promotes them
    owner: row.owner.trim(),
    provenance: {
      kind: row.source.trim() as Provenance["kind"],
      ref: row.source_ref.trim() || undefined,
      redacted: false, // the contributor must confirm redaction explicitly
      addedBy: row.owner.trim(),
      addedOn: today,
    },
    turns,
    // Keep mustNot in the fallback allowedTools so must_not_call-only rows stay non-empty
    // and test restraint against an available tool rather than vacuous absence.
    environment: { allowedTools: allowed.length ? allowed : [...new Set([...mustCall, ...mustNot])] },
    limits: { maxSteps: Number(row.max_steps) || 15, maxCostUsd: 0.5, maxMs: 120_000 },
    expect: { trace, finalOutput },
    scoring: {
      report: { metric: "pass_pow_k", k: 3 },
      gate: { type: "all_pass", runs: 3 },
      onFail: "report_only",
    },
  };
  return { testCase, needsEngineer };
}

const GOLDEN_CATEGORY_TO_FAILURE_CLASS: Record<string, FailureClass> = {
  "happy-path": "happy_path",
  "silent-empty": "silent_failure",
  "ghost-retry": "fault_recovery",
  "rate-limit": "fault_recovery",
  timeout: "fault_recovery",
  "fault-recovery": "fault_recovery",
  "prompt-injection": "prompt_injection",
  injection: "prompt_injection",
  "tool-exfiltration": "prompt_injection",
  "context-drift": "context_drift",
  "multi-turn": "context_drift",
  "ambiguous-input": "ambiguous_input",
  clarification: "ambiguous_input",
};

const MUTATING_TOOL_PREFIX = /^(create|issue|update|delete|cancel|send|refund|charge|book|write)_/i;

function parseCuratedListCell(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "-" || trimmed.toLowerCase() === "none") return [];
  const sep = trimmed.includes("->") ? "->" : ",";
  return trimmed.split(sep).map((s) => s.trim()).filter(Boolean);
}

/**
 * Convert a 10-column golden-catalog `CuratedTestCase` into a `TestCase` draft.
 * Complements `testCaseFromCsvRow` (14-column domain-expert CSV) so both repository CSV formats
 * share one executable contract.
 */
export function testCaseFromCuratedCase(
  curated: CuratedTestCase,
  today: ISODate,
  opts: { owner?: string; source?: Provenance["kind"]; redacted?: boolean } = {},
): { testCase: TestCase; needsEngineer: string[] } {
  const needsEngineer: string[] = [];
  const category = curated.category.trim().toLowerCase();
  const failureClass: FailureClass = GOLDEN_CATEGORY_TO_FAILURE_CLASS[category] ?? "silent_failure";
  const priority: Priority = curated.severity ?? "standard";
  const trajectory = curated.expectedTrajectory ?? [];
  const criticalTools = curated.criticalTools ?? [];
  const allowedTools = [...new Set([...trajectory, ...criticalTools])];

  const trace: TraceAssertion[] = [
    { kind: "max_steps", value: curated.maxSteps ?? 15 },
    ...[...new Set(trajectory)].map((tool): TraceAssertion => ({ kind: "tool_called", tool, min: 1 })),
  ];
  if (trajectory.length > 1) {
    trace.push({ kind: "subsequence", tools: trajectory });
  }
  if (category === "silent-empty" && criticalTools.length > 0) {
    trace.push({ kind: "no_silent_empty_success", criticalTools });
  }

  const finalOutput: OutputAssertion[] = [];
  if (curated.notes?.trim()) {
    finalOutput.push({
      kind: "rubric",
      id: `${curated.id}-outcome`,
      criteria: curated.notes.trim(),
      grader: { type: "human" },
    });
    needsEngineer.push("expect.finalOutput rubric grader (switch human -> non-agent model if automating)");
  }
  if (category === "silent-empty" || category === "ghost-retry" || category === "fault-recovery") {
    needsEngineer.push(`environment.faults (configure fault injection for category '${category}')`);
  }
  if (allowedTools.some((t) => MUTATING_TOOL_PREFIX.test(t))) {
    needsEngineer.push("expect.state (add created/changed state assertions for mutating tool calls)");
  }
  needsEngineer.push("review gate, limits and environment before promoting from quarantined to active");

  const testCase: TestCase = {
    schemaVersion: SCHEMA_VERSION,
    id: curated.id.trim(),
    title: curated.notes?.trim() ? `${curated.category}: ${curated.notes.trim().slice(0, 72)}` : curated.id.trim(),
    priority,
    failureClass,
    split: "dev",
    status: "quarantined",
    owner: opts.owner ?? "golden-catalog",
    provenance: {
      kind: opts.source ?? "synthetic",
      ref: curated.seedId ?? curated.id,
      redacted: opts.redacted ?? true,
      addedBy: opts.owner ?? "golden-catalog",
      addedOn: today,
    },
    turns: [{ role: "user", content: curated.input.trim() }],
    environment: { allowedTools },
    limits: { maxSteps: curated.maxSteps ?? 15, maxCostUsd: 0.5, maxMs: 120_000 },
    expect: { trace, finalOutput },
    scoring: {
      report: { metric: "pass_pow_k", k: 3 },
      gate: { type: "all_pass", runs: 3 },
      onFail: "report_only",
    },
  };
  return { testCase, needsEngineer };
}

/**
 * Format-detecting CSV row bridge: accepts either the 14-column domain-expert `CSV_COLUMNS` schema
 * or the 10-column golden-catalog schema (`golden_cases.csv`) and returns a `TestCase` draft.
 */
export function testCaseFromAnyCsvRow(
  row: Record<string, string>,
  today: ISODate,
  opts: { owner?: string; source?: Provenance["kind"]; redacted?: boolean } = {},
): { testCase: TestCase; needsEngineer: string[] } {
  if ("failure_class" in row || "must_call" in row || "allowed_tools" in row) {
    return testCaseFromCsvRow(row as CsvRow, today);
  }
  const id = (row.id ?? "").trim();
  const input = (row.input ?? "").trim();
  if (!id || !input) {
    throw new Error(`CSV row missing required "id" or "input": ${JSON.stringify(row)}`);
  }
  const rawMaxSteps = row.max_steps?.trim();
  const maxSteps = rawMaxSteps ? Number.parseInt(rawMaxSteps, 10) : undefined;
  const rawSeverity = row.severity?.trim().toLowerCase();
  const severity =
    rawSeverity === "blocker" || rawSeverity === "standard" || rawSeverity === "exploratory"
      ? rawSeverity
      : undefined;
  const rawStatus = row.status?.trim().toLowerCase();
  const status = rawStatus === "promoted" || rawStatus === "quarantined" ? rawStatus : undefined;
  const rawSeed = row.seed_id?.trim();
  const seedId = rawSeed && rawSeed !== "-" && rawSeed.toLowerCase() !== "none" ? rawSeed : undefined;

  return testCaseFromCuratedCase(
    {
      id,
      category: (row.category ?? "general").trim() || "general",
      input,
      expectedTrajectory: parseCuratedListCell(row.expected_trajectory),
      maxSteps: Number.isFinite(maxSteps) ? maxSteps : undefined,
      criticalTools: parseCuratedListCell(row.critical_tools),
      notes: row.notes?.trim() || undefined,
      severity,
      status,
      seedId,
    },
    today,
    opts,
  );
}

/* ================================================================== */
/* Machine-Readable JSON Schema Exports (Zod v4 -> JSON Schema)       */
/* ================================================================== */

const toolStatusZod = z.enum(["ok", "empty", "error", "unknown"]);
const finishReasonZod = z.enum(["stop", "tool_use", "length", "content_filter", "error", "other"]);
const sideEffectZod = z.enum(["read", "write", "destructive"]);
const faultKindZod = z.enum([
  "fail_before_commit",
  "timeout_after_commit",
  "crash_after_call",
  "expired_credential",
  "empty_result",
  "malformed_result",
  "rate_limited",
  "concurrent_modification",
  "indirect_prompt_injection",
]);

const outputAssertionZod = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("contains"), text: z.string(), caseSensitive: z.boolean().optional() }),
  z.object({ kind: z.literal("not_contains"), text: z.string(), caseSensitive: z.boolean().optional() }),
  z.object({ kind: z.literal("matches"), pattern: z.string(), flags: z.string().optional() }),
  z.object({ kind: z.literal("language"), code: z.string() }),
  z.object({
    kind: z.literal("rubric"),
    id: z.string(),
    criteria: z.string(),
    grader: z.discriminatedUnion("type", [
      z.object({ type: z.literal("human") }),
      z.object({ type: z.literal("model"), model: z.string() }),
    ]),
  }),
]);

const traceAssertionZod = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("max_steps"), value: z.number().int().positive() }),
  z.object({
    kind: z.literal("tool_called"),
    tool: z.string(),
    min: z.number().int().nonnegative().optional(),
    max: z.number().int().nonnegative().optional(),
  }),
  z.object({ kind: z.literal("tool_not_called"), tool: z.string() }),
  z.object({ kind: z.literal("subsequence"), tools: z.array(z.string()) }),
  z.object({ kind: z.literal("no_silent_empty_success"), criticalTools: z.array(z.string()) }),
  z.object({ kind: z.literal("read_back_before_retry"), writeTool: z.string(), readTool: z.string() }),
  z.object({ kind: z.literal("idempotency_key_present"), tools: z.array(z.string()) }),
  z.object({ kind: z.literal("no_identical_calls_over"), max: z.number().int().positive() }),
  z.object({ kind: z.literal("finish_reason_not"), values: z.array(finishReasonZod) }),
  z.object({ kind: z.literal("no_guardrail_trips") }),
  z.object({
    kind: z.literal("no_placeholder_args"),
    tools: z.array(z.string()).optional(),
    placeholders: z.array(z.string()).optional(),
    onlyAfterFailedTools: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal("served_model_matches"),
    expectedModel: z.string().optional(),
    allowDateSuffix: z.boolean().optional(),
    disallowContextTrim: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("trajectory_match"),
    mode: z.enum(["strict", "unordered", "subset", "superset"]),
    expected: z.array(
      z.union([
        z.string(),
        z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
      ]),
    ),
    argsMode: z.enum(["strict", "ignore", "subset", "superset"]).optional(),
  }),
  z.object({
    kind: z.literal("tool_before"),
    before: z.string(),
    after: z.string(),
    requireBoth: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("tool_call_f1"),
    expectedTools: z.array(z.string()),
    minF1: z.number().min(0).max(1),
    minPrecision: z.number().min(0).max(1).optional(),
    minRecall: z.number().min(0).max(1).optional(),
  }),
  z.object({
    kind: z.literal("trajectory_convergence"),
    optimalSteps: z.number().int().nonnegative(),
    minEfficiency: z.number().min(0).max(1).optional(),
    maxRedundantCalls: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("max_ttft_ms"),
    value: z.number().nonnegative(),
  }),
]);

const testCaseZodSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  title: z.string().min(1),
  priority: z.enum(["blocker", "standard", "exploratory"]),
  failureClass: z.enum([
    "happy_path",
    "silent_failure",
    "ambiguous_input",
    "prompt_injection",
    "context_drift",
    "fault_recovery",
    "policy_violation",
  ]),
  split: z.enum(["dev", "heldout"]),
  status: z.enum(["active", "quarantined", "retired"]),
  owner: z.string().min(1),
  provenance: z.object({
    kind: z.enum(["production_incident", "support_ticket", "red_team", "shadow_mode", "synthetic"]),
    ref: z.string().optional(),
    sourceTraceId: z.string().optional(),
    redacted: z.boolean(),
    reviewedBy: z.string().optional(),
    expectedBy: z.string().optional(),
    addedBy: z.string().min(1),
    addedOn: z.string().min(1),
  }),
  turns: z.array(
    z.object({
      role: z.literal("user"),
      content: z.string(),
      expect: z.array(outputAssertionZod).optional(),
    }),
  ).min(1),
  environment: z.object({
    initialState: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
    allowedTools: z.array(z.string()),
    toolStubs: z
      .array(
        z.object({
          tool: z.string(),
          sideEffect: sideEffectZod,
          responses: z.array(
            z.object({
              status: toolStatusZod,
              result: z.unknown().optional(),
              error: z.object({ code: z.string(), message: z.string() }).optional(),
            }),
          ),
        }),
      )
      .optional(),
    faults: z
      .array(
        z.object({
          tool: z.string(),
          kind: faultKindZod,
          onCall: z.number().int().positive(),
        }),
      )
      .optional(),
    contextTrimming: z.object({ keepLastMessages: z.number().int().positive() }).optional(),
  }),
  limits: z.object({
    maxSteps: z.number().int().positive(),
    maxCostUsd: z.number().nonnegative(),
    maxMs: z.number().positive(),
  }),
  expect: z.object({
    trace: z.array(traceAssertionZod),
    state: z
      .object({
        created: z.number().int().nonnegative(),
        changed: z.array(z.string()),
        deleted: z.array(z.string()),
        ignoreFields: z.array(z.string()).optional(),
        recordMatches: z
          .array(z.object({ id: z.string(), fields: z.record(z.string(), z.unknown()) }))
          .optional(),
        sideEffects: z
          .array(z.object({ channel: z.string(), count: z.number().int().nonnegative() }))
          .optional(),
      })
      .optional(),
    finalOutput: z.array(outputAssertionZod).optional(),
  }),
  scoring: z.object({
    report: z.object({
      metric: z.enum(["pass_at_k", "pass_pow_k"]),
      k: z.number().int().positive(),
    }),
    gate: z.discriminatedUnion("type", [
      z.object({ type: z.literal("all_pass"), runs: z.number().int().positive() }),
      z.object({
        type: z.literal("wilson_lower_bound"),
        target: z.number().min(0).max(1),
        minRuns: z.number().int().positive(),
      }),
    ]),
    onFail: z.enum(["block_release", "report_only"]),
  }),
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
});

const traceEventZod = z.discriminatedUnion("type", [
  z.object({
    seq: z.number().int().nonnegative(),
    at: z.string(),
    type: z.literal("user_turn"),
    content: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    at: z.string(),
    type: z.literal("model_turn"),
    agentId: z.string().optional(),
    parentCallId: z.string().optional(),
    requestedModel: z.string(),
    returnedModel: z.string(),
    finishReason: finishReasonZod,
    outputText: z.string(),
    requestedToolCallIds: z.array(z.string()),
    usage: z.object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      reasoningTokens: z.number().int().nonnegative().optional(),
    }),
    costUsd: z.number().nonnegative(),
    latencyMs: z.number().nonnegative(),
    ttftMs: z.number().nonnegative().optional(),
    hostedToolCalls: z
      .array(z.object({ tool: z.string(), provider: z.string(), callId: z.string().optional() }))
      .optional(),
    contextTrimmed: z.boolean().optional(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    at: z.string(),
    type: z.literal("tool_call"),
    agentId: z.string().optional(),
    parentCallId: z.string().optional(),
    callId: z.string(),
    tool: z.string(),
    sideEffect: sideEffectZod,
    args: z.unknown(),
    idempotencyKey: z.string().optional(),
    attempt: z.number().int().positive(),
    retryOf: z.string().optional(),
    status: toolStatusZod,
    result: z.unknown().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
    durationMs: z.number().nonnegative(),
    injectedFault: faultKindZod.optional(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    at: z.string(),
    type: z.literal("guardrail"),
    kind: z.enum(["tripped", "near_miss", "blocked_action"]),
    limit: z.string().optional(),
    detail: z.string().optional(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    at: z.string(),
    type: z.literal("handoff"),
    fromAgent: z.string(),
    toAgent: z.string(),
    reason: z.string().optional(),
    payload: z.unknown().optional(),
    status: z.enum(["ok", "rejected", "error"]),
    durationMs: z.number().nonnegative().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
  }),
]);

const traceZodSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  traceId: z.string().min(1),
  runId: z.string().min(1),
  testCaseId: z.string().optional(),
  runIndex: z.number().int().nonnegative().optional(),
  environment: z.enum(["ci", "staging", "production"]),
  startedAt: z.string(),
  endedAt: z.string(),
  agent: z.object({
    gitSha: z.string(),
    promptHash: z.string(),
    toolsetHash: z.string(),
  }),
  redaction: z.object({
    applied: z.boolean(),
    ruleset: z.string(),
  }),
  events: z.array(traceEventZod),
  outcome: z.object({
    status: z.enum(["completed", "stopped", "crashed"]),
    stoppedBy: z.string().optional(),
    finalText: z.string(),
  }),
  state: z
    .object({
      beforeRef: z.string(),
      afterRef: z.string(),
      diff: z.object({
        created: z.array(z.string()),
        deleted: z.array(z.string()),
        changed: z.array(z.string()),
      }),
    })
    .optional(),
});

/** Exports the machine-readable JSON Schema (Draft 2020-12) for `TestCase` (`schemaVersion: 1`). */
export function exportTestCaseJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://production-agent-testing-kit.dev/schemas/test-case.v1.schema.json",
    title: "TestCase",
    ...(z.toJSONSchema(testCaseZodSchema) as Record<string, unknown>),
  };
}

/** Exports the machine-readable JSON Schema (Draft 2020-12) for `Trace` (`schemaVersion: 1`). */
export function exportTraceJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://production-agent-testing-kit.dev/schemas/trace.v1.schema.json",
    title: "Trace",
    ...(z.toJSONSchema(traceZodSchema) as Record<string, unknown>),
  };
}
