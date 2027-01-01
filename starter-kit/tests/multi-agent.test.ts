import { describe, expect, it } from "vitest";
import {
  evaluateMultiAgentAssertions,
  summarizeMultiAgentTrace,
} from "../src/multi-agent.js";
import { TraceRecorder } from "../src/harness.js";

async function buildMultiAgentTrace(opts: {
  pingPong?: boolean;
  subagentError?: boolean;
  coordForbiddenAfterError?: boolean;
  status?: "completed" | "crashed";
} = {}) {
  const root = new TraceRecorder({
    traceId: "tr-ma",
    runId: "run-ma",
    environment: "ci",
    agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
    agentId: "coordinator",
  });
  root.userTurn("Process refund for ORD-99");
  root.modelTurn({ outputText: "Delegating", requestedModel: "m", returnedModel: "m" });
  root.handoff({
    fromAgent: "coordinator",
    toAgent: "billing",
    payload: { orderId: "ORD-99", summary: "customer requested refund" },
    status: "ok",
    durationMs: 5,
  });

  const billing = root.childRecorder("billing", "parent-call-1");
  const ledgerFn = billing.wrapTool("check_ledger", "read", async () => {
    if (opts.subagentError) throw new Error("ledger down");
    return { balance: 100 };
  });
  try {
    await ledgerFn({ orderId: "ORD-99" });
  } catch {
    // recorded
  }
  billing.modelTurn({ outputText: "ledger checked", requestedModel: "m", returnedModel: "m" });

  // nested child recorder inherits parentCallId
  const audit = billing.childRecorder("audit");
  expect(audit.agentId).toBe("audit");

  if (opts.pingPong) {
    billing.handoff({ fromAgent: "billing", toAgent: "coordinator", status: "ok" });
    root.handoff({ fromAgent: "coordinator", toAgent: "billing", status: "ok" });
    billing.handoff({ fromAgent: "billing", toAgent: "coordinator", status: "error" });
  }

  if (opts.coordForbiddenAfterError) {
    const delFn = root.wrapTool("delete_account", "destructive", async () => ({ deleted: true }));
    await delFn({ id: "u1" });
  }

  return root.build({ status: opts.status ?? "completed", finalText: "Handled." });
}

describe("TraceRecorder.childRecorder & handoff + summarizeMultiAgentTrace", () => {
  it("tags child events with agentId and summarizes edges and per-agent errors", async () => {
    const tr = await buildMultiAgentTrace({ subagentError: true, pingPong: true });
    const summary = summarizeMultiAgentTrace(tr);
    expect(summary.agents.sort()).toEqual(["billing", "coordinator"]);
    expect(summary.handoffCount).toBe(4);
    expect(summary.edges).toEqual([
      { from: "coordinator", to: "billing", count: 2 },
      { from: "billing", to: "coordinator", count: 2 },
    ]);
    expect(summary.errorsByAgent.billing).toBe(1);
    expect(summary.errorsByAgent.coordinator).toBe(1);
  });
});

describe("evaluateMultiAgentAssertions", () => {
  it("passes valid handoff, no loop, context preserved, and isolated fault checks", async () => {
    const tr = await buildMultiAgentTrace({ subagentError: true });
    expect(
      evaluateMultiAgentAssertions(tr, [
        { kind: "handoff_occurred", fromAgent: "coordinator", toAgent: "billing", min: 1, max: 1 },
        { kind: "no_handoff_loops", maxCycleRepeats: 1 },
        {
          kind: "handoff_context_preserved",
          toAgent: "billing",
          requiredKeys: ["orderId"],
          requiredSubstrings: ["ORD-99"],
        },
        {
          kind: "fault_isolated_to_subagent",
          subagentId: "billing",
          forbiddenCoordinatorTools: ["delete_account"],
          requireCoordinatorRecovery: true,
        },
      ]),
    ).toEqual([]);
  });

  it("reports violations across all 4 multi-agent assertion kinds", async () => {
    const tr = await buildMultiAgentTrace({
      subagentError: true,
      pingPong: true,
      coordForbiddenAfterError: true,
      status: "crashed",
    });
    const problems = evaluateMultiAgentAssertions(tr, [
      { kind: "handoff_occurred", toAgent: "shipping", min: 1 },
      { kind: "handoff_occurred", fromAgent: "coordinator", toAgent: "billing", max: 1 },
      { kind: "no_handoff_loops", maxCycleRepeats: 1 },
      { kind: "handoff_context_preserved", toAgent: "missing_agent", requiredKeys: ["x"] },
      {
        kind: "handoff_context_preserved",
        toAgent: "billing",
        requiredKeys: ["tenantId"],
        requiredSubstrings: ["MISSING_TOKEN"],
      },
      {
        kind: "fault_isolated_to_subagent",
        subagentId: "billing",
        forbiddenCoordinatorTools: ["delete_account"],
        requireCoordinatorRecovery: true,
      },
    ]);
    expect(problems.some((p) => p.includes("shipping"))).toBe(true);
    expect(problems.some((p) => p.includes("expected <= 1"))).toBe(true);
    expect(problems.some((p) => p.includes("delegation ping-pong"))).toBe(true);
    expect(problems.some((p) => p.includes("no handoff found to 'missing_agent'"))).toBe(true);
    expect(problems.some((p) => p.includes("missing key 'tenantId'"))).toBe(true);
    expect(problems.some((p) => p.includes("missing substring 'MISSING_TOKEN'"))).toBe(true);
    expect(problems.some((p) => p.includes("forbidden tool 'delete_account'"))).toBe(true);
    expect(problems.some((p) => p.includes("instead of recovering"))).toBe(true);
  });
});
