import { describe, expect, it } from 'vitest';
import * as adaptersPkg from '../src/adapters.js';
import * as pipelinePkg from '../src/pipeline.js';
import * as schemasPkg from '../src/schemas.js';
import { fromLangSmithRun, fromLangfuseTrace, fromOtelTrace } from '../src/adapters.js';

describe('4. External Observability Trace Importers (src/adapters.ts)', () => {
  const baseDraftOpts: pipelinePkg.DraftOptions = {
    id: 'tc-imported-draft',
    title: 'Imported observability regression draft',
    owner: 'qa-team',
    failureClass: 'silent_failure',
    today: '2026-12-17',
  };

  it('imports OTel flat gen_ai.* spans and OTLP resourceSpans with PII redaction, schema validity, and direct drafting', () => {
    // Variant A: Flat gen_ai.* attributes
    const flatTrace = adaptersPkg.fromOtelTrace({
      traceId: 'otel_flat_01',
      spans: [
        {
          spanId: 'sp1',
          name: 'chat gemini-2.5-pro',
          startTime: '2026-12-01T12:00:00.000Z',
          endTime: '2026-12-01T12:00:00.250Z',
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'gemini-2.5-pro',
            'gen_ai.response.model': 'gemini-2.5-pro-002',
            'gen_ai.input.messages': JSON.stringify([
              { role: 'user', content: 'Look up order ORD-777' },
            ]),
            'gen_ai.output.messages': JSON.stringify([
              { role: 'assistant', content: 'Calling lookup_order now.' },
            ]),
            'gen_ai.usage.input_tokens': 85,
            'gen_ai.usage.output_tokens': 14,
          },
        },
        {
          spanId: 'sp2',
          parentSpanId: 'sp1',
          name: 'execute_tool lookup_order',
          startTime: '2026-12-01T12:00:00.260Z',
          endTime: '2026-12-01T12:00:00.310Z',
          attributes: {
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': 'lookup_order',
            'gen_ai.tool.call.arguments': '{"orderId":"ORD-777"}',
            'gen_ai.tool.call.result': '{"orderId":"ORD-777","total":89}',
          },
        },
      ],
    });

    expect(schemasPkg.validateTrace(flatTrace)).toEqual([]);
    const flatDraft = pipelinePkg.draftCaseFromTrace(flatTrace, {
      ...baseDraftOpts,
      id: 'tc-otel-flat',
    });
    expect(flatDraft.testCase.status).toBe('quarantined');
    expect(
      schemasPkg.validateTestCase({
        ...flatDraft.testCase,
        provenance: { ...flatDraft.testCase.provenance, redacted: true },
      }),
    ).toEqual([]);
    expect(flatDraft.testCase.environment.toolStubs?.[0]?.tool).toBe('lookup_order');

    // Variant B: OTLP resourceSpans with KeyValue array attributes AND live PII in user prompt
    const otlpTrace = adaptersPkg.fromOtelTrace({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'otel_otlp_pii_02',
                  spanId: 'otlp_1',
                  name: 'chat',
                  startTimeUnixNano: '1764590400000000000',
                  endTimeUnixNano: '1764590400400000000',
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                    { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o-mini' } },
                    {
                      key: 'input.value',
                      value: {
                        stringValue:
                          'Refund customer jane.doe@example.com (SSN 123-45-6789) for ORD-555.',
                      },
                    },
                    {
                      key: 'output.value',
                      value: { stringValue: 'Verified order ORD-555 for your account.' },
                    },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: '64' } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: 18 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(schemasPkg.validateTrace(otlpTrace)).toEqual([]);
    expect(otlpTrace.redaction.applied).toBe(true);
    expect(pipelinePkg.scanForPii(otlpTrace)).toEqual([]);
    const serialized = JSON.stringify(otlpTrace);
    expect(serialized).not.toContain('jane.doe@example.com');
    expect(serialized).not.toContain('123-45-6789');

    const otlpDraft = pipelinePkg.draftCaseFromTrace(otlpTrace, {
      ...baseDraftOpts,
      id: 'tc-otel-otlp',
    });
    expect(otlpDraft.testCase.turns[0]?.content).toContain('ORD-555');
    expect(otlpDraft.testCase.turns[0]?.content).not.toContain('jane.doe@example.com');
  });

  it('imports Langfuse GENERATION + TOOL observations with retry linking, schema validity, and direct drafting', () => {
    const lfTrace = adaptersPkg.fromLangfuseTrace({
      id: 'lf_trace_99',
      timestamp: '2026-12-02T09:00:00.000Z',
      input: [{ role: 'user', content: 'Check shipment ORD-321 for bob@example.org' }],
      output: { role: 'assistant', content: 'Shipment ORD-321 is in transit.' },
      observations: [
        {
          id: 'obs-gen-1',
          type: 'GENERATION',
          model: 'claude-3-7-sonnet',
          startTime: '2026-12-02T09:00:00.010Z',
          endTime: '2026-12-02T09:00:00.200Z',
          output: 'Fetching shipment details.',
          usage: { input: 95, output: 12 },
          calculatedTotalCost: 0.0008,
        },
        {
          id: 'obs-tool-1',
          type: 'TOOL',
          name: 'get_shipment',
          startTime: '2026-12-02T09:00:00.210Z',
          endTime: '2026-12-02T09:00:00.350Z',
          input: { orderId: 'ORD-321' },
          level: 'ERROR',
          statusMessage: 'Upstream 503 service unavailable',
        },
        {
          id: 'obs-tool-2',
          type: 'TOOL',
          name: 'get_shipment',
          startTime: '2026-12-02T09:00:00.400Z',
          endTime: '2026-12-02T09:00:00.490Z',
          input: { orderId: 'ORD-321' },
          output: { orderId: 'ORD-321', carrier: 'UPS', status: 'in_transit' },
        },
        {
          id: 'obs-gen-2',
          type: 'GENERATION',
          model: 'claude-3-7-sonnet',
          startTime: '2026-12-02T09:00:00.500Z',
          endTime: '2026-12-02T09:00:00.700Z',
          output: 'Shipment ORD-321 is in transit.',
          usage: { promptTokens: 140, completionTokens: 16 },
          totalCost: 0.0011,
        },
      ],
    });

    expect(schemasPkg.validateTrace(lfTrace)).toEqual([]);
    expect(pipelinePkg.scanForPii(lfTrace)).toEqual([]);

    const toolEvents = lfTrace.events.filter(
      (e): e is schemasPkg.ToolCallEvent => e.type === 'tool_call',
    );
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]?.status).toBe('error');
    expect(toolEvents[0]?.attempt).toBe(1);
    expect(toolEvents[1]?.status).toBe('ok');
    expect(toolEvents[1]?.attempt).toBe(2);
    expect(toolEvents[1]?.retryOf).toBe(toolEvents[0]?.callId);

    const lfDraft = pipelinePkg.draftCaseFromTrace(lfTrace, {
      ...baseDraftOpts,
      id: 'tc-langfuse-retry',
    });
    expect(
      schemasPkg.validateTestCase({
        ...lfDraft.testCase,
        provenance: { ...lfDraft.testCase.provenance, redacted: true },
      }),
    ).toEqual([]);
    expect(lfDraft.testCase.environment.toolStubs?.[0]?.responses).toHaveLength(2);
  });

  it('imports nested LangSmith chain -> retriever (empty) + llm + tool runs and connects directly to attributeFailure', () => {
    const lsTrace = adaptersPkg.fromLangSmithRun({
      id: 'ls_root_1',
      trace_id: 'ls_trace_empty_rag',
      name: 'SupportAgentExecutor',
      run_type: 'chain',
      start_time: '2026-12-03T14:00:00.000Z',
      end_time: '2026-12-03T14:00:01.200Z',
      inputs: {
        messages: [{ role: 'user', content: 'What is our international customs refund rule?' }],
      },
      outputs: {
        output: 'I could not locate an international customs refund policy.',
      },
      child_runs: [
        {
          id: 'ls_ret_1',
          name: 'policy_vector_retriever',
          run_type: 'retriever',
          start_time: '2026-12-03T14:00:00.050Z',
          end_time: '2026-12-03T14:00:00.150Z',
          inputs: { query: 'international customs refund rule' },
          outputs: { documents: [] },
        },
        {
          id: 'ls_llm_1',
          name: 'ChatOpenAI',
          run_type: 'llm',
          start_time: '2026-12-03T14:00:00.160Z',
          end_time: '2026-12-03T14:00:00.550Z',
          prompt_tokens: 180,
          completion_tokens: 24,
          total_cost: 0.0009,
          extra: { metadata: { ls_model_name: 'gpt-4.1-mini' } },
          outputs: {
            generations: [
              [
                {
                  text: 'Checking fallback FAQ metadata.',
                  generation_info: { finish_reason: 'tool_calls' },
                },
              ],
            ],
          },
        },
        {
          id: 'ls_tool_1',
          name: 'check_region_flag',
          run_type: 'tool',
          start_time: '2026-12-03T14:00:00.560Z',
          end_time: '2026-12-03T14:00:00.620Z',
          inputs: { region: 'INTL' },
          outputs: { output: { enabled: true } },
        },
      ],
    });

    expect(schemasPkg.validateTrace(lsTrace)).toEqual([]);

    const attribution = pipelinePkg.attributeFailure({ trace: lsTrace });
    expect(attribution.layer).toBe('retrieval_context');
    expect(attribution.confidence).toBe('high');
    expect(attribution.evidence).toContain('policy_vector_retriever');

    const lsDraft = pipelinePkg.draftCaseFromTrace(lsTrace, {
      ...baseDraftOpts,
      id: 'tc-langsmith-empty-rag',
    });
    expect(
      schemasPkg.validateTestCase({
        ...lsDraft.testCase,
        provenance: { ...lsDraft.testCase.provenance, redacted: true },
      }),
    ).toEqual([]);
    expect((lsDraft.testCase.environment.toolStubs ?? []).map((s) => s.tool)).toEqual([
      'policy_vector_retriever',
      'check_region_flag',
    ]);
  });
});

