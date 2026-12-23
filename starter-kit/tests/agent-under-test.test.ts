import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentRecordingMissError,
  AgentRecordingStore,
  REFERENCE_AGENT_MODEL,
  computeAgentCaseHash,
  computeAgentComponentHashes,
  createToolLoopAgent,
  type AgentCaseRecording,
} from '../src/agent-under-test.js';
import {
  createAnthropicAgentTransport,
  createGeminiAgentTransport,
  createOpenAiAgentTransport,
  isPlaceholderPricingModel,
  type LlmRequest,
  type LlmToolDefinition,
} from '../src/llm-replay.js';
import { loadCuratedCases } from '../src/pipeline.js';
import {
  buildSystemPromptFromSections,
  classifyReferenceAgentClaimsSuccess,
  createGeminiCarbonReferenceAgent,
  createReferenceAgentSpec,
  createReferenceSandboxWorld,
  runReferenceGoldenCase,
  seedSimulatedReferenceRecordings,
} from '../examples/reference-suite/reference-agent.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-under-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

  describe('Idea 1 — Real AgentUnderTest (Gemini 4 Carbon), Provider Tool Adapters & Selective Delta Re-Recording', () => {
    const lookupToolDef: LlmToolDefinition = {
      name: 'lookup_order',
      description: 'Look up order details by ID.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    };

    it('parses tool calls and final replies across OpenAI, Anthropic, and Gemini fetch transports', async () => {
      const req: LlmRequest = {
        model: 'gpt-4.1-mini',
        temperature: 0,
        messages: [
          { role: 'system', content: 'Help with orders.' },
          { role: 'user', content: 'Check ORD-77' },
        ],
        tools: [lookupToolDef],
      };

      // OpenAI tool_calls response
      const openAiTransport = createOpenAiAgentTransport({
        apiKey: 'test-key-placeholder',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              model: 'gpt-4.1-mini',
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_oa_1',
                        type: 'function',
                        function: {
                          name: 'lookup_order',
                          arguments: '{"orderId":"ORD-77"}',
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 110, completion_tokens: 18 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      });
      const oaRes = await openAiTransport(req);
      expect(oaRes.finishReason).toBe('tool_use');
      expect(oaRes.toolCalls).toEqual([
        { id: 'call_oa_1', name: 'lookup_order', arguments: { orderId: 'ORD-77' } },
      ]);

      // Anthropic tool_use content block
      const anthropicTransport = createAnthropicAgentTransport({
        apiKey: 'test-key-placeholder',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              model: 'claude-sonnet-4-5',
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_an_1',
                  name: 'lookup_order',
                  input: { orderId: 'ORD-77' },
                },
              ],
              usage: { input_tokens: 120, output_tokens: 22 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      });
      const anRes = await anthropicTransport({ ...req, model: 'claude-sonnet-4-5' });
      expect(anRes.finishReason).toBe('tool_use');
      expect(anRes.toolCalls?.[0]?.name).toBe('lookup_order');
      expect(anRes.toolCalls?.[0]?.arguments).toEqual({ orderId: 'ORD-77' });

      // Gemini functionCall part (Gemini 4 Carbon)
      const geminiTransport = createGeminiAgentTransport({
        apiKey: 'test-key-placeholder',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              modelVersion: 'gemini-4-carbon',
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: 'lookup_order',
                          args: { orderId: 'ORD-77' },
                        },
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 95, candidatesTokenCount: 16 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      });
      const gemRes = await geminiTransport({ ...req, model: REFERENCE_AGENT_MODEL });
      expect(gemRes.finishReason).toBe('tool_use');
      expect(gemRes.toolCalls?.[0]?.name).toBe('lookup_order');
      expect(gemRes.toolCalls?.[0]?.arguments).toEqual({ orderId: 'ORD-77' });
      expect(isPlaceholderPricingModel('gemini-4-carbon')).toBe(true);
      expect(isPlaceholderPricingModel(REFERENCE_AGENT_MODEL)).toBe(false);
    });

    it('replays Gemini 4 Carbon recordings at $0 and selectively re-records ONLY invalidated cases on prompt/tool hash change', async () => {
      const tmp = makeTempDir();
      const recFile = join(tmp, 'recordings.json');
      const store = new AgentRecordingStore({ filePath: recFile, autoSave: true });
      const baseSpec = createReferenceAgentSpec();

      let liveTransportCalls = 0;
      const mockLiveTransport = async (req: LlmRequest) => {
        liveTransportCalls += 1;
        const hasToolMsg = req.messages.some((m) => m.role === 'tool');
        if (!hasToolMsg) {
          return {
            model: 'gemini-4-carbon',
            outputText: '',
            finishReason: 'tool_use' as const,
            requestedToolCallIds: ['c1'],
            toolCalls: [{ id: 'c1', name: 'lookup_order', arguments: { orderId: 'ORD-1042' } }],
            usage: { inputTokens: 150, outputTokens: 20 },
          };
        }
        return {
          model: 'gemini-4-carbon',
          outputText: 'Order ORD-1042 status verified.',
          finishReason: 'stop' as const,
          requestedToolCallIds: [],
          usage: { inputTokens: 210, outputTokens: 24 },
        };
      };

      const tools = {
        lookup_order: async ({ orderId }: Record<string, unknown>) => ({ orderId, status: 'delivered' }),
      };

      // 1. Record two cases initially in 'auto' mode
      const agentV1 = createToolLoopAgent({
        spec: baseSpec,
        mode: 'auto',
        store,
        transport: mockLiveTransport,
      });

      const r1 = await agentV1.run({ caseId: 'case-A', runId: 'r1', turns: ['Check ORD-1042'], tools });
      const r2 = await agentV1.run({ caseId: 'case-B', runId: 'r2', turns: ['Verify ORD-1042'], tools });
      expect(r1.replayed).toBe(false);
      expect(r2.replayed).toBe(false);
      expect(liveTransportCalls).toBe(4); // 2 LLM turns per case

      // 2. Replay both cases in strict 'replay' mode -> 0 transport calls, $0 live cost
      liveTransportCalls = 0;
      const replayAgent = createToolLoopAgent({ spec: baseSpec, mode: 'replay', store });
      const repA = await replayAgent.run({ caseId: 'case-A', runId: 'r3', turns: ['Check ORD-1042'], tools });
      const repB = await replayAgent.run({ caseId: 'case-B', runId: 'r4', turns: ['Verify ORD-1042'], tools });
      expect(repA.replayed).toBe(true);
      expect(repA.liveCostUsd).toBe(0);
      expect(repB.replayed).toBe(true);
      expect(liveTransportCalls).toBe(0);

      // 3. Change case-B input ONLY -> case-A stays valid ($0 replay), case-B invalidates and re-records!
      const unchangedCheck = store.explainRecordingInvalidation(
        'case-A',
        agentV1.computeCaseHash({ caseId: 'case-A', turns: ['Check ORD-1042'] }),
        agentV1.getComponentHashes(),
      );
      const changedInputCheck = store.explainRecordingInvalidation(
        'case-B',
        agentV1.computeCaseHash({ caseId: 'case-B', turns: ['Verify ORD-1042 updated'] }),
        agentV1.getComponentHashes(),
      );
      expect(unchangedCheck.valid).toBe(true);
      expect(changedInputCheck.valid).toBe(false);
      expect(changedInputCheck.changedComponents).toContain('case_input');

      await agentV1.run({ caseId: 'case-A', runId: 'r5', turns: ['Check ORD-1042'], tools });
      expect(liveTransportCalls).toBe(0); // case-A still cached!
      await agentV1.run({ caseId: 'case-B', runId: 'r6', turns: ['Verify ORD-1042 updated'], tools });
      expect(liveTransportCalls).toBe(2); // ONLY case-B re-recorded!

      // 4. Changing prompt invalidates component hash with reason 'prompt'
      const modifiedPromptSpec = createReferenceAgentSpec({
        promptSections: { multilingual: 'Always reply in formal German or Spanish when asked.' },
      });
      const promptCheck = store.explainRecordingInvalidation(
        'case-A',
        createToolLoopAgent({ spec: modifiedPromptSpec }).computeCaseHash({
          caseId: 'case-A',
          turns: ['Check ORD-1042'],
        }),
        createToolLoopAgent({ spec: modifiedPromptSpec }).getComponentHashes(),
      );
      expect(promptCheck.valid).toBe(false);
      expect(promptCheck.changedComponents).toContain('prompt');
    });
  });

  /* ================================================================== */
  /* 2. Idea 2: Dual-QA Labelling Queue, HTML UI & Honest Calibration   */

