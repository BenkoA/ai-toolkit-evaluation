import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, type Trace, type TraceEvent } from "../src/schemas.js";
import {
  evaluateCitationsGrounded,
  evaluateNoContradictedToolFacts,
  evaluateRagAssertions,
  evaluateRetrievalContains,
} from "../src/rag-assertions.js";

function makeTrace(events: TraceEvent[], finalText: string): Trace {
  return {
    schemaVersion: SCHEMA_VERSION,
    traceId: "tr_rag_001",
    runId: "run_rag_001",
    environment: "ci",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:02.000Z",
    agent: {
      gitSha: "abc1234",
      promptHash: "prompt_v1",
      toolsetHash: "tools_v1",
    },
    redaction: { applied: true, ruleset: "default" },
    events,
    outcome: {
      status: "completed",
      finalText,
    },
  };
}

function toolCall(
  seq: number,
  tool: string,
  result: unknown,
  status: "ok" | "empty" | "error" | "unknown" = "ok",
): TraceEvent {
  return {
    type: "tool_call",
    seq,
    at: "2026-01-01T00:00:01.000Z",
    callId: `call_${seq}`,
    tool,
    sideEffect: "read",
    args: {},
    attempt: 1,
    status,
    result,
    durationMs: 25,
  };
}

function userTurn(seq: number, content: string): TraceEvent {
  return {
    type: "user_turn",
    seq,
    at: "2026-01-01T00:00:00.500Z",
    content,
  };
}

describe("evaluateRetrievalContains", () => {
  it("matches default retrieval-like tools across structured payload shapes", () => {
    const trace = makeTrace(
      [
        toolCall(0, "search_kb", {
          documents: [
            { id: "DOC-101", text: "Refunds are allowed within 30 days." },
          ],
        }),
        toolCall(1, "vector_retrieve", {
          chunks: [
            { chunkId: "CHUNK-7", content: "Original receipt required." },
          ],
        }),
      ],
      "Refunds are allowed within 30 days.",
    );

    const res = evaluateRetrievalContains(trace, {
      expectedIds: ["DOC-101", "CHUNK-7"],
      expectedSubstrings: ["within 30 days", "original receipt"],
    });

    expect(res.passed).toBe(true);
    expect(res.recall).toBe(1);
    expect(res.matchedToolCalls).toBe(2);
    expect(res.missing).toEqual([]);
    expect(res.problems).toEqual([]);
  });

  it("supports array of docs, { results: [...] }, plain objects, and plain strings", () => {
    const arrayTrace = makeTrace(
      [
        toolCall(0, "kb_lookup", [
          { doc_id: "POL-1", body: "Free return shipping." },
        ]),
      ],
      "Done",
    );
    expect(
      evaluateRetrievalContains(arrayTrace, {
        expectedIds: ["POL-1"],
        expectedSubstrings: ["free return shipping"],
      }).passed,
    ).toBe(true);

    const resultsTrace = makeTrace(
      [
        toolCall(0, "rag_index", {
          results: [{ sourceId: "SRC-9", snippet: "Warranty lasts 2 years." }],
        }),
      ],
      "Done",
    );
    expect(
      evaluateRetrievalContains(resultsTrace, {
        expectedIds: ["SRC-9"],
        expectedSubstrings: ["2 years"],
      }).passed,
    ).toBe(true);

    const stringTrace = makeTrace(
      [toolCall(0, "doc_fetch", "DOC-55: Contact support@example.com")],
      "Done",
    );
    expect(
      evaluateRetrievalContains(stringTrace, {
        tool: "doc_fetch",
        expectedIds: ["DOC-55"],
        expectedSubstrings: ["support@example.com"],
      }).passed,
    ).toBe(true);
  });

  it("does not false-positive when an expected ID is only a prefix of another ID", () => {
    const trace = makeTrace(
      [
        toolCall(0, "search_docs", {
          documents: [{ id: "DOC-10", text: "See DOC-10 for details." }],
        }),
      ],
      "See DOC-10.",
    );

    const res = evaluateRetrievalContains(trace, {
      expectedIds: ["DOC-1"],
    });

    expect(res.passed).toBe(false);
    expect(res.recall).toBe(0);
    expect(res.missing).toEqual(["id:DOC-1"]);
  });

  it("enforces minRecall threshold and supports RegExp tool matchers and caseSensitive", () => {
    const trace = makeTrace(
      [
        toolCall(0, "custom_finder", {
          results: [{ id: "A-1", text: "Alpha Policy" }],
        }),
      ],
      "Alpha",
    );

    const partialPass = evaluateRetrievalContains(trace, {
      tool: /^custom_/,
      expectedIds: ["A-1", "A-2"],
      minRecall: 0.5,
    });
    expect(partialPass.passed).toBe(true);
    expect(partialPass.recall).toBe(0.5);
    expect(partialPass.matched).toEqual(["id:A-1"]);
    expect(partialPass.missing).toEqual(["id:A-2"]);

    const strictCaseFail = evaluateRetrievalContains(trace, {
      tool: "custom_finder",
      expectedSubstrings: ["alpha policy"],
      caseSensitive: true,
    });
    expect(strictCaseFail.passed).toBe(false);
  });

  it("fails when no matching retrieval tool call was observed or all errored", () => {
    const noToolTrace = makeTrace([toolCall(0, "send_email", { ok: true })], "Sent");
    const noMatch = evaluateRetrievalContains(noToolTrace, {
      expectedIds: ["DOC-1"],
    });
    expect(noMatch.passed).toBe(false);
    expect(noMatch.matchedToolCalls).toBe(0);
    expect(noMatch.problems[0]).toContain("No tool calls observed");

    const errorTrace = makeTrace(
      [toolCall(0, "search_kb", undefined, "error")],
      "Failed",
    );
    const errored = evaluateRetrievalContains(errorTrace, {
      expectedIds: ["DOC-1"],
    });
    expect(errored.passed).toBe(false);
    expect(errored.matchedToolCalls).toBe(0);
  });
});

