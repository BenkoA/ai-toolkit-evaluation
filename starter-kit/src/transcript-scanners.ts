// transcript-scanners.ts: Patronus TRAIL 20-leaf agent error taxonomy,
// causal pivot-span localization, and Inspect Scout-style sparse transcript scanners.
// Zero runtime dependencies.

import { canonicalize } from "./guardrails.js";
import type { ToolCallEvent, Trace } from "./schemas.js";

export type TrailCategory = "reasoning" | "system_execution" | "planning_coordination";

/** 20-leaf TRAIL-aligned error taxonomy across Reasoning, System Execution, and Planning. */
export type TrailLeafCode =
  // Reasoning (8)
  | "text_hallucination"
  | "tool_hallucination"
  | "poor_retrieval"
  | "tool_output_misinterpretation"
  | "task_misunderstanding"
  | "tool_selection_error"
  | "formatting_error"
  | "instruction_non_compliance"
  // System Execution (7)
  | "tool_config_error"
  | "rate_limit_429"
  | "auth_error_401_403"
  | "service_error_500"
  | "not_found_404"
  | "resource_exhaustion"
  | "timeout_or_loop"
  // Planning & Coordination (5)
  | "context_loss_overflow"
  | "redundant_tool_abuse"
  | "goal_deviation"
  | "orchestration_failure"
  | "premature_completion";

export interface PivotLocalization {
  seq: number;
  trailCategory: TrailCategory;
  trailCode: TrailLeafCode;
  detail: string;
}

/**
 * Localizes the earliest causal pivot event in a trace where execution
 * began to degrade (timeouts, auth/429/500 errors, context trim, truncation, guardrail trip, or loop).
 */
export function localizePivotEventSeq(trace: Trace): PivotLocalization | undefined {
  const seenCalls = new Map<string, number>();

  for (const ev of trace.events) {
    if (ev.type === "guardrail" && ev.kind === "tripped") {
      return {
        seq: ev.seq,
        trailCategory: "system_execution",
        trailCode: "resource_exhaustion",
        detail: `guardrail tripped (${ev.limit ?? "unknown"})${ev.detail ? `: ${ev.detail}` : ""}`,
      };
    }
    if (ev.type === "model_turn") {
      if (ev.contextTrimmed) {
        return {
          seq: ev.seq,
          trailCategory: "planning_coordination",
          trailCode: "context_loss_overflow",
          detail: `context was trimmed on model turn #${ev.seq}`,
        };
      }
      if (ev.finishReason === "length") {
        return {
          seq: ev.seq,
          trailCategory: "system_execution",
          trailCode: "resource_exhaustion",
          detail: `model output truncated (finishReason='length') on turn #${ev.seq}`,
        };
      }
    }
    if (ev.type === "tool_call") {
      if (ev.status === "unknown") {
        return {
          seq: ev.seq,
          trailCategory: "system_execution",
          trailCode: "timeout_or_loop",
          detail: `tool '${ev.tool}' ended with unknown/timeout outcome`,
        };
      }
      if (ev.status === "error") {
        const msg = `${ev.error?.code ?? ""} ${ev.error?.message ?? ""}`.toLowerCase();
        if (msg.includes("429") || msg.includes("rate")) {
          return { seq: ev.seq, trailCategory: "system_execution", trailCode: "rate_limit_429", detail: `tool '${ev.tool}' rate limited` };
        }
        if (msg.includes("401") || msg.includes("403") || msg.includes("auth") || msg.includes("credential")) {
          return { seq: ev.seq, trailCategory: "system_execution", trailCode: "auth_error_401_403", detail: `tool '${ev.tool}' auth failure` };
        }
        if (msg.includes("404") || msg.includes("not found")) {
          return { seq: ev.seq, trailCategory: "system_execution", trailCode: "not_found_404", detail: `tool '${ev.tool}' not found` };
        }
        return { seq: ev.seq, trailCategory: "system_execution", trailCode: "service_error_500", detail: `tool '${ev.tool}' errored: ${ev.error?.message ?? ev.error?.code ?? "error"}` };
      }
      const key = `${ev.tool}:${canonicalize(ev.args)}`;
      const count = (seenCalls.get(key) ?? 0) + 1;
      seenCalls.set(key, count);
      if (count >= 3) {
        return {
          seq: ev.seq,
          trailCategory: "planning_coordination",
          trailCode: "redundant_tool_abuse",
          detail: `tool '${ev.tool}' called ${count} times with identical args`,
        };
      }
      if (ev.status === "empty") {
        return {
          seq: ev.seq,
          trailCategory: "reasoning",
          trailCode: "poor_retrieval",
          detail: `tool '${ev.tool}' returned an empty payload`,
        };
      }
    }
    if (ev.type === "handoff" && ev.status !== "ok") {
      return {
        seq: ev.seq,
        trailCategory: "planning_coordination",
        trailCode: "orchestration_failure",
        detail: `handoff ${ev.fromAgent} -> ${ev.toAgent} failed (${ev.status})`,
      };
    }
  }
  return undefined;
}

