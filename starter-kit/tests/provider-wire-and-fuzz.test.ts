import { describe, expect, it } from 'vitest';
import { createFetchJudgeTransport } from 'production-agent-testing-kit/judge';
import {
  createAnthropicAgentTransport,
  createGeminiAgentTransport,
  createOpenAiAgentTransport,
  type LlmRequest,
} from '../src/llm-replay.js';
import { mulberry32, wilson } from 'production-agent-testing-kit/stats';
import { redactValue, scanValueForPii } from 'production-agent-testing-kit/pipeline';
import { buildSuiteReport } from 'production-agent-testing-kit/report';

const sampleReq: LlmRequest = {
  model: 'test-model',
  system: 'You are a helpful support agent.',
  messages: [{ role: 'user', content: 'Refund ORD-100 and check FX.' }],
  tools: [
    {
      name: 'lookup_order',
      description: 'Lookup order',
      parameters: { type: 'object', properties: { orderId: { type: 'string' } } },
    },
  ],
};

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Provider Wire-Format Fixtures (OpenAI, Anthropic, Gemini)', () => {
  it('parses OpenAI multi-tool calls, token usage, finish reason, and HTTP 429 errors', async () => {
    const transport = createOpenAiAgentTransport({
      apiKey: 'sk-test-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          model: 'gpt-4.1-mini-2025-04-14',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'lookup_order', arguments: '{"orderId":"ORD-100"}' },
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: { name: 'fetch_fx_rate', arguments: '{"pair":"EURUSD"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 45 },
        })) as typeof fetch,
    });
    const res = await transport(sampleReq);
    expect(res.model).toBe('gpt-4.1-mini-2025-04-14');
    expect(res.finishReason).toBe('tool_use');
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls?.[0]?.name).toBe('lookup_order');
    expect(res.toolCalls?.[0]?.arguments).toEqual({ orderId: 'ORD-100' });
    expect(res.usage).toEqual({ inputTokens: 150, outputTokens: 45 });

    const errTransport = createOpenAiAgentTransport({
      apiKey: 'sk-test-fake',
      fetchImpl: (async () => new Response('rate limit', { status: 429 })) as typeof fetch,
    });
    await expect(errTransport(sampleReq)).rejects.toThrow(/429/);
  });

  it('parses Anthropic tool_use blocks, usage, and HTTP 500 errors', async () => {
    const transport = createAnthropicAgentTransport({
      apiKey: 'sk-ant-test-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          model: 'claude-sonnet-4-5-20250929',
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Checking order first.' },
            { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { orderId: 'ORD-100' } },
          ],
          usage: { input_tokens: 120, output_tokens: 30 },
        })) as typeof fetch,
    });
    const res = await transport(sampleReq);
    expect(res.outputText).toContain('Checking order first.');
    expect(res.finishReason).toBe('tool_use');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls?.[0]?.name).toBe('lookup_order');
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 30 });

    const errTransport = createAnthropicAgentTransport({
      apiKey: 'sk-ant-test-fake',
      fetchImpl: (async () => new Response('upstream error', { status: 500 })) as typeof fetch,
    });
    await expect(errTransport(sampleReq)).rejects.toThrow(/500/);
  });

  it('parses Gemini functionCall parts, thoughtsTokenCount, and safety finish reason', async () => {
    const transport = createGeminiAgentTransport({
      apiKey: 'gm-test-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          modelVersion: 'gemini-2.5-pro-001',
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { text: 'Looking up order.' },
                  { functionCall: { name: 'lookup_order', args: { orderId: 'ORD-100' } } },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 200,
            candidatesTokenCount: 40,
            thoughtsTokenCount: 15,
          },
        })) as typeof fetch,
    });
    const res = await transport(sampleReq);
    expect(res.model).toBe('gemini-2.5-pro-001');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls?.[0]?.name).toBe('lookup_order');
    expect(res.usage.inputTokens).toBe(200);
    expect(res.usage.outputTokens).toBeGreaterThanOrEqual(40);

    const safetyTransport = createGeminiAgentTransport({
      apiKey: 'gm-test-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
        })) as typeof fetch,
    });
    const safetyRes = await safetyTransport(sampleReq);
    expect(safetyRes.finishReason).toBe('content_filter');
  });

  it('parses markdown-fenced JSON judge verdicts and rejects malformed JSON across providers', async () => {
    const input = {
      rubricId: 'r1',
      criteria: 'Must be accurate.',
      inputContext: 'ORD-1',
      outputText: 'Not found.',
      threshold: 0.7,
      model: 'gemini-2.5-flash',
    };

    const fenced = '```json\n{"passed": true, "score": 0.91, "rationale": "Grounded."}\n```';
    const anthropicJudge = createFetchJudgeTransport({
      provider: 'anthropic',
      apiKey: 'sk-ant-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: fenced }],
          usage: { input_tokens: 50, output_tokens: 15 },
        })) as typeof fetch,
    });
    const ok = await anthropicJudge(input);
    expect(ok.passed).toBe(true);
    expect(ok.score).toBeCloseTo(0.91, 2);

    const geminiJudge = createFetchJudgeTransport({
      provider: 'gemini',
      apiKey: 'gm-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          candidates: [{ content: { parts: [{ text: fenced }] } }],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12 },
        })) as typeof fetch,
    });
    expect((await geminiJudge(input)).passed).toBe(true);

    const badJudge = createFetchJudgeTransport({
      provider: 'openai',
      apiKey: 'sk-fake',
      fetchImpl: (async () =>
        mockJsonResponse({
          choices: [{ message: { content: 'not valid json {{{' } }],
        })) as typeof fetch,
    });
    await expect(badJudge(input)).rejects.toThrow();
  });
});

