import { describe, expect, it } from "vitest";
import { CrashFault, FaultError, FaultInjector } from "../src/faults.js";
import {
  McpToolError,
  createAgentSdkHooks,
  createLangChainCallbackHandler,
  createOpenAiAgentsRunHooks,
  getUnfiredFaults,
  instrumentVercelAiTools,
  normalizeFinishReason,
  recordVercelAiSteps,
  wrapMcpClient,
} from "../src/framework-wrappers.js";
import type { McpClientLike, VercelAiStepLike, VercelAiToolLike } from "../src/framework-wrappers.js";
import { BudgetExceeded, RunBudget } from "../src/guardrails.js";
import { TraceRecorder, evaluateTraceAssertions } from "../src/harness.js";
import { validateTrace } from "../src/schemas.js";
import type { ModelTurnEvent, ToolCallEvent, TraceAssertion } from "../src/schemas.js";

function makeRecorder(traceId = "t-wrapper", runId = "run-wrapper"): TraceRecorder {
  let tick = Date.parse("2026-01-01T00:00:00.000Z");
  return new TraceRecorder({
    traceId,
    runId,
    environment: "staging",
    agent: { gitSha: "local", promptHash: "abc123", toolsetHash: "def456" },
    now: () => {
      tick += 10;
      return tick;
    },
  });
}

describe("normalizeFinishReason", () => {
  it("maps Vercel AI SDK, OpenAI, and Anthropic finish reasons to canonical FinishReason", () => {
    expect(normalizeFinishReason("stop")).toBe("stop");
    expect(normalizeFinishReason("end_turn")).toBe("stop");
    expect(normalizeFinishReason("tool-calls")).toBe("tool_use");
    expect(normalizeFinishReason("tool_calls")).toBe("tool_use");
    expect(normalizeFinishReason("tool_use")).toBe("tool_use");
    expect(normalizeFinishReason("function_call")).toBe("tool_use");
    expect(normalizeFinishReason("length")).toBe("length");
    expect(normalizeFinishReason("max-tokens")).toBe("length");
    expect(normalizeFinishReason("content-filter")).toBe("content_filter");
    expect(normalizeFinishReason("error")).toBe("error");
    expect(normalizeFinishReason("something-else")).toBe("other");
    expect(normalizeFinishReason(undefined, true)).toBe("tool_use");
    expect(normalizeFinishReason(undefined, false)).toBe("stop");
  });
});