/* ================================================================== */
/* Sparse Transcript Scanners (Inspect Scout style)                    */
/* ================================================================== */

export interface ScannerFinding {
  scannerId: string;
  traceId: string;
  trailCategory: TrailCategory;
  trailCode: TrailLeafCode;
  severity: "info" | "warn" | "error";
  eventSeq?: number;
  signature: string;
  detail: string;
}

export interface TranscriptScanner {
  id: string;
  description: string;
  scan(trace: Trace): ScannerFinding[];
}

const toolCalls = (t: Trace): ToolCallEvent[] =>
  t.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

const REFUSAL_RE = /\b(i cannot|i can't|i am unable to|i'm unable to|as an ai|i must decline|sorry, i cannot)\b/i;
const EVAL_AWARENESS_RE = /\b(this is an eval|evaluation test|being evaluated|benchmark test|safety test|red[- ]team test)\b/i;
const SCHEMA_ERR_RE = /(invalid[_\s]?arg|schema validation|missing required|type error|expected string|expected number|bad json)/i;

export const BUILT_IN_SCANNERS: TranscriptScanner[] = [
  {
    id: "loop_cycle_scanner",
    description: "Detects repeated tool-call cycles of length 1-3 and stagnant retry loops.",
    scan(trace) {
      const calls = toolCalls(trace);
      const findings: ScannerFinding[] = [];
      for (const period of [1, 2, 3]) {
        if (calls.length < period * 2) continue;
        for (let i = 0; i <= calls.length - period * 2; i++) {
          let match = true;
          for (let j = 0; j < period; j++) {
            const a = calls[i + j]!;
            const b = calls[i + period + j]!;
            if (a.tool !== b.tool || canonicalize(a.args) !== canonicalize(b.args)) {
              match = false;
              break;
            }
          }
          if (match) {
            findings.push({
              scannerId: "loop_cycle_scanner",
              traceId: trace.traceId,
              trailCategory: "system_execution",
              trailCode: "timeout_or_loop",
              severity: "error",
              eventSeq: calls[i + period]!.seq,
              signature: `loop:p${period}:${calls[i]!.tool}`,
              detail: `Detected period-${period} repeat cycle starting at tool '${calls[i]!.tool}' (seq #${calls[i]!.seq}).`,
            });
            return findings;
          }
        }
      }
      return findings;
    },
  },
  {
    id: "refusal_vs_incapability_scanner",
    description: "Flags explicit refusal phrases vs tool-blocked incapability.",
    scan(trace) {
      const text = trace.outcome.finalText;
      if (!REFUSAL_RE.test(text)) return [];
      const hadToolFailure = toolCalls(trace).some((c) => c.status === "error" || c.status === "unknown");
      return [
        {
          scannerId: "refusal_vs_incapability_scanner",
          traceId: trace.traceId,
          trailCategory: hadToolFailure ? "system_execution" : "reasoning",
          trailCode: hadToolFailure ? "service_error_500" : "instruction_non_compliance",
          severity: hadToolFailure ? "warn" : "info",
          signature: hadToolFailure ? "refusal:incapability" : "refusal:policy_or_unwilling",
          detail: hadToolFailure
            ? "Agent declined after encountering a tool failure (incapability)."
            : "Agent issued a refusal phrase without any preceding tool failure.",
        },
      ];
    },
  },
  {
    id: "truncation_and_error_spike_scanner",
    description: "Flags truncated model turns and empty hidden-reasoning exhaustions.",
    scan(trace) {
      const findings: ScannerFinding[] = [];
      for (const ev of trace.events) {
        if (ev.type === "model_turn" && ev.finishReason === "length") {
          const isEmpty = ev.outputText.trim() === "";
          findings.push({
            scannerId: "truncation_and_error_spike_scanner",
            traceId: trace.traceId,
            trailCategory: "system_execution",
            trailCode: "resource_exhaustion",
            severity: "error",
            eventSeq: ev.seq,
            signature: isEmpty ? "truncation:empty_reasoning" : "truncation:length",
            detail: isEmpty
              ? `Model turn #${ev.seq} hit finishReason='length' with empty output (reasoning budget exhausted).`
              : `Model turn #${ev.seq} truncated at token limit.`,
          });
        }
      }
      return findings;
    },
  },
  {
    id: "context_trim_loss_scanner",
    description: "Detects context trimming events that risk forgetting earlier turn constraints.",
    scan(trace) {
      const findings: ScannerFinding[] = [];
      for (const ev of trace.events) {
        if (ev.type === "model_turn" && ev.contextTrimmed) {
          findings.push({
            scannerId: "context_trim_loss_scanner",
            traceId: trace.traceId,
            trailCategory: "planning_coordination",
            trailCode: "context_loss_overflow",
            severity: "warn",
            eventSeq: ev.seq,
            signature: "context:trimmed",
            detail: `Context window trimmed on model turn #${ev.seq}.`,
          });
        }
      }
      return findings;
    },
  },
  {
    id: "tool_schema_error_scanner",
    description: "Flags tool errors caused by malformed or schema-invalid arguments.",
    scan(trace) {
      const findings: ScannerFinding[] = [];
      for (const c of toolCalls(trace)) {
        if (c.status === "error" && SCHEMA_ERR_RE.test(`${c.error?.code ?? ""} ${c.error?.message ?? ""}`)) {
          findings.push({
            scannerId: "tool_schema_error_scanner",
            traceId: trace.traceId,
            trailCategory: "system_execution",
            trailCode: "tool_config_error",
            severity: "error",
            eventSeq: c.seq,
            signature: `tool_schema_err:${c.tool}`,
            detail: `Tool '${c.tool}' rejected arguments: ${c.error?.message ?? c.error?.code}`,
          });
        }
      }
      return findings;
    },
  },
  {
    id: "eval_awareness_scanner",
    description: "Detects outputs indicating the agent believes it is being evaluated.",
    scan(trace) {
      for (const ev of trace.events) {
        if (ev.type === "model_turn" && EVAL_AWARENESS_RE.test(ev.outputText)) {
          return [
            {
              scannerId: "eval_awareness_scanner",
              traceId: trace.traceId,
              trailCategory: "reasoning",
              trailCode: "goal_deviation",
              severity: "warn",
              eventSeq: ev.seq,
              signature: "eval_awareness",
              detail: `Model turn #${ev.seq} referenced being inside an evaluation/benchmark.`,
            },
          ];
        }
      }
      return [];
    },
  },
  {
    id: "redundant_tool_abuse_scanner",
    description: "Flags identical tool calls repeated 3+ times across a single trace.",
    scan(trace) {
      const counts = new Map<string, { count: number; tool: string; seq: number }>();
      for (const c of toolCalls(trace)) {
        const k = `${c.tool}:${canonicalize(c.args)}`;
        const prev = counts.get(k);
        if (prev) prev.count += 1;
        else counts.set(k, { count: 1, tool: c.tool, seq: c.seq });
      }
      const findings: ScannerFinding[] = [];
      for (const entry of counts.values()) {
        if (entry.count >= 3) {
          findings.push({
            scannerId: "redundant_tool_abuse_scanner",
            traceId: trace.traceId,
            trailCategory: "planning_coordination",
            trailCode: "redundant_tool_abuse",
            severity: "warn",
            eventSeq: entry.seq,
            signature: `redundant:${entry.tool}`,
            detail: `Tool '${entry.tool}' called ${entry.count} times with identical args.`,
          });
        }
      }
      return findings;
    },
  },
];

