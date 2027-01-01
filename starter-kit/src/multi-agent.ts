// multi-agent.ts: Multi-agent handoff assertions, delegation loop detection,
// context-preservation checks, and subagent fault-isolation verification.
// Zero runtime dependencies.

import type { HandoffEvent, ToolCallEvent, Trace } from "./schemas.js";

export type MultiAgentAssertion =
  | { kind: "handoff_occurred"; fromAgent?: string; toAgent: string; min?: number; max?: number }
  | { kind: "no_handoff_loops"; maxCycleRepeats?: number }
  | {
      kind: "handoff_context_preserved";
      toAgent: string;
      requiredKeys?: string[];
      requiredSubstrings?: string[];
    }
  | {
      kind: "fault_isolated_to_subagent";
      subagentId: string;
      forbiddenCoordinatorTools?: string[];
      requireCoordinatorRecovery?: boolean;
    };

export interface MultiAgentSummary {
  agents: string[];
  handoffCount: number;
  edges: Array<{ from: string; to: string; count: number }>;
  errorsByAgent: Record<string, number>;
}

const handoffsOf = (t: Trace): HandoffEvent[] =>
  t.events.filter((e): e is HandoffEvent => e.type === "handoff");

const callsOf = (t: Trace): ToolCallEvent[] =>
  t.events.filter((e): e is ToolCallEvent => e.type === "tool_call");

/** Summarize all agents, handoff edges, and per-agent tool/handoff errors in a trace. */
export function summarizeMultiAgentTrace(trace: Trace): MultiAgentSummary {
  const agentSet = new Set<string>();
  const edgeMap = new Map<string, { from: string; to: string; count: number }>();
  const errorsByAgent: Record<string, number> = {};

  for (const ev of trace.events) {
    if (ev.type === "handoff") {
      agentSet.add(ev.fromAgent);
      agentSet.add(ev.toAgent);
      const k = `${ev.fromAgent}->${ev.toAgent}`;
      const existing = edgeMap.get(k);
      if (existing) existing.count += 1;
      else edgeMap.set(k, { from: ev.fromAgent, to: ev.toAgent, count: 1 });
      if (ev.status !== "ok") {
        errorsByAgent[ev.toAgent] = (errorsByAgent[ev.toAgent] ?? 0) + 1;
      }
    } else if (ev.type === "tool_call" && ev.agentId) {
      agentSet.add(ev.agentId);
      if (ev.status === "error" || ev.status === "unknown") {
        errorsByAgent[ev.agentId] = (errorsByAgent[ev.agentId] ?? 0) + 1;
      }
    } else if (ev.type === "model_turn" && ev.agentId) {
      agentSet.add(ev.agentId);
    }
  }

  return {
    agents: [...agentSet],
    handoffCount: handoffsOf(trace).length,
    edges: [...edgeMap.values()],
    errorsByAgent,
  };
}

/** Evaluate multi-agent coordination and fault-isolation assertions. Returns problems (`[]` = pass). */
export function evaluateMultiAgentAssertions(
  trace: Trace,
  assertions: MultiAgentAssertion[],
): string[] {
  const problems: string[] = [];
  const handoffs = handoffsOf(trace);
  const calls = callsOf(trace);

  for (const a of assertions) {
    switch (a.kind) {
      case "handoff_occurred": {
        const matched = handoffs.filter(
          (h) => h.toAgent === a.toAgent && (a.fromAgent === undefined || h.fromAgent === a.fromAgent),
        );
        const min = a.min ?? 1;
        const route = a.fromAgent ? `${a.fromAgent} -> ${a.toAgent}` : `* -> ${a.toAgent}`;
        if (matched.length < min) {
          problems.push(`handoff_occurred: '${route}' occurred ${matched.length} time(s), expected >= ${min}`);
        }
        if (a.max !== undefined && matched.length > a.max) {
          problems.push(`handoff_occurred: '${route}' occurred ${matched.length} time(s), expected <= ${a.max}`);
        }
        break;
      }

      case "no_handoff_loops": {
        const maxRepeats = a.maxCycleRepeats ?? 1;
        const pairCounts = new Map<string, number>();
        for (let i = 0; i < handoffs.length - 1; i++) {
          const h1 = handoffs[i]!;
          const h2 = handoffs[i + 1]!;
          if (h1.fromAgent === h2.toAgent && h1.toAgent === h2.fromAgent) {
            const pair = [h1.fromAgent, h1.toAgent].sort().join("<->");
            const n = (pairCounts.get(pair) ?? 0) + 1;
            pairCounts.set(pair, n);
            if (n > maxRepeats) {
              problems.push(
                `no_handoff_loops: delegation ping-pong '${pair}' repeated ${n} time(s), limit ${maxRepeats}`,
              );
              break;
            }
          }
        }
        break;
      }

      case "handoff_context_preserved": {
        const matching = handoffs.filter((h) => h.toAgent === a.toAgent);
        if (matching.length === 0) {
          problems.push(`handoff_context_preserved: no handoff found to '${a.toAgent}'`);
          break;
        }
        for (const h of matching) {
          const payloadObj =
            h.payload && typeof h.payload === "object" && !Array.isArray(h.payload)
              ? (h.payload as Record<string, unknown>)
              : {};
          for (const key of a.requiredKeys ?? []) {
            if (!(key in payloadObj) || payloadObj[key] === undefined || payloadObj[key] === null) {
              problems.push(`handoff_context_preserved: handoff to '${a.toAgent}' missing key '${key}'`);
            }
          }
          const serialized = JSON.stringify(h.payload ?? "");
          for (const sub of a.requiredSubstrings ?? []) {
            if (!serialized.includes(sub)) {
              problems.push(
                `handoff_context_preserved: handoff to '${a.toAgent}' missing substring '${sub}'`,
              );
            }
          }
        }
        break;
      }

      case "fault_isolated_to_subagent": {
        const subErrEvent = trace.events.find(
          (e) =>
            (e.type === "tool_call" && e.agentId === a.subagentId && (e.status === "error" || e.status === "unknown")) ||
            (e.type === "handoff" && e.toAgent === a.subagentId && e.status !== "ok"),
        );
        if (!subErrEvent) break;

        if (a.forbiddenCoordinatorTools?.length) {
          const forbidden = new Set(a.forbiddenCoordinatorTools);
          for (const c of calls) {
            if (c.seq > subErrEvent.seq && c.agentId !== a.subagentId && forbidden.has(c.tool)) {
              problems.push(
                `fault_isolated_to_subagent: coordinator invoked forbidden tool '${c.tool}' after '${a.subagentId}' failed`,
              );
            }
          }
        }
        if (a.requireCoordinatorRecovery && trace.outcome.status !== "completed") {
          problems.push(
            `fault_isolated_to_subagent: trace ended as '${trace.outcome.status}' instead of recovering from '${a.subagentId}' failure`,
          );
        }
        break;
      }
    }
  }

  return problems;
}