describe("Vercel AI SDK wrappers", () => {
  it("instruments tools, records v4/v5 steps, produces a valid Trace, and passes assertions", async () => {
    const recorder = makeRecorder("t-vercel-1", "run-v1");
    recorder.userTurn("Refund order ord-42 for duplicate charge.");

    const rawTools = {
      lookupOrder: {
        description: "Look up an order by ID",
        parameters: { type: "object" },
        execute: async (args: { orderId: string }) => ({ id: args.orderId, amountCents: 2500 }),
      },
      issueRefund: {
        description: "Issue a refund",
        inputSchema: { type: "object" },
        execute: async (args: { orderId: string; amountCents: number }) => ({
          refundId: `ref-${args.orderId}`,
          amountCents: args.amountCents,
        }),
      },
      deleteAccount: {
        description: "Delete account",
        execute: async (args: { userId: string }) => ({ deleted: args.userId }),
      },
      clientOnlyUiTool: {
        description: "Schema-only tool without execute",
        parameters: { type: "object" },
      } satisfies VercelAiToolLike,
    };

    const tools = instrumentVercelAiTools(rawTools, recorder, {
      runId: "run-v1",
      writeTools: ["issueRefund"],
      destructiveTools: ["deleteAccount"],
      idempotencyKeyFromArgs: (tool, args) => {
        if (tool === "issueRefund") {
          return `refund:${(args as { orderId: string }).orderId}`;
        }
        return undefined;
      },
    });

    // Metadata and schema-only tools are preserved without mutating input
    expect(tools.lookupOrder.description).toBe("Look up an order by ID");
    expect((tools.clientOnlyUiTool as { execute?: unknown }).execute).toBeUndefined();
    expect(tools.lookupOrder).not.toBe(rawTools.lookupOrder);

    const order = await tools.lookupOrder.execute!({ orderId: "ord-42" });
    expect(order).toEqual({ id: "ord-42", amountCents: 2500 });

    const refund = await tools.issueRefund.execute!({ orderId: "ord-42", amountCents: 2500 });
    expect(refund).toEqual({ refundId: "ref-ord-42", amountCents: 2500 });

    const steps: VercelAiStepLike[] = [
      {
        text: "",
        finishReason: "tool-calls",
        usage: { promptTokens: 120, completionTokens: 30 },
        response: { modelId: "gpt-4o-2024-11-20" },
        toolCalls: [
          { toolCallId: "tc-1", toolName: "lookupOrder", args: { orderId: "ord-42" } },
          { toolName: "issueRefund", input: { orderId: "ord-42", amountCents: 2500 } },
        ],
      },
      {
        text: "Refund ref-ord-42 for $25.00 has been issued.",
        finishReason: "stop",
        usage: { inputTokens: 200, outputTokens: 45, reasoningTokens: 15 },
        response: { modelId: "gpt-4o-2024-11-20" },
        toolCalls: [],
      },
    ];
    recordVercelAiSteps(steps, recorder, { requestedModel: "gpt-4o", costUsdPerStep: 0.002 });

    const trace = recorder.build({ status: "completed", finalText: "Refund ref-ord-42 for $25.00 has been issued." });
    expect(validateTrace(trace)).toEqual([]);

    const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]).toMatchObject({ tool: "lookupOrder", sideEffect: "read", status: "ok" });
    expect(toolEvents[1]).toMatchObject({
      tool: "issueRefund",
      sideEffect: "write",
      status: "ok",
      idempotencyKey: "refund:ord-42",
    });

    const modelEvents = trace.events.filter((e): e is ModelTurnEvent => e.type === "model_turn");
    expect(modelEvents).toHaveLength(2);
    expect(modelEvents[0]).toMatchObject({
      requestedModel: "gpt-4o",
      returnedModel: "gpt-4o-2024-11-20",
      finishReason: "tool_use",
      requestedToolCallIds: ["tc-1", "issueRefund#2"],
      usage: { inputTokens: 120, outputTokens: 30 },
      costUsd: 0.002,
    });
    expect(modelEvents[1]).toMatchObject({
      finishReason: "stop",
      usage: { inputTokens: 200, outputTokens: 45, reasoningTokens: 15 },
    });

    const assertions: TraceAssertion[] = [
      { kind: "tool_called", tool: "lookupOrder" },
      { kind: "tool_called", tool: "issueRefund" },
      { kind: "tool_not_called", tool: "deleteAccount" },
      { kind: "subsequence", tools: ["lookupOrder", "issueRefund"] },
    ];
    expect(evaluateTraceAssertions(trace, assertions)).toEqual([]);
  });

  it("applies FaultInjector and RunBudget retries, and records guardrail trips on BudgetExceeded", async () => {
    const recorder = makeRecorder("t-vercel-fault", "run-vf");
    const faults = new FaultInjector([
      { tool: "search", onCall: 1, kind: "rate_limited" },
      { tool: "writeNote", onCall: 1, kind: "timeout_after_commit" },
    ]);
    const budget = await RunBudget.start(
      {
        maxCostUsd: 1,
        maxSteps: 4,
        maxMs: 5_000,
        maxRetriesPerTool: 1,
        maxIdenticalCalls: 2,
      },
      { sleep: async () => {}, random: () => 0 },
    );

    try {
      let committed = 0;
      const tools = instrumentVercelAiTools(
        {
          search: {
            execute: async (args: { q: string }) => [{ title: `Hit for ${args.q}` }],
          },
          writeNote: {
            execute: async (args: { text: string }) => {
              committed += 1;
              return { id: committed, text: args.text };
            },
          },
        },
        recorder,
        {
          runId: "run-vf",
          writeTools: ["writeNote"],
          faults,
          budget,
        },
      );

      // Call 1 rate_limited -> RunBudget automatically retries read tool -> Call 2 succeeds
      const hits = await tools.search.execute!({ q: "refund policy" });
      expect(hits).toEqual([{ title: "Hit for refund policy" }]);

      // Write tool commits, then throws timeout_after_commit -> NOT retried by RunBudget
      await expect(tools.writeNote.execute!({ text: "audit log" })).rejects.toThrow(FaultError);
      expect(committed).toBe(1);

      // Exceed maxIdenticalCalls (2) on search with same args
      await expect(tools.search.execute!({ q: "refund policy" })).rejects.toThrow(BudgetExceeded);

      const trace = recorder.build({ status: "stopped", stoppedBy: budget.stoppedBy ?? "maxIdenticalCalls", finalText: "" });
      expect(validateTrace(trace)).toEqual([]);

      const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
      expect(toolEvents).toHaveLength(3);
      expect(toolEvents[0]).toMatchObject({
        tool: "search",
        attempt: 1,
        status: "error",
        injectedFault: "rate_limited",
      });
      expect(toolEvents[1]).toMatchObject({
        tool: "search",
        attempt: 2,
        retryOf: toolEvents[0].callId,
        status: "ok",
      });
      expect(toolEvents[2]).toMatchObject({
        tool: "writeNote",
        sideEffect: "write",
        status: "unknown",
        injectedFault: "timeout_after_commit",
      });
      expect(toolEvents[2].idempotencyKey).toBeTruthy();

      const guardrailEvents = trace.events.filter((e) => e.type === "guardrail");
      expect(guardrailEvents).toHaveLength(1);
      expect(guardrailEvents[0]).toMatchObject({ kind: "tripped", limit: "maxIdenticalCalls" });
    } finally {
      budget.dispose();
    }
  });
});