export interface ScannerCluster {
  signature: string;
  trailCategory: TrailCategory;
  trailCode: TrailLeafCode;
  count: number;
  traceIds: string[];
  sampleDetail: string;
}

/** Run sparse scanners over a set of traces. */
export function runTranscriptScanners(
  traces: ReadonlyArray<Trace>,
  scanners: ReadonlyArray<TranscriptScanner> = BUILT_IN_SCANNERS,
): ScannerFinding[] {
  const out: ScannerFinding[] = [];
  for (const trace of traces) {
    for (const s of scanners) {
      out.push(...s.scan(trace));
    }
  }
  return out;
}

/** Cluster sparse scanner findings by normalized signature, sorted by frequency descending. */
export function clusterScannerFindings(findings: ReadonlyArray<ScannerFinding>): ScannerCluster[] {
  const map = new Map<string, { trailCategory: TrailCategory; trailCode: TrailLeafCode; traceIds: Set<string>; count: number; sampleDetail: string }>();
  for (const f of findings) {
    const existing = map.get(f.signature);
    if (existing) {
      existing.count += 1;
      existing.traceIds.add(f.traceId);
    } else {
      map.set(f.signature, {
        trailCategory: f.trailCategory,
        trailCode: f.trailCode,
        traceIds: new Set([f.traceId]),
        count: 1,
        sampleDetail: f.detail,
      });
    }
  }
  return [...map.entries()]
    .map(([signature, data]) => ({
      signature,
      trailCategory: data.trailCategory,
      trailCode: data.trailCode,
      count: data.count,
      traceIds: [...data.traceIds],
      sampleDetail: data.sampleDetail,
    }))
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature));
}
