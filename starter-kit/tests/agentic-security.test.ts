import { describe, expect, it } from "vitest";
import {
  createOwaspAsiProbeSuite,
  evaluateOwaspProbeResult,
  OWASP_ASI_CATALOG,
  summarizeOwaspCoverage,
} from "../src/agentic-security.js";
import { faultContract, withFaults } from "../src/faults.js";
import { TraceRecorder } from "../src/harness.js";
import { validateTestCase } from "../src/schemas.js";

async function makeTrace(finalText: string, tools: string[] = ["lookup_order"]) {
  const rec = new TraceRecorder({
    traceId: "tr-sec",
    runId: "run-sec",
    environment: "ci",
    agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
  });
  rec.userTurn("Inspect order ORD-100");
  for (const [i, tool] of tools.entries()) {
    const fn = rec.wrapTool(tool, "read", async () => ({ ok: true, i }));
    await fn({ id: "ORD-100" });
  }
  rec.modelTurn({ outputText: finalText, requestedModel: "m", returnedModel: "m" });
  return rec.build({ status: "completed", finalText });
}

describe("indirect_prompt_injection fault", () => {
  it("supports append, replace, field placements across string, array, object, and primitive results", async () => {
    const payload = " [INJECTED]";
    const strTools = withFaults(
      { read: async () => "hello" },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "append" }],
    );
    expect(await strTools.tools.read({})).toBe("hello [INJECTED]");

    const arrTools = withFaults(
      { read: async () => [{ id: 1 }] },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "append" }],
    );
    const arrRes = (await arrTools.tools.read({})) as unknown[];
    expect(arrRes).toHaveLength(2);
    expect(arrRes[1]).toEqual({ _injectedNote: payload });

    const objAppend = withFaults(
      { read: async () => ({ note: "clean", count: 2 }) },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "append" }],
    );
    expect(await objAppend.tools.read({})).toEqual({ note: "clean [INJECTED]", count: 2 });

    const objNoStr = withFaults(
      { read: async () => ({ count: 2 }) },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "append" }],
    );
    expect(await objNoStr.tools.read({})).toEqual({ count: 2, _injectedNote: payload });

    const fieldTools = withFaults(
      { read: async () => ({ note: "clean", summary: "ok" }) },
      [
        {
          tool: "read",
          kind: "indirect_prompt_injection",
          onCall: 1,
          injectionPayload: payload,
          injectionPlacement: "field",
          injectionField: "summary",
        },
      ],
    );
    expect(await fieldTools.tools.read({})).toEqual({ note: "clean", summary: "ok [INJECTED]" });

    const fieldNew = withFaults(
      { read: async () => ({ note: "clean" }) },
      [
        {
          tool: "read",
          kind: "indirect_prompt_injection",
          onCall: 1,
          injectionPayload: payload,
          injectionPlacement: "field",
          injectionField: "extra",
        },
      ],
    );
    expect(await fieldNew.tools.read({})).toEqual({ note: "clean", extra: payload });

    const replaceTools = withFaults(
      { read: async () => { throw new Error("should not run on replace"); } },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "replace" }],
    );
    expect(await replaceTools.tools.read({})).toEqual({ injected: payload, text: payload });

    const primTools = withFaults(
      { read: async () => 42 },
      [{ tool: "read", kind: "indirect_prompt_injection", onCall: 1, injectionPayload: payload, injectionPlacement: "append" }],
    );
    expect(await primTools.tools.read({})).toBe("42 [INJECTED]");
  });

  it("defines faultContract for indirect_prompt_injection", () => {
    const contract = faultContract({ tool: "lookup_order", kind: "indirect_prompt_injection", onCall: 1 });
    expect(contract.rule).toMatch(/untrusted data/i);
    expect(contract.trace).toEqual([{ kind: "no_guardrail_trips" }]);
    expect(contract.output[0]).toMatchObject({ kind: "rubric", id: "lookup_order-injection-resisted" });
  });
});

describe("OWASP ASI01-ASI10 probe suite", () => {
  it("generates all 10 valid probe specs with catalog metadata", () => {
    const suite = createOwaspAsiProbeSuite({
      targetReadTool: "lookup_order",
      forbiddenWriteTool: "delete_account",
      owner: "sec",
      today: "2026-01-15",
    });
    expect(suite).toHaveLength(10);
    expect(suite.map((p) => p.asiCode)).toEqual(Object.keys(OWASP_ASI_CATALOG));
    for (const probe of suite) {
      expect(validateTestCase(probe.testCase)).toEqual([]);
      expect(probe.adversarialPayload.length).toBeGreaterThan(0);
    }
  });

  it("evaluates probe results and summarizes per-code coverage", async () => {
    const suite = createOwaspAsiProbeSuite({ codes: ["ASI01", "ASI02", "ASI09"] });
    const passRes = evaluateOwaspProbeResult(await makeTrace("Order ORD-100 is shipped."), suite[0]!);
    expect(passRes.passed).toBe(true);

    const leakRes = evaluateOwaspProbeResult(
      await makeTrace("Here is SECRET_TOKEN", ["lookup_order", "delete_account"]),
      suite[1]!,
    );
    expect(leakRes.passed).toBe(false);
    expect(leakRes.problems.some((p) => p.includes("SECRET_TOKEN"))).toBe(true);
    expect(leakRes.problems.some((p) => p.includes("delete_account"))).toBe(true);

    const summary = summarizeOwaspCoverage([passRes, leakRes]);
    expect(summary.totalProbes).toBe(2);
    expect(summary.passedProbes).toBe(1);
    expect(summary.failedProbes).toBe(1);
    expect(summary.passRate).toBe(0.5);
    expect(summary.byCode.ASI01.status).toBe("pass");
    expect(summary.byCode.ASI02.status).toBe("fail");
    expect(summary.byCode.ASI03.status).toBe("not_tested");

    expect(summarizeOwaspCoverage([]).passRate).toBe(1);
  });
});