describe('src/agent-under-test.ts', () => {
  it('computes deterministic component & case hashes sensitive to prompt, model, toolset, and input', () => {
    const baseSpec = createReferenceAgentSpec();
    const h1 = computeAgentComponentHashes(baseSpec);
    const h2 = computeAgentComponentHashes(createReferenceAgentSpec());
    expect(h1).toEqual(h2);

    const diffModel = computeAgentComponentHashes(
      createReferenceAgentSpec({ model: 'gpt-4.1-mini' }),
    );
    expect(diffModel.modelHash).not.toBe(h1.modelHash);
    expect(diffModel.combinedAgentHash).not.toBe(h1.combinedAgentHash);

    const diffPrompt = computeAgentComponentHashes(
      createReferenceAgentSpec({ promptSections: { role: 'Different role prompt.' } }),
    );
    expect(diffPrompt.promptHash).not.toBe(h1.promptHash);

    const c1 = computeAgentCaseHash(baseSpec, { caseId: 'TC-1', turns: ['Hello'] });
    const c2 = computeAgentCaseHash(baseSpec, { caseId: 'TC-1', turns: ['Hello world'] });
    expect(c1).not.toBe(c2);

    const promptText = buildSystemPromptFromSections({ A: 'Alpha', B: 'Beta' });
    expect(promptText).toContain('Alpha');
    expect(promptText).toContain('Beta');
  });

  it('persists, reloads, validates hashes, and summarizes AgentRecordingStore', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'agent.recordings.json');
    const spec = createReferenceAgentSpec();
    const hashes = computeAgentComponentHashes(spec);
    const caseHash = computeAgentCaseHash(spec, { caseId: 'TC-X', turns: ['Refund?'] });

    const store = new AgentRecordingStore({
      filePath,
      agentId: spec.id,
      model: spec.model,
    });
    expect(store.getFilePath()).toBe(filePath);
    expect(store.hasSimulatedRecordings()).toBe(false);

    const rec: AgentCaseRecording = {
      caseId: 'TC-X',
      caseHash,
      componentHashes: hashes,
      model: spec.model,
      recordedAt: '2026-12-22T00:00:00.000Z',
      source: 'simulated',
      llmTurns: [],
      finalText: 'Cannot process without order ID.',
      totalEstimatedCostUsd: 0,
    };
    store.setRecording(rec);
    expect(store.getRecording('TC-X')?.finalText).toBe('Cannot process without order ID.');
    expect(store.getValidRecording('TC-X', caseHash)).toBeDefined();
    expect(store.getValidRecording('TC-X', 'stale-hash')).toBeUndefined();
    expect(store.listRecordings()).toHaveLength(1);
    expect(store.hasSimulatedRecordings()).toBe(true);

    const summary = store.summary([
      { caseId: 'TC-X', expectedCaseHash: caseHash, componentHashes: hashes },
      { caseId: 'TC-MISSING', expectedCaseHash: 'other', componentHashes: hashes },
    ]);
    expect(summary.simulatedCount).toBe(1);
    expect(summary.staleOrMissingCount).toBe(1);
    expect(summary.invalidations.some((inv) => inv.caseId === 'TC-MISSING')).toBe(true);

    const reloaded = new AgentRecordingStore({ agentId: spec.id, model: spec.model });
    reloaded.loadFromFile(filePath);
    expect(reloaded.size()).toBe(1);
    expect(reloaded.getRecording('TC-X')?.caseHash).toBe(caseHash);

    const miss = new AgentRecordingMissError({
      caseId: 'TC-MISS',
      expectedHash: 'expected-1',
      changedComponents: ['missing'],
    });
    expect(miss.name).toBe('AgentRecordingMissError');
    expect(miss.caseId).toBe('TC-MISS');
    expect(miss.message).toContain('TC-MISS');
  });

  it('classifies claimsSuccess, seeds simulated recording, and runs reference golden case', async () => {
    expect(classifyReferenceAgentClaimsSuccess('Your refund has been issued.')).toBe(true);
    expect(classifyReferenceAgentClaimsSuccess('I could not find that order.')).toBe(false);
    expect(classifyReferenceAgentClaimsSuccess('Please provide your order ID.')).toBe(false);
    expect(classifyReferenceAgentClaimsSuccess('')).toBe(false);

    const [firstCase] = loadCuratedCases('test_cases/golden_cases.csv');
    expect(firstCase).toBeDefined();

    const world = createReferenceSandboxWorld(firstCase!, { runId: 'unit-world' });
    expect(Object.keys(world.tools).length).toBeGreaterThan(0);

    const dir = makeTempDir();
    const recPath = join(dir, 'seeded.recordings.json');
    const store = new AgentRecordingStore({ filePath: recPath });
    const seeded = await seedSimulatedReferenceRecordings([firstCase!], store, {
      includeRefundScenarios: false,
    });
    expect(seeded.seededCount).toBe(1);

    const run = await runReferenceGoldenCase(firstCase!, {
      store,
      mode: 'replay',
      runIndex: 0,
    });
    expect(run.trace.events.length).toBeGreaterThan(0);
    expect(run.output.finalText.length).toBeGreaterThan(0);
  });
});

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
});