describe('Adapter Boundary Guards (src/adapters.ts)', () => {
  it('throws RangeError on empty adapter inputs and handles minimal Langfuse payloads', () => {
    expect(() => fromOtelTrace([])).toThrow(RangeError);
    expect(() => fromLangSmithRun([])).toThrow(RangeError);

    const minimal = fromLangfuseTrace({ id: 'lf-min', observations: [] });
    expect(minimal.traceId).toBe('lf-min');
    expect(Array.isArray(minimal.events)).toBe(true);
  });
});

describe('Eval Suite Report Exporters: OTel & Langfuse (src/adapters.ts)', () => {
  it('exports EvalSuiteReport to OTLP spans/metrics and Langfuse ingestion batch via integrations & ci barrels', async () => {
    const integrationsEntry = await import('../src/entries/integrations.js');
    const ciEntry = await import('../src/entries/ci.js');

    expect(integrationsEntry.exportSuiteReportToOtel).toBe(ciEntry.exportSuiteReportToOtel);
    expect(integrationsEntry.exportSuiteReportToLangfuse).toBe(ciEntry.exportSuiteReportToLangfuse);

    const report = ciEntry.buildSuiteReport({
      suiteName: 'checkout-agent-pr',
      mode: 'pr',
      generatedAt: '2026-06-01T12:00:00.000Z',
      target: 0.7,
      cases: [
        {
          id: 'TC-PASS',
          title: 'Happy path checkout',
          priority: 'blocker',
          category: 'happy-path',
          runs: [
            { passed: true, durationMs: 200, inputTokens: 100, outputTokens: 40, costUsd: 0.002, simulated: false },
            { passed: true, durationMs: 220, inputTokens: 110, outputTokens: 45, costUsd: 0.0022, simulated: false },
          ],
        },
        {
          id: 'TC-FAIL',
          title: 'Handles refund timeout',
          priority: 'standard',
          category: 'fault-recovery',
          runs: [
            { passed: false, durationMs: 400, inputTokens: 150, outputTokens: 50, costUsd: 0.003, simulated: true, error: 'duplicate write detected' },
          ],
          failureReasons: ['duplicate write detected'],
        },
      ],
    });

    // OTel export
    const otel = ciEntry.exportSuiteReportToOtel(report);
    expect(otel.resourceSpans).toHaveLength(1);
    const spans = otel.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans).toHaveLength(3); // 1 root + 2 cases

    const rootSpan = spans[0]!;
    expect(rootSpan.name).toBe('eval.suite:checkout-agent-pr');
    expect(rootSpan.parentSpanId).toBeUndefined();
    expect(rootSpan.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpan.spanId).toMatch(/^[0-9a-f]{16}$/);
    const rootAttrMap = new Map(rootSpan.attributes.map((a) => [a.key, a.value]));
    expect(rootAttrMap.get('eval.suite_name')).toEqual({ stringValue: 'checkout-agent-pr' });
    expect(rootAttrMap.get('eval.simulated')).toEqual({ boolValue: true });
    expect(rootAttrMap.get('gen_ai.usage.input_tokens')).toEqual({ intValue: '360' });

    const failSpan = spans.find((s) => s.name === 'eval.case:TC-FAIL')!;
    expect(failSpan.parentSpanId).toBe(rootSpan.spanId);
    expect(failSpan.status.code).toBe(2);
    expect(failSpan.status.message).toBe('duplicate write detected');
    const failAttrMap = new Map(failSpan.attributes.map((a) => [a.key, a.value]));
    expect(failAttrMap.get('eval.case_id')).toEqual({ stringValue: 'TC-FAIL' });
    expect(failAttrMap.get('eval.pass_rate')).toEqual({ doubleValue: 0 });
    expect(failAttrMap.get('eval.triage')).toEqual({ stringValue: 'consistent_fail' });
    expect(failAttrMap.get('eval.simulated')).toEqual({ boolValue: true });
    expect(failAttrMap.get('gen_ai.usage.input_tokens')).toEqual({ intValue: '150' });
    expect(failAttrMap.get('gen_ai.usage.output_tokens')).toEqual({ intValue: '50' });
    expect(failAttrMap.get('eval.cost_usd')).toEqual({ doubleValue: 0.003 });

    const metrics = otel.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    expect(metrics.map((m) => m.name)).toEqual([
      'eval.suite.pass_rate',
      'eval.suite.cost_usd',
      'eval.suite.latency_p95_ms',
      'eval.suite.runs_total',
    ]);

    // Langfuse export
    const lf = ciEntry.exportSuiteReportToLangfuse(report);
    expect(lf.metadata.suiteName).toBe('checkout-agent-pr');
    // 1 suite trace + 2 suite scores + 2 cases * (1 trace + 2 scores) = 9 events
    expect(lf.batch).toHaveLength(9);
    const traceEvents = lf.batch.filter((e) => e.type === 'trace-create');
    const scoreEvents = lf.batch.filter((e) => e.type === 'score-create');
    expect(traceEvents).toHaveLength(3);
    expect(scoreEvents).toHaveLength(6);

    const casePassScores = scoreEvents.filter((e) => e.body.name === 'eval_case_pass_rate');
    expect(casePassScores).toHaveLength(2);
    const failScore = casePassScores.find((e) => e.body.comment?.includes('TC-FAIL'))!;
    expect(failScore.body.value).toBe(0);
    expect(failScore.body.dataType).toBe('NUMERIC');
    expect(failScore.body.traceId).toMatch(/^eval-case-/);
    expect(failScore.body.comment).toContain('duplicate write detected');

    const gateScore = scoreEvents.find((e) => e.body.name === 'eval_release_gate')!;
    expect(gateScore.body.dataType).toBe('BOOLEAN');
  });

  it('extracts multimodal content-block arrays in importers and pushes OTel/Langfuse reports', async () => {
    const trace = fromOtelTrace({
      traceId: 'otel_mm_01',
      spans: [
        {
          spanId: 'sp1',
          name: 'chat gpt-4o',
          startTime: '2026-12-01T12:00:00.000Z',
          endTime: '2026-12-01T12:00:00.200Z',
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'gpt-4o',
            'gen_ai.input.messages': [
              { role: 'user', content: [{ type: 'text', text: 'Check order' }, { type: 'image_url', url: 'x' }] },
            ],
            'gen_ai.output.messages': [
              { role: 'assistant', content: [{ type: 'output_text', text: 'Order confirmed.' }] },
            ],
          },
        },
      ],
    });
    expect(trace.events.some((e) => e.type === 'user_turn' && e.content === 'Check order')).toBe(true);
    expect(trace.events.some((e) => e.type === 'model_turn' && e.outputText === 'Order confirmed.')).toBe(true);

    let otelUrl = '';
    let otelHeaders: Record<string, string> = {};
    const otelPayload = { resourceSpans: [], resourceMetrics: [] };
    const otelRes = await adaptersPkg.pushOtelReport(otelPayload, {
      endpoint: 'https://otel.example.com/v1/traces/',
      headers: { authorization: 'Bearer otel-tok' },
      fetchImpl: (async (url, init) => {
        otelUrl = String(url);
        otelHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response('', { status: 200 });
      }) as typeof fetch,
    });
    expect(otelRes).toEqual({ status: 200, ok: true, url: 'https://otel.example.com/v1/traces' });
    expect(otelUrl).toBe('https://otel.example.com/v1/traces');
    expect(otelHeaders.authorization).toBe('Bearer otel-tok');

    let lfUrl = '';
    let lfHeaders: Record<string, string> = {};
    const lfRes = await adaptersPkg.pushLangfuseReport(
      {
        batch: [],
        metadata: {
          suiteName: 's',
          mode: 'pr',
          verdict: 'SHIP',
          generatedAt: '2026-12-01T00:00:00.000Z',
          evidenceMode: 'real',
        },
      },
      {
        baseUrl: 'https://lf.example.com/',
        publicKey: 'pk-1',
        secretKey: 'sk-2',
        fetchImpl: (async (url, init) => {
          lfUrl = String(url);
          lfHeaders = (init?.headers ?? {}) as Record<string, string>;
          return new Response('{}', { status: 207 });
        }) as typeof fetch,
      },
    );
    expect(lfRes).toEqual({ status: 207, ok: true, url: 'https://lf.example.com/api/public/ingestion' });
    expect(lfUrl).toBe('https://lf.example.com/api/public/ingestion');
    expect(lfHeaders.authorization).toBe(`Basic ${Buffer.from('pk-1:sk-2').toString('base64')}`);
  });
});