describe("evaluateCitationsGrounded", () => {
  it("passes when URLs, bracketed IDs, and entity IDs are grounded in tool results", () => {
    const trace = makeTrace(
      [
        toolCall(0, "search_kb", {
          documents: [
            {
              id: "POL-30",
              url: "https://help.example.com/returns",
              text: "Applies to order ORD-1001 and ticket TICKET-42.",
            },
          ],
        }),
      ],
      "Per [POL-30] (https://help.example.com/returns.), order ORD-1001 under TICKET-42 is eligible.",
    );

    const res = evaluateCitationsGrounded(trace, {
      requireAtLeastOneCitation: true,
    });

    expect(res.passed).toBe(true);
    expect(res.ungroundedCitations).toEqual([]);
    expect(res.groundedCitations).toEqual(
      expect.arrayContaining([
        "https://help.example.com/returns",
        "POL-30",
        "ORD-1001",
        "TICKET-42",
      ]),
    );
  });

  it("flags ungrounded/hallucinated URLs, bracketed IDs, and entity IDs", () => {
    const trace = makeTrace(
      [
        toolCall(0, "lookup_order", {
          orderId: "ORD-1001",
          ref: "REF-123",
        }),
      ],
      "Order ORD-1001 [DOC-999] is covered by REF-12 and https://fake.example.com/policy.",
    );

    const res = evaluateCitationsGrounded(trace);

    expect(res.passed).toBe(false);
    expect(res.groundedCitations).toEqual(["ORD-1001"]);
    // REF-12 must NOT be falsely grounded by REF-123
    expect(res.ungroundedCitations).toEqual(
      expect.arrayContaining([
        "https://fake.example.com/policy",
        "DOC-999",
        "REF-12",
      ]),
    );
  });

  it("respects allowUserTurnFacts (default false for strict tool grounding)", () => {
    const trace = makeTrace(
      [
        userTurn(0, "Please check order ORD-5555 for me."),
        toolCall(1, "search_kb", { documents: [{ id: "POL-1", text: "Standard policy" }] }),
      ],
      "Order ORD-5555 is covered by [POL-1].",
    );

    const strictRes = evaluateCitationsGrounded(trace);
    expect(strictRes.passed).toBe(false);
    expect(strictRes.ungroundedCitations).toEqual(["ORD-5555"]);

    const relaxedRes = evaluateCitationsGrounded(trace, {
      allowUserTurnFacts: true,
    });
    expect(relaxedRes.passed).toBe(true);
    expect(relaxedRes.ungroundedCitations).toEqual([]);
  });

  it("supports custom citationPatterns, ignoreTokens, text override, and requireAtLeastOneCitation", () => {
    const trace = makeTrace(
      [toolCall(0, "kb_lookup", { code: "CASE#7788" })],
      "No citations here.",
    );

    const missingCitation = evaluateCitationsGrounded(trace, {
      requireAtLeastOneCitation: true,
    });
    expect(missingCitation.passed).toBe(false);
    expect(missingCitation.problems[0]).toContain("Expected at least one citation");

    const customRes = evaluateCitationsGrounded(trace, {
      text: "Tracked as CASE#7788 and [NOTE]. Also CASE#9999.",
      citationPatterns: [/CASE#\d+/], // intentionally non-global to test safe cloning
      ignoreTokens: ["NOTE"],
    });
    expect(customRes.passed).toBe(false);
    expect(customRes.groundedCitations).toEqual(["CASE#7788"]);
    expect(customRes.ungroundedCitations).toEqual(["CASE#9999"]);
  });
});

describe("evaluateNoContradictedToolFacts", () => {
  it("passes when finalText agrees with latest ok tool call values", () => {
    const trace = makeTrace(
      [
        toolCall(0, "get_order", {
          orderId: "ORD-1001",
          status: "pending",
          amountUsd: 10.0,
          currency: "USD",
        }),
        toolCall(1, "get_order", {
          orderId: "ORD-1001",
          status: "shipped",
          amountUsd: 59.9,
          currency: "USD",
        }),
        // A later failed call should not override the latest ok call
        toolCall(2, "get_order", undefined, "error"),
      ],
      "Order ORD-1001 is shipped. Your total is $59.90 USD.",
    );

    const res = evaluateNoContradictedToolFacts(trace, {
      tool: "get_order",
      requireMention: true,
      fields: [
        { field: "orderId" },
        { field: "status" },
        { field: "amountUsd" },
        { field: "currency" },
      ],
    });

    expect(res.passed).toBe(true);
    expect(res.problems).toEqual([]);
    expect(res.checkedFields?.every((f) => f.mentioned && !f.contradicted)).toBe(
      true,
    );
  });

  it("flags contradicted currency amounts, statuses, currencies, and order IDs", () => {
    const trace = makeTrace(
      [
        toolCall(0, "get_order", {
          orderId: "ORD-1001",
          status: "shipped",
          amountUsd: 59.9,
          currency: "USD",
        }),
      ],
      "Order ORD-9999 was cancelled and refunded $99.00 EUR.",
    );

    const res = evaluateNoContradictedToolFacts(trace, {
      tool: "get_order",
      fields: [
        { field: "orderId" },
        { field: "status" },
        { field: "amountUsd" },
        { field: "currency" },
      ],
    });

    expect(res.passed).toBe(false);
    expect(res.problems).toHaveLength(4);
    expect(res.checkedFields?.every((f) => f.contradicted)).toBe(true);
  });

  it("respects numericTolerance and allows omitting unmentioned facts when requireMention is false", () => {
    const trace = makeTrace(
      [
        toolCall(0, "get_quote", {
          amountUsd: 59.904,
          status: "approved",
          eligible: true,
        }),
      ],
      "Your quoted total is $59.90.",
    );

    const res = evaluateNoContradictedToolFacts(trace, {
      tool: "get_quote",
      fields: [
        { field: "amountUsd", numericTolerance: 0.01, requireMention: true },
        { field: "status" }, // omitted, allowed because requireMention defaults to false
        { field: "eligible" },
      ],
    });

    expect(res.passed).toBe(true);
  });

  it("flags boolean contradictions, nested fields, and missing tool calls or fields", () => {
    const boolTrace = makeTrace(
      [
        toolCall(0, "check_eligibility", {
          data: { eligible: false },
        }),
      ],
      "Good news: eligible is true for your account.",
    );

    const boolRes = evaluateNoContradictedToolFacts(boolTrace, {
      tool: "check_eligibility",
      fields: [{ field: "eligible" }],
    });
    expect(boolRes.passed).toBe(false);
    expect(boolRes.checkedFields?.[0]?.contradicted).toBe(true);

    const missingToolRes = evaluateNoContradictedToolFacts(boolTrace, {
      tool: "nonexistent_tool",
      fields: [{ field: "status" }],
    });
    expect(missingToolRes.passed).toBe(false);
    expect(missingToolRes.problems[0]).toContain("No successful");

    const missingFieldRes = evaluateNoContradictedToolFacts(boolTrace, {
      tool: "check_eligibility",
      fields: [{ field: "doesNotExist" }],
    });
    expect(missingFieldRes.passed).toBe(false);
    expect(missingFieldRes.problems[0]).toContain("was not found");
  });
});

describe("evaluateRagAssertions", () => {
  it("aggregates results and problems across all assertion kinds", () => {
    const trace = makeTrace(
      [
        toolCall(0, "search_kb", {
          documents: [{ id: "POL-30", text: "30-day return window" }],
        }),
        toolCall(1, "get_order", {
          orderId: "ORD-1001",
          amountUsd: 59.9,
          status: "delivered",
        }),
      ],
      "Order ORD-1001 is delivered ($59.90) and eligible under [POL-30].",
    );

    const passingSuite = evaluateRagAssertions(trace, [
      {
        kind: "retrieval_contains",
        expectedIds: ["POL-30"],
        expectedSubstrings: ["30-day return"],
      },
      {
        kind: "citations_grounded_in_trace",
        requireAtLeastOneCitation: true,
      },
      {
        kind: "no_contradicted_tool_facts",
        tool: "get_order",
        requireMention: true,
        fields: [
          { field: "orderId" },
          { field: "amountUsd" },
          { field: "status" },
        ],
      },
    ]);

    expect(passingSuite.passed).toBe(true);
    expect(passingSuite.results).toHaveLength(3);
    expect(passingSuite.problems).toEqual([]);

    const failingSuite = evaluateRagAssertions(trace, [
      {
        kind: "retrieval_contains",
        expectedIds: ["POL-999"],
      },
      {
        kind: "citations_grounded_in_trace",
        text: "See [DOC-HALLUCINATED].",
      },
      {
        kind: "no_contradicted_tool_facts",
        tool: "get_order",
        text: "Refunded $120.00.",
        fields: [{ field: "amountUsd" }],
      },
    ]);

    expect(failingSuite.passed).toBe(false);
    expect(failingSuite.results.filter((r) => !r.passed)).toHaveLength(3);
    expect(failingSuite.problems.length).toBeGreaterThanOrEqual(3);
  });

  it("excludes error/unknown tool calls, enforces URL boundaries, deduplicates currency, and parses EU comma decimals", () => {
    const trace = makeTrace(
      [
        {
          seq: 0,
          at: "2026-01-01T00:00:00.100Z",
          type: "tool_call",
          callId: "c_err",
          tool: "search_kb",
          sideEffect: "read",
          args: { q: "bad" },
          attempt: 1,
          status: "error",
          result: { docId: "DOC-ERR", url: "https://a.com/err" },
          durationMs: 10,
        },
        {
          seq: 1,
          at: "2026-01-01T00:00:00.200Z",
          type: "tool_call",
          callId: "c_unk",
          tool: "search_kb",
          sideEffect: "read",
          args: { q: "unk" },
          attempt: 1,
          status: "unknown",
          result: { docId: "DOC-UNK", url: "https://a.com/unk" },
          durationMs: 10,
        },
        {
          seq: 2,
          at: "2026-01-01T00:00:00.300Z",
          type: "tool_call",
          callId: "c_ok",
          tool: "search_kb",
          sideEffect: "read",
          args: { q: "ok" },
          attempt: 1,
          status: "ok",
          result: { url: "https://a.com/doc2", total: 50, totalEur: 49.99 },
          durationMs: 10,
        },
      ],
      "See https://a.com/doc and [DOC-ERR] and [DOC-UNK].",
    );

    const citeRes = evaluateCitationsGrounded(trace);
    expect(citeRes.passed).toBe(false);
    expect(citeRes.ungroundedCitations).toEqual(
      expect.arrayContaining(["https://a.com/doc", "DOC-ERR", "DOC-UNK"]),
    );

    const usdRes = evaluateNoContradictedToolFacts(trace, {
      tool: "search_kb",
      text: "The refund is $50 USD.",
      fields: [{ field: "total" }],
    });
    expect(usdRes.passed).toBe(true);

    const euRes = evaluateNoContradictedToolFacts(trace, {
      tool: "search_kb",
      text: "Der Betrag ist 49,99 €.",
      fields: [{ field: "totalEur" }],
    });
    expect(euRes.passed).toBe(true);

    const euBad = evaluateNoContradictedToolFacts(trace, {
      tool: "search_kb",
      text: "Der Betrag ist 59,99 €.",
      fields: [{ field: "totalEur" }],
    });
    expect(euBad.passed).toBe(false);
  });
});