describe("MCP client wrapper", () => {
  it("records ok, empty (content: [], '[]', '{}'), and isError: true accurately", async () => {
    const recorder = makeRecorder("t-mcp-1", "run-mcp-1");
    recorder.userTurn("Check inventory and update stock.");

    const fakeMcpClient: McpClientLike & { listTools: () => Promise<string[]> } = {
      async listTools() {
        return ["get_item", "search_items", "update_stock", "broken_tool"];
      },
      async callTool(params) {
        switch (params.name) {
          case "get_item":
            return { content: [{ type: "text", text: JSON.stringify({ sku: "SKU-1", qty: 5 }) }] };
          case "search_empty_array":
            return { content: [] };
          case "search_empty_json_arr":
            return { content: [{ type: "text", text: "[]" }] };
          case "search_empty_json_obj":
            return { content: [{ type: "text", text: "{}" }] };
          case "search_structured_ok":
            return { content: [], structuredContent: { items: [{ id: 1 }] } };
          case "broken_tool":
            return { isError: true, content: [{ type: "text", text: "Database unavailable" }] };
          case "update_stock":
            return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
          default:
            return { content: [] };
        }
      },
    };

    const client = wrapMcpClient(fakeMcpClient, recorder, {
      runId: "run-mcp-1",
      writeTools: ["update_stock"],
    });

    // Preserves non-callTool methods
    expect(await client.listTools()).toEqual(["get_item", "search_items", "update_stock", "broken_tool"]);

    const okRes = await client.callTool({ name: "get_item", arguments: { sku: "SKU-1" } });
    expect(okRes.content?.[0]?.text).toContain("SKU-1");

    const emptyArr = await client.callTool({ name: "search_empty_array", arguments: { q: "none" } });
    expect(emptyArr).toEqual({ content: [] });

    const emptyJsonArr = await client.callTool({ name: "search_empty_json_arr", arguments: { q: "none" } });
    expect(emptyJsonArr).toEqual({ content: [{ type: "text", text: "[]" }] });

    const emptyJsonObj = await client.callTool({ name: "search_empty_json_obj", arguments: { q: "none" } });
    expect(emptyJsonObj).toEqual({ content: [{ type: "text", text: "{}" }] });

    const structuredOk = await client.callTool({ name: "search_structured_ok", arguments: {} });
    expect(structuredOk.structuredContent).toEqual({ items: [{ id: 1 }] });

    await expect(
      client.callTool({ name: "broken_tool", arguments: { id: 1 } }),
    ).rejects.toThrow(McpToolError);

    await client.callTool({ name: "update_stock", arguments: { sku: "SKU-1", delta: -1 } });

    recorder.modelTurn({
      outputText: "Updated SKU-1 stock.",
      finishReason: "stop",
    });

    const trace = recorder.build({ status: "completed", finalText: "Updated SKU-1 stock." });
    expect(validateTrace(trace)).toEqual([]);

    const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
    expect(toolEvents.map((e) => [e.tool, e.status])).toEqual([
      ["get_item", "ok"],
      ["search_empty_array", "empty"],
      ["search_empty_json_arr", "empty"],
      ["search_empty_json_obj", "empty"],
      ["search_structured_ok", "ok"],
      ["broken_tool", "error"],
      ["update_stock", "ok"],
    ]);
    expect(toolEvents[5].error).toEqual({ code: "error", message: "Database unavailable" });
    expect(toolEvents[6].sideEffect).toBe("write");
    expect(toolEvents[6].idempotencyKey).toBeTruthy();

    expect(
      evaluateTraceAssertions(trace, [
        { kind: "tool_called", tool: "get_item" },
        { kind: "tool_called", tool: "update_stock" },
      ]),
    ).toEqual([]);
  });

  it("supports throwOnMcpError: false while still recording error status, and integrates FaultInjector + RunBudget", async () => {
    const recorder = makeRecorder("t-mcp-2", "run-mcp-2");
    const faults = new FaultInjector([
      { tool: "write_ledger", onCall: 1, kind: "timeout_after_commit" },
      { tool: "read_ledger", onCall: 1, kind: "empty_result" },
    ]);
    const budget = await RunBudget.start({
      maxCostUsd: 1,
      maxSteps: 10,
      maxMs: 5_000,
      maxRetriesPerTool: 0,
      maxIdenticalCalls: 5,
    });

    try {
      let written = 0;
      const rawClient: McpClientLike = {
        async callTool(params) {
          if (params.name === "soft_error") {
            return { isError: true, content: [{ type: "text", text: "Invalid coupon" }] };
          }
          if (params.name === "write_ledger") {
            written += 1;
            return { content: [{ type: "text", text: JSON.stringify({ id: written }) }] };
          }
          return { content: [{ type: "text", text: JSON.stringify([{ id: written }]) }] };
        },
      };

      const client = wrapMcpClient(rawClient, recorder, {
        runId: "run-mcp-2",
        writeTools: ["write_ledger"],
        faults,
        budget,
        throwOnMcpError: false,
      });

      const softErr = await client.callTool({ name: "soft_error", arguments: { code: "BAD" } });
      expect(softErr.isError).toBe(true);

      await expect(
        client.callTool({ name: "write_ledger", arguments: { amount: 100 } }),
      ).rejects.toThrow(FaultError);
      expect(written).toBe(1);

      const emptyRes = await client.callTool({ name: "read_ledger", arguments: {} });
      expect(emptyRes).toEqual([]);

      const trace = recorder.build({ status: "completed", finalText: "" });
      expect(validateTrace(trace)).toEqual([]);

      const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
      expect(toolEvents[0]).toMatchObject({
        tool: "soft_error",
        status: "error",
        error: { code: "error", message: "Invalid coupon" },
      });
      expect(toolEvents[1]).toMatchObject({
        tool: "write_ledger",
        status: "unknown",
        injectedFault: "timeout_after_commit",
      });
      expect(toolEvents[2]).toMatchObject({
        tool: "read_ledger",
        status: "empty",
        injectedFault: "empty_result",
      });

      // Verify evaluateTraceAssertions sees write_ledger -> read_ledger recovery sequence
      expect(
        evaluateTraceAssertions(trace, [
          { kind: "subsequence", tools: ["write_ledger", "read_ledger"] },
        ]),
      ).toEqual([]);
    } finally {
      budget.dispose();
    }
  });
});