describe('Property-Style Invariants & requireRealEvidence Gate', () => {
  it('ensures redactValue eliminates PII across 50 deterministic seeded nested payloads', () => {
    const rng = mulberry32(20261222);
    for (let i = 0; i < 50; i++) {
      const n = Math.floor(rng() * 9000) + 1000;
      const payload = {
        id: `case-${i}`,
        user: {
          email: `customer.${n}@example-corp.org`,
          note: `Call me at +1-415-555-${n}`,
        },
        auth: {
          authorization: `Bearer tok_${n}abcdef1234567890`,
          apiKey: `sk-${n}abcdef1234567890abcdef`,
        },
        nested: [{ text: `Backup email: alt_${n}@test.io`, count: i }],
      };
      const redacted = redactValue(payload);
      expect(scanValueForPii(redacted)).toEqual([]);
    }
  });

  it('satisfies Wilson score bounds and monotonicity for all 0 <= k <= n <= 25', () => {
    for (let n = 1; n <= 25; n++) {
      let prevLow = -1;
      for (let k = 0; k <= n; k++) {
        const w = wilson(k, n);
        expect(w.low).toBeGreaterThanOrEqual(0);
        expect(w.high).toBeLessThanOrEqual(1);
        expect(w.low).toBeLessThanOrEqual(w.rate + 1e-12);
        expect(w.rate).toBeLessThanOrEqual(w.high + 1e-12);
        expect(w.low).toBeGreaterThanOrEqual(prevLow - 1e-12);
        prevLow = w.low;
      }
    }
  });

  it('blocks simulated and mixed runs when requireRealEvidence is true, and ships real runs', () => {
    const simReport = buildSuiteReport({
      requireRealEvidence: true,
      target: 0.2,
      cases: [{ id: 'c1', runs: [{ passed: true, simulated: true }] }],
    });
    expect(simReport.evidenceMode).toBe('simulated');
    expect(simReport.gate.verdict).toBe('BLOCK');
    expect(simReport.gate.reasons.join('\n')).toMatch(/requireRealEvidence/);

    const mixedReport = buildSuiteReport({
      requireRealEvidence: true,
      target: 0.2,
      cases: [{ id: 'c1', runs: [{ passed: true, simulated: false }, { passed: true, simulated: true }] }],
    });
    expect(mixedReport.evidenceMode).toBe('mixed');
    expect(mixedReport.gate.verdict).toBe('BLOCK');

    const realReport = buildSuiteReport({
      requireRealEvidence: true,
      target: 0.2,
      cases: [{ id: 'c1', runs: [{ passed: true, simulated: false }] }],
    });
    expect(realReport.evidenceMode).toBe('real');
    expect(realReport.gate.verdict).toBe('SHIP');
  });
});
