import { describe, expect, it } from "vitest";
import { createFetchBridge, startLocalProviderProxy } from "../src/provider-proxy.js";
import { RunBudget } from "../src/guardrails.js";
import { TraceRecorder } from "../src/harness.js";
import { LlmCassette } from "../src/llm-replay.js";
import type { ModelTurnEvent } from "../src/schemas.js";

function makeRecorder() {
  return new TraceRecorder({
    traceId: "tr-proxy",
    runId: "run-proxy",
    environment: "ci",
    agent: { gitSha: "a", promptHash: "p", toolsetHash: "t" },
  });
}

describe("createFetchBridge", () => {
  it("intercepts OpenAI chat/completions, responses (with hostedToolCalls), Anthropic messages, and Gemini generateContent", async () => {
    const rec = makeRecorder();
    const baseFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "gpt-4o-mini",
            choices: [{ message: { role: "assistant", content: "openai chat" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/responses")) {
        return new Response(
          JSON.stringify({
            model: "gpt-4o",
            output_text: "openai resp",
            output: [{ type: "web_search_call", id: "ws_1" }],
            usage: { input_tokens: 15, output_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/messages")) {
        return new Response(
          JSON.stringify({
            model: "claude-3-5-haiku",
            stop_reason: "end_turn",
            content: [
              { type: "server_tool_use", id: "st_1", name: "web_search" },
              { type: "text", text: "anthropic ok" },
            ],
            usage: { input_tokens: 12, output_tokens: 6 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(":generateContent")) {
        return new Response(
          JSON.stringify({
            modelVersion: "gemini-2.0-flash",
            candidates: [
              {
                content: { parts: [{ text: "gemini ok" }] },
                finishReason: "STOP",
                groundingMetadata: { webSearchQueries: ["refund policy"] },
              },
            ],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("passthrough", { status: 200 });
    };

    const budget = await RunBudget.start({
      maxSteps: 10,
      maxCostUsd: 1,
      maxMs: 30_000,
      maxRetriesPerTool: 2,
      maxIdenticalCalls: 3,
    });
    const bridge = createFetchBridge({ recorder: rec, baseFetch, budget });

    // Non-POST and non-JSON passthrough
    const getRes = await bridge.fetch("https://api.openai.com/v1/models", { method: "GET" });
    expect(await getRes.text()).toBe("passthrough");
    const badJsonRes = await bridge.fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(200);

    await bridge.fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    await bridge.fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", input: "search refunds" }),
    });
    await bridge.fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-3-5-haiku",
        system: "be helpful",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    await bridge.fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-2.0-flash",
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      }),
    });

    const stats = bridge.stats();
    expect(stats.totalRequests).toBe(4);
    expect(stats.liveRequests).toBe(4);
    expect(stats.replayedRequests).toBe(0);

    const trace = rec.build({ status: "completed", finalText: "done" });
    const turns = trace.events.filter((e): e is ModelTurnEvent => e.type === "model_turn");
    expect(turns).toHaveLength(4);
    expect(turns[0]?.outputText).toBe("openai chat");
    expect(turns[1]?.hostedToolCalls?.[0]?.tool).toBe("web_search_call");
    expect(turns[2]?.hostedToolCalls?.[0]?.tool).toBe("web_search");
    expect(turns[3]?.hostedToolCalls?.[0]?.tool).toBe("google_search");
  });

  it("serves LlmCassette replay hits for OpenAI, Anthropic, and Gemini and supports install/restore", async () => {
    const rec = makeRecorder();
    let liveCalls = 0;
    const cassette = new LlmCassette({
      mode: "auto",
      autoSave: false,
      transport: async (req) => {
        liveCalls += 1;
        return {
          model: req.model,
          outputText: `replayed:${req.model}`,
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    });

    const bridge = createFetchBridge({ recorder: rec, cassette });
    const prevFetch = globalThis.fetch;
    bridge.install();
    bridge.install(); // idempotent
    expect(globalThis.fetch).not.toBe(prevFetch);

    try {
      // First call records, second hits cassette
      const first = await globalThis.fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "ping" }] }),
      });
      expect(first.headers.get("x-agent-eval-replayed")).toBe("false");
      const second = await globalThis.fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "ping" }] }),
      });
      expect(second.headers.get("x-agent-eval-replayed")).toBe("true");
      expect(liveCalls).toBe(1);

      const anthropic = await globalThis.fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "claude-3-5-haiku", messages: [{ role: "user", content: "ping" }] }),
      });
      const anthropicJson = (await anthropic.json()) as { content: Array<{ text: string }> };
      expect(anthropicJson.content[0]?.text).toBe("replayed:claude-3-5-haiku");

      const gemini = await globalThis.fetch("https://generativelanguage.googleapis.com/v1/models/g:generateContent", {
        method: "POST",
        body: JSON.stringify({ model: "gemini-2.0-flash", contents: [{ role: "user", parts: [{ text: "ping" }] }] }),
      });
      const geminiJson = (await gemini.json()) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
      expect(geminiJson.candidates[0]?.content.parts[0]?.text).toBe("replayed:gemini-2.0-flash");

      expect(bridge.stats().replayedRequests).toBe(1);
      expect(bridge.stats().liveRequests).toBe(3);
    } finally {
      bridge.restore();
      bridge.restore(); // idempotent
    }
    expect(globalThis.fetch).toBe(prevFetch);
  });
});

describe("startLocalProviderProxy", () => {
  it("forwards localhost HTTP requests through bridge and closes cleanly (handles sandbox EPERM gracefully)", async () => {
    const rec = makeRecorder();
    const cassette = new LlmCassette({
      mode: "auto",
      autoSave: false,
      transport: async (req) => ({
        model: req.model,
        outputText: "proxy hello",
        finishReason: "stop",
        usage: { inputTokens: 5, outputTokens: 2 },
      }),
    });

    let proxy: Awaited<ReturnType<typeof startLocalProviderProxy>> | undefined;
    try {
      proxy = await startLocalProviderProxy({
        provider: "openai",
        recorder: rec,
        cassette,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        // Sandbox denied local port binding; nothing left to clean up.
        return;
      }
      throw err;
    }

    try {
      expect(proxy.port).toBeGreaterThan(0);
      const res = await fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
      expect(json.choices[0]?.message.content).toBe("proxy hello");
      expect(proxy.stats().totalRequests).toBe(1);
    } catch (err) {
      const code =
        (err as NodeJS.ErrnoException).code ??
        ((err as { cause?: NodeJS.ErrnoException }).cause?.code);
      if (code === "EPERM" || code === "EACCES") {
        // Sandbox denied connecting to loopback port; still closed cleanly below.
        return;
      }
      throw err;
    } finally {
      await proxy.close();
    }
  });
});