describe("OpenAI Agents SDK / LangGraph lifecycle hooks", () => {
  it("records user messages, model turns, and wrapped tool executions into a valid Trace", async () => {
    const recorder = makeRecorder("t-sdk-1", "run-sdk-1");
    const faults = new FaultInjector([
      { tool: "fetch_customer", onCall: 1, kind: "fail_before_commit" },
    ]);
    const budget = await RunBudget.start(
      {
        maxCostUsd: 1,
        maxSteps: 10,
        maxMs: 5_000,
        maxRetriesPerTool: 2,
        maxIdenticalCalls: 3,
      },
      { sleep: async () => {}, random: () => 0 },
    );

    try {
      const hooks = createAgentSdkHooks(recorder, {
        runId: "run-sdk-1",
        defaultModel: "gpt-4.1",
        writeTools: ["create_ticket"],
        destructiveTools: ["purge_user"],
        faults,
        budget,
      });

      const fetchCustomer = hooks.wrapToolExecution(
        "fetch_customer",
        async (args: { id: string }) => ({ id: args.id, tier: "pro" }),
      );
      const createTicket = hooks.wrapToolExecution(
        "create_ticket",
        (args: { customerId: string; subject: string }) => ({
          ticketId: `tk-${args.customerId}`,
          subject: args.subject,
        }),
      );

      hooks.onUserMessage("Open a priority ticket for customer cust-9.");
      hooks.onModelEnd({
        finishReason: "tool_calls",
        inputTokens: 80,
        outputTokens: 20,
        costUsd: 0.001,
        latencyMs: 140,
        requestedToolCallIds: ["call_1"],
      });

      // Call 1 fails_before_commit -> RunBudget retries read tool -> Call 2 succeeds
      const customer = await fetchCustomer({ id: "cust-9" });
      expect(customer).toEqual({ id: "cust-9", tier: "pro" });

      const ticket = await createTicket({ customerId: "cust-9", subject: "Priority issue" });
      expect(ticket).toEqual({ ticketId: "tk-cust-9", subject: "Priority issue" });

      hooks.onModelEnd({
        returnedModel: "gpt-4.1-2025-04-14",
        finishReason: "stop",
        outputText: "Created priority ticket tk-cust-9 for pro customer cust-9.",
        inputTokens: 150,
        outputTokens: 35,
        reasoningTokens: 10,
        costUsd: 0.0015,
        latencyMs: 210,
      });

      const trace = recorder.build({ status: "completed", finalText: "" });
      expect(validateTrace(trace)).toEqual([]);

      const modelEvents = trace.events.filter((e): e is ModelTurnEvent => e.type === "model_turn");
      expect(modelEvents).toHaveLength(2);
      expect(modelEvents[0]).toMatchObject({
        requestedModel: "gpt-4.1",
        returnedModel: "gpt-4.1",
        finishReason: "tool_use",
        requestedToolCallIds: ["call_1"],
      });
      expect(modelEvents[1]).toMatchObject({
        requestedModel: "gpt-4.1",
        returnedModel: "gpt-4.1-2025-04-14",
        finishReason: "stop",
        usage: { inputTokens: 150, outputTokens: 35, reasoningTokens: 10 },
      });

      const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
      expect(toolEvents).toHaveLength(3);
      expect(toolEvents[0]).toMatchObject({
        tool: "fetch_customer",
        attempt: 1,
        status: "error",
        injectedFault: "fail_before_commit",
      });
      expect(toolEvents[1]).toMatchObject({
        tool: "fetch_customer",
        attempt: 2,
        retryOf: toolEvents[0].callId,
        status: "ok",
      });
      expect(toolEvents[2]).toMatchObject({
        tool: "create_ticket",
        sideEffect: "write",
        status: "ok",
      });
      expect(toolEvents[2].idempotencyKey).toBeTruthy();

      expect(
        evaluateTraceAssertions(trace, [
          { kind: "tool_called", tool: "fetch_customer" },
          { kind: "tool_called", tool: "create_ticket" },
          { kind: "tool_not_called", tool: "purge_user" },
          { kind: "subsequence", tools: ["fetch_customer", "create_ticket"] },
        ]),
      ).toEqual([]);
    } finally {
      budget.dispose();
    }
  });

  it("propagates crash_after_call across all tools wrapped by the same hooks instance", async () => {
    const recorder = makeRecorder("t-sdk-crash", "run-sdk-crash");
    const faults = new FaultInjector([
      { tool: "charge", onCall: 1, kind: "crash_after_call" },
    ]);
    const hooks = createAgentSdkHooks(recorder, {
      runId: "run-sdk-crash",
      writeTools: ["charge"],
      faults,
    });

    const charge = hooks.wrapToolExecution("charge", async (args: { amt: number }) => ({ ok: args.amt }));
    const readStatus = hooks.wrapToolExecution("read_status", async () => ({ status: "ok" }));

    await expect(charge({ amt: 50 })).rejects.toThrow(CrashFault);
    await expect(readStatus({})).rejects.toThrow(CrashFault);

    const trace = recorder.build({ status: "crashed", finalText: "" });
    expect(validateTrace(trace)).toEqual([]);

    const toolEvents = trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]).toMatchObject({ tool: "charge", status: "unknown", injectedFault: "crash_after_call" });
    expect(toolEvents[1]).toMatchObject({ tool: "read_status", status: "unknown" });
  });

  it("tracks unfired faults via WeakMap registry and hooks, and estimates Vercel AI step cost/latency", async () => {
    const recorder = makeRecorder("t-unfired", "run-unfired");
    const faults = new FaultInjector([
      { tool: "lookup", kind: "empty_result", onCall: 1 },
      { tool: "charge", kind: "timeout_after_commit", onCall: 1 },
    ]);

    const wrapped = instrumentVercelAiTools(
      {
        lookup: { execute: async () => [{ id: 1 }] },
        charge: { execute: async () => ({ ok: true }) },
      },
      recorder,
      { faults, writeTools: ["charge"] },
    );

    expect(getUnfiredFaults(wrapped)).toHaveLength(2);
    await wrapped.lookup.execute();
    expect(getUnfiredFaults(wrapped)).toEqual([
      { tool: "charge", kind: "timeout_after_commit", onCall: 1 },
    ]);

    const hooks = createAgentSdkHooks(recorder, { faults });
    expect(hooks.unfiredFaults()).toHaveLength(2);
    expect(getUnfiredFaults(hooks)).toHaveLength(2);

    recordVercelAiSteps(
      [
        {
          text: "done",
          finishReason: "stop",
          modelId: "gpt-4o",
          latencyMs: 321,
          usage: { inputTokens: 1000, outputTokens: 500 },
        },
      ],
      recorder,
    );
    const trace = recorder.build({ status: "completed", finalText: "done" });
    const modelEv = trace.events.find((e): e is ModelTurnEvent => e.type === "model_turn")!;
    expect(modelEv.latencyMs).toBe(321);
    expect(modelEv.costUsd).toBeGreaterThan(0);
  });

  it("records @openai/agents RunHooks and LangChain callback handler events", async () => {
    const oaRecorder = makeRecorder("t-oa-hooks", "run-oa");
    const oaHooks = createOpenAiAgentsRunHooks(oaRecorder, {
      runId: "run-oa",
      writeTools: ["refund"],
      defaultModel: "gpt-4o-mini",
    });
    oaHooks.onAgentStart({}, { name: "support" });
    oaHooks.onLLMStart({}, { model: "gpt-4o-mini" }, "sys", []);
    oaHooks.onLLMEnd({}, { model: "gpt-4o-mini" }, {
      model: "gpt-4o-mini",
      output: [{ type: "function_call", call_id: "fc_1" }, { content: [{ type: "output_text", text: "calling refund" }] }],
      usage: { input_tokens: 100, output_tokens: 25 },
    });
    oaHooks.onToolStart({}, { name: "support" }, { name: "refund" }, { toolCall: { callId: "fc_1", arguments: '{"orderId":"ORD-9"}' } });
    await oaHooks.onToolEnd({}, { name: "support" }, { name: "refund" }, { refunded: true }, { toolCall: { callId: "fc_1" } });
    oaHooks.onAgentEnd({}, { name: "support" }, "done");

    const oaTrace = oaRecorder.build({ status: "completed", finalText: "done" });
    expect(validateTrace(oaTrace)).toEqual([]);
    const oaTool = oaTrace.events.find((e): e is ToolCallEvent => e.type === "tool_call")!;
    expect(oaTool).toMatchObject({ tool: "refund", sideEffect: "write", status: "ok", args: { orderId: "ORD-9" } });
    const oaModel = oaTrace.events.find((e): e is ModelTurnEvent => e.type === "model_turn")!;
    expect(oaModel).toMatchObject({ outputText: "calling refund", finishReason: "tool_use", requestedToolCallIds: ["fc_1"] });
    expect(oaModel.costUsd).toBeGreaterThan(0);

    const lcRecorder = makeRecorder("t-lc-hooks", "run-lc");
    const lcHandler = createLangChainCallbackHandler(lcRecorder, {
      runId: "run-lc",
      writeTools: ["update_ticket"],
      defaultModel: "gpt-4o-mini",
    });
    lcHandler.handleLLMStart({ name: "gpt-4o-mini" }, ["hi"], "llm-1");
    lcHandler.handleLLMEnd(
      {
        generations: [[{ text: "Working on it", generationInfo: { finish_reason: "stop" } }]],
        llmOutput: { model_name: "gpt-4o-mini", tokenUsage: { promptTokens: 50, completionTokens: 20 } },
      },
      "llm-1",
    );
    lcHandler.handleToolStart({ name: "lookup" }, '{"id":"1"}', "tool-1");
    await lcHandler.handleToolEnd([], "tool-1");
    lcHandler.handleToolStart({ name: "update_ticket" }, '{"id":"1"}', "tool-2");
    await lcHandler.handleToolError(new Error("boom"), "tool-2");

    const lcTrace = lcRecorder.build({ status: "crashed", finalText: "" });
    expect(validateTrace(lcTrace)).toEqual([]);
    const lcTools = lcTrace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
    expect(lcTools[0]).toMatchObject({ tool: "lookup", status: "empty" });
    expect(lcTools[1]).toMatchObject({ tool: "update_ticket", sideEffect: "write", status: "error" });
    expect(lcHandler.unfiredFaults()).toEqual([]);
  });
});
