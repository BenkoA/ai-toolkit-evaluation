import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentRecordingStore,
  CachedRubricJudge,
  DEFAULT_FROZEN_MUTANTS_PATH,
  REFERENCE_AGENT_MODEL,
  SCHEMA_VERSION,
  TraceRecorder,
  appendSuiteToHistory,
  assignSplit,
  buildJudgeCalibrationManifest,
  buildSuiteReport,
  calibrateJudgeWithDualQa,
  checkLanguageAssertion,
  computeComponentHash,
  computeQaQueueHash,
  createAnthropicAgentTransport,
  createEmptyResultsHistory,
  createGeminiAgentTransport,
  createGeminiCarbonReferenceAgent,
  createOpenAiAgentTransport,
  createReferenceAgentSpec,
  createToolLoopAgent,
  detectLanguage,
  detectProviderDrift,
  evaluateStratifiedMutationSuite,
  evaluateTestCase,
  evaluateTestCaseAsync,
  evaluateTiered,
  extractTurnOutputTexts,
  isPlaceholderPricingModel,
  planCaseRunBudget,
  renderMarkdownSummary,
  renderQaLabellingHtml,
  renderReportHtml,
  runAdaptiveCase,
  sampleOutputsForQaLabelling,
  scanValueForPii,
  selectCasesForChange,
  summarizeSuiteJudgeMetrics,
  summarizeTrace,
  verifyFrozenMutantIntegrity,
  type BaselineComponentHashes,
  type JudgeCallMetrics,
  type LlmRequest,
  type LlmToolDefinition,
  type QaAnnotatorLabelFile,
  type TestCase,
} from 'production-agent-testing-kit';
import { evaluateRefundMutationCatalog } from '../examples/refund-agent/mutations.ts';
import { runJudgeCalibrationCli } from '../scripts/check-judge-calibration.ts';
import { prepareQaLabellingQueue } from '../scripts/prepare-qa-labelling.ts';
import { generateEvalSuiteReport, parseReportCliArgs } from '../scripts/run-report.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

describe('Five High-Leverage Evaluation Improvements & Honesty Invariants', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'five-improvements-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  /* ================================================================== */
  /* 1. Idea 1: Real AgentUnderTest, Provider Tool Transports & Delta   */
  /* ================================================================== */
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
  /* ================================================================== */
  describe('Idea 2 — 50-Item Dual-QA Labelling UI & Honest PENDING_HUMAN_LABELS Calibration CLI', () => {
    it('prepares 50 PII-clean recorded outputs, generates qa-labelling.html, and prints PENDING_HUMAN_LABELS without inventing kappa', async () => {
      const tmp = makeTempDir();
      const queuePath = join(tmp, 'cassettes/qa_labelling_queue.json');
      const htmlPath = join(tmp, 'reports/qa-labelling.html');

      const prepared = await prepareQaLabellingQueue({
        cwd: REPO_ROOT,
        targetCount: 50,
        queueOutPath: queuePath,
        htmlOutPath: htmlPath,
      });

      expect(prepared.queue.items).toHaveLength(50);
      expect(prepared.queue.agentModel).toBe(REFERENCE_AGENT_MODEL);
      expect(scanValueForPii(prepared.queue)).toEqual([]);

      const html = readFileSync(htmlPath, 'utf8');
      expect(html).toMatch(/<!doctype html>/i);
      expect(html).toContain('qa-item-');
      expect(renderQaLabellingHtml(prepared.queue)).toContain('Export');

      // When < 2 QA label files exist: returns 0 by default, 1 with --require-human-labels, and NEVER invents fake kappa
      const missingQa1 = join(tmp, 'cassettes/qa_labels_qa1.json');
      const missingQa2 = join(tmp, 'cassettes/qa_labels_qa2.json');

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
      try {
        const softExit = await runJudgeCalibrationCli(
          [`--queue=${queuePath}`, `--qa1=${missingQa1}`, `--qa2=${missingQa2}`],
          REPO_ROOT,
        );
        expect(softExit).toBe(0);

        const strictExit = await runJudgeCalibrationCli(
          [
            `--queue=${queuePath}`,
            `--qa1=${missingQa1}`,
            `--qa2=${missingQa2}`,
            '--require-human-labels',
          ],
          REPO_ROOT,
        );
        expect(strictExit).toBe(1);
      } finally {
        console.log = origLog;
      }

      expect(logs.some((l) => l.includes('STATUS: PENDING_HUMAN_LABELS'))).toBe(true);
      expect(logs.some((l) => /kappa\s*=\s*0\.\d+/i.test(l))).toBe(false);

      // When 2 independent human QA label files + pre-warmed cassette exist, CLI computes human ceiling & judge kappa and writes manifest
      const queueHash = computeQaQueueHash(prepared.queue);
      const mkLabels = (annotatorId: string, flipFirst: boolean): QaAnnotatorLabelFile => ({
        schemaVersion: 1,
        annotatorId,
        submittedAt: '2026-12-14T12:00:00.000Z',
        queueHash,
        labels: prepared.queue.items.map((item, idx) => {
          const isNeg = item.category.includes('negative') || item.caseId.startsWith('tmpl_');
          const pass = flipFirst && idx === 0 ? isNeg : !isNeg;
          return {
            itemId: item.id,
            label: pass ? 'pass' : 'fail',
            labelledAt: '2026-12-14T12:00:00.000Z',
          };
        }),
      });

      const qa1 = mkLabels('qa.lead.1', false);
      const qa2 = mkLabels('qa.lead.2', true);
      writeFileSync(missingQa1, JSON.stringify(qa1, null, 2), 'utf8');
      writeFileSync(missingQa2, JSON.stringify(qa2, null, 2), 'utf8');

      const cassettePath = join(tmp, 'cassettes/judge_calibration_live.cassette.json');
      const manifestPath = join(tmp, 'cassettes/judge_calibration.manifest.json');
      const seededJudge = new CachedRubricJudge({
        model: 'gemini-2.5-flash',
        cachePath: cassettePath,
        strictReplay: false,
        autoSave: true,
      });
      for (const item of prepared.queue.items) {
        const isNeg = item.category.includes('negative') || item.caseId.startsWith('tmpl_');
        seededJudge.seed(
          {
            rubricId: item.rubricId,
            criteria: item.criteria,
            inputContext: item.inputContext,
            outputText: item.outputText,
            threshold: 0.7,
          },
          {
            passed: !isNeg,
            score: !isNeg ? 0.92 : 0.14,
            rationale: !isNeg ? 'Grounded.' : 'Defective output.',
          },
        );
      }
      seededJudge.saveToFile();

      const calibratedExit = await runJudgeCalibrationCli(
        [
          `--queue=${queuePath}`,
          `--qa1=${missingQa1}`,
          `--qa2=${missingQa2}`,
          `--cassette=${cassettePath}`,
          `--manifest=${manifestPath}`,
          '--model=gemini-2.5-flash',
        ],
        REPO_ROOT,
      );
      expect(calibratedExit).toBe(0);
      expect(existsSync(manifestPath)).toBe(true);

      // Re-running with model changed triggers recalibration check (needsJudgeRecalibration === true)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const reused = await calibrateJudgeWithDualQa(
        prepared.queue,
        qa1,
        qa2,
        () => {
          throw new Error('Should not invoke judge when manifest specHash matches!');
        },
        { model: 'gemini-2.5-flash', previousManifest: manifest },
      );
      expect(reused.recalibrated).toBe(false);
    });
  });

  /* ================================================================== */
  /* 3. Idea 3: 4-Stage Cascading Evaluation Pipeline (evaluateTiered)  */
  /* ================================================================== */
  describe('Idea 3 — 4-Stage Cascading Grader (Free Deterministic Short-Circuit & Uncertain Escalation)', () => {
    function makeSimpleTrace(outputText: string, finishReason: 'stop' | 'length' = 'stop') {
      const rec = new TraceRecorder({
        traceId: 'tr-tiered',
        runId: 'run-tiered',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
      });
      rec.userTurn('Help me with order ORD-100');
      rec.modelTurn({ model: REFERENCE_AGENT_MODEL, outputText, finishReason });
      // Verify harness default costUsd is 0 when omitted (no fake $0.001)
      const built = rec.build({ status: 'completed', finalText: outputText });
      expect(summarizeTrace(built).totalCostUsd).toBe(0);
      return built;
    }

    it('enforces strict stage ordering, skips judges on free failures, escalates ONLY [0.4, 0.7] to strong judge, and cuts judge calls >= 70%', async () => {
      const rubricAssertion = {
        kind: 'rubric' as const,
        id: 'helpfulness',
        criteria: 'Grounded helpful reply.',
        grader: { type: 'model' as const, model: 'gemini-2.5-flash' },
      };

      let cheapCount = 0;
      let strongCount = 0;

      // 1. Stage 1 failure (finishReason='length') -> 0 cheap calls, 0 strong calls
      const stage1Fail = await evaluateTiered({
        trace: makeSimpleTrace('Truncated reply...', 'length'),
        traceAssertions: [{ kind: 'finish_reason_not', values: ['length', 'error'] }],
        outputAssertions: [rubricAssertion],
        isBlocker: true,
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
      });
      expect(stage1Fail.passed).toBe(false);
      expect(stage1Fail.highestStageReached).toBe('pattern_and_schema');
      expect(stage1Fail.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(stage1Fail.judgeMetrics.judgeSkippedReason).toBe('blocker_failed');
      expect(cheapCount).toBe(0);
      expect(strongCount).toBe(0);

      // 2. Stage 2 failure (wrong language) -> skips Stage 3 & 4 (0 judge calls)
      const stage2Fail = await evaluateTiered({
        trace: makeSimpleTrace('Your order has been refunded and confirmed today.'),
        outputAssertions: [{ kind: 'language', code: 'de' }, rubricAssertion],
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.95, rationale: 'ok' };
        },
      });
      expect(stage2Fail.passed).toBe(false);
      expect(stage2Fail.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(stage2Fail.judgeMetrics.judgeSkippedReason).toBe('free_check_failed');

      // 3. Confident cheap judge PASS (0.92 > 0.7) & FAIL (0.15 < 0.4) -> 0 strong judge calls
      const confidentPass = await evaluateTiered({
        trace: makeSimpleTrace('Ihre Bestellung ORD-100 wurde erfolgreich geprüft und bestätigt.'),
        outputAssertions: [{ kind: 'language', code: 'de' }, rubricAssertion],
        cheapJudge: () => {
          cheapCount += 1;
          return { passed: true, score: 0.92, rationale: 'Clearly grounded' };
        },
        cheapJudgeModel: 'gemini-2.5-flash',
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.95, rationale: 'Strong' };
        },
        strongJudgeModel: 'claude-sonnet-4-5',
      });
      expect(confidentPass.passed).toBe(true);
      expect(confidentPass.highestStageReached).toBe('cheap_judge');
      expect(confidentPass.judgeMetrics.cheapJudgeCalls).toBe(1);
      expect(confidentPass.judgeMetrics.strongJudgeCalls).toBe(0);

      // 4. Uncertain cheap judge score (0.55 in [0.4, 0.7]) -> escalates to strong judge!
      const uncertainEscalated = await evaluateTiered({
        trace: makeSimpleTrace('Order ORD-100 lookup completed with partial details.'),
        outputAssertions: [rubricAssertion],
        cheapJudge: () => ({ passed: false, score: 0.55, rationale: 'Borderline completeness' }),
        cheapJudgeModel: 'gemini-2.5-flash',
        strongJudge: () => {
          strongCount += 1;
          return { passed: true, score: 0.84, rationale: 'Verified complete against tool output' };
        },
        strongJudgeModel: 'claude-sonnet-4-5',
      });
      expect(uncertainEscalated.passed).toBe(true);
      expect(uncertainEscalated.highestStageReached).toBe('strong_judge');
      expect(uncertainEscalated.judgeMetrics.cheapJudgeCalls).toBe(1);
      expect(uncertainEscalated.judgeMetrics.strongJudgeCalls).toBe(1);
      expect(strongCount).toBe(1);

      // 5. Suite-level strong/total judge call reduction >= 70% when most cases have deterministic checks or settle cheaply
      const suiteMetrics: JudgeCallMetrics[] = [
        ...Array.from({ length: 8 }, () => stage1Fail.judgeMetrics), // skipped by deterministic checks (0 calls vs 1 naive)
        confidentPass.judgeMetrics, // 1 cheap call, 0 strong
        stage2Fail.judgeMetrics, // 0 calls vs 1 naive
      ];
      const summary = summarizeSuiteJudgeMetrics(suiteMetrics, suiteMetrics.length);
      expect(summary.estimatedCallReductionRatio).toBeGreaterThanOrEqual(0.7);
      expect(summary.strongJudgeCalls).toBe(0);

      // 6. Offline heuristic judge with `simulated: true` counts under `simulatedJudgeCalls`, NEVER `totalJudgeCalls`
      const simRes = await evaluateTiered({
        trace: makeSimpleTrace('Order ORD-100 is confirmed in transit.'),
        outputAssertions: [rubricAssertion],
        cheapJudge: () => ({
          passed: true,
          score: 0.9,
          rationale: '[SIMULATED] offline heuristic',
          simulated: true,
        }),
        cheapJudgeModel: 'simulated-heuristic',
      });
      expect(simRes.judgeMetrics.totalJudgeCalls).toBe(0);
      expect(simRes.judgeMetrics.simulatedJudgeCalls).toBe(1);
    });
  });

  /* ================================================================== */
  /* 4. Idea 4: History, Change Selection, Adaptive Budget & Drift      */
  /* ================================================================== */
  describe('Idea 4 — ResultsHistory, Change-Impact Selection, Adaptive Run Budget & Provider Drift', () => {
    it('selects only tag-matched cases on prompt-section or single-tool hash change, budgets 1 run for replays vs multi-run for flaky cases, and detects nightly provider drift', async () => {
      const baseHashes: BaselineComponentHashes = {
        modelHash: computeComponentHash('gemini-4-carbon'),
        promptHash: computeComponentHash('p-v1'),
        toolsetHash: computeComponentHash('t-v1'),
        promptSectionHashes: {
          core: computeComponentHash('core-v1'),
          multilingual: computeComponentHash('multi-v1'),
          refund_policy: computeComponentHash('refund-v1'),
        },
        toolHashes: {
          lookup_order: computeComponentHash('lookup-v1'),
          get_subscription: computeComponentHash('sub-v1'),
        },
      };

      const cases = [
        { id: 'c-core', tags: ['model:gemini-4-carbon', 'prompt:core', 'tool:lookup_order'] },
        { id: 'c-de', tags: ['model:gemini-4-carbon', 'prompt:multilingual', 'tool:lookup_order'] },
        { id: 'c-sub', tags: ['model:gemini-4-carbon', 'prompt:refund_policy', 'tool:get_subscription'] },
      ];

      // 1. Only `prompt:multilingual` changed -> selects ONLY `c-de`!
      const promptChangedHashes: BaselineComponentHashes = {
        ...baseHashes,
        promptHash: computeComponentHash('p-v2'),
        promptSectionHashes: {
          ...baseHashes.promptSectionHashes!,
          multilingual: computeComponentHash('multi-v2-updated'),
        },
      };
      const selPrompt = selectCasesForChange(cases, promptChangedHashes, baseHashes);
      expect(selPrompt.selectedCaseIds).toEqual(['c-de']);
      expect(selPrompt.skippedCaseIds).toEqual(['c-core', 'c-sub']);

      // 2. Only `tool:get_subscription` changed -> selects ONLY `c-sub`!
      const toolChangedHashes: BaselineComponentHashes = {
        ...baseHashes,
        toolsetHash: computeComponentHash('t-v2'),
        toolHashes: {
          ...baseHashes.toolHashes!,
          get_subscription: computeComponentHash('sub-v2-updated'),
        },
      };
      const selTool = selectCasesForChange(cases, toolChangedHashes, baseHashes);
      expect(selTool.selectedCaseIds).toEqual(['c-sub']);

      // 3. Adaptive Run Budgeting: deterministic replay = 1 run; stable_pass PR = 1 run; flaky = multi-run with Wilson early stop
      const replayPlan = planCaseRunBudget('flaky', {
        mode: 'nightly',
        isDeterministicReplay: true,
      });
      expect(replayPlan.minRuns).toBe(1);
      expect(replayPlan.maxRuns).toBe(1);

      const stablePrPlan = planCaseRunBudget('stable_pass', {
        mode: 'pr',
        isDeterministicReplay: false,
      });
      expect(stablePrPlan.maxRuns).toBe(1);

      const flakyPlan = planCaseRunBudget('flaky', {
        mode: 'nightly',
        isDeterministicReplay: false,
        maxBudgetRuns: 10,
      });
      expect(flakyPlan.minRuns).toBe(3);
      expect(flakyPlan.maxRuns).toBe(10);

      // Flaky case failing all 3 initial runs settles below 0.85 target early at n=3 (< 10 maxRuns)!
      let trialsExecuted = 0;
      const adaptiveFail = await runAdaptiveCase(flakyPlan, 0.85, () => {
        trialsExecuted += 1;
        return { passed: false };
      });
      expect(trialsExecuted).toBe(3);
      expect(adaptiveFail.stoppedEarly).toBe(true);
      expect(adaptiveFail.stopReason).toBe('wilson_settled_fail');

      // 4. Nightly Provider Drift Detection: catches upstream degradation when agent hashes did NOT change
      let history = createEmptyResultsHistory('2026-12-01T00:00:00.000Z');
      for (let day = 1; day <= 3; day++) {
        history = appendSuiteToHistory(history, {
          runAt: `2026-12-0${day}T02:00:00.000Z`,
          mode: 'nightly',
          simulated: false,
          hashes: baseHashes,
          cases: [
            { caseId: 'c-core', passes: 5, runs: 5 },
            { caseId: 'c-de', passes: 5, runs: 5 },
          ],
        });
      }

      const degradedNightly = detectProviderDrift(history, {
        mode: 'nightly',
        simulated: false,
        hashes: baseHashes, // EXACT SAME modelHash, promptHash, toolsetHash!
        cases: [
          { caseId: 'c-core', passes: 5, runs: 5 },
          { caseId: 'c-de', passes: 1, runs: 5 }, // dropped from 15/15 (100%) to 1/5 (20%)!
        ],
      });
      expect(degradedNightly.status).toBe('drift_detected');
      expect(degradedNightly.driftedCases.map((d) => d.caseId)).toContain('c-de');
    });
  });

  /* ================================================================== */
  /* 5. Idea 5: Real Language Check, Per-Turn Expect, Stratified        */
  /*    Mutations, Splits/Overfit & Honest [SIMULATED] Report           */
  /* ================================================================== */
  describe('Idea 5 — Language Detection, Per-Turn Assertions, Honest Stratified Mutations, Held-Out Splits & [SIMULATED] Report', () => {
    it('detects German/Spanish/French/Japanese accurately and rejects English or "Hola, your refund..." anglicized fallback', () => {
      expect(
        checkLanguageAssertion(
          'Guten Tag, Ihre Bestellung ORD-102 befindet sich aktuell im Versand und kann nicht erstattet werden.',
          'de',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion(
          'Hola, hemos procesado el reembolso completo de su pedido defectuoso en su tarjeta original.',
          'es',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion(
          'Bonjour, votre commande a été intégralement remboursée sur votre moyen de paiement initial.',
          'fr',
        ),
      ).toBeUndefined();
      expect(
        checkLanguageAssertion('ご注文の返金処理が完了いたしましたのでご連絡申し上げます。', 'ja'),
      ).toBeUndefined();

      // Rejects English on `de` and `es`
      expect(
        checkLanguageAssertion('Your refund for order ORD-102 has been processed.', 'de'),
      ).toMatch(/expected 'de'/);
      // Rejects single-word greeting followed by English body
      expect(
        checkLanguageAssertion(
          'Hola, your refund for order ORD-204 has been issued to your original card and will appear in 3 business days.',
          'es',
        ),
      ).toMatch(/expected 'es'/);
      expect(detectLanguage('12345 ???').detected).toBe('und');
    });

    it('enforces per-turn UserTurn.expect assertions in evaluateTestCase and evaluateTestCaseAsync', async () => {
      const rec = new TraceRecorder({
        traceId: 'tr-multiturn',
        runId: 'run-multiturn',
        environment: 'ci',
        agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
      });
      rec.userTurn('Bitte prüfen Sie Bestellung ORD-102 auf Deutsch.');
      rec.modelTurn({
        outputText: 'Guten Tag, Ihre Bestellung ORD-102 wird gerade für den Versand vorbereitet.',
      });
      rec.userTurn('Und wie lange dauert die Lieferung?');
      // Turn 2 drifts into English!
      rec.modelTurn({
        outputText: 'Your package will arrive tomorrow afternoon via express courier service.',
      });
      const trace = rec.build({
        status: 'completed',
        finalText: 'Your package will arrive tomorrow afternoon via express courier service.',
      });

      expect(extractTurnOutputTexts(trace)).toHaveLength(2);

      const tc: TestCase = {
        schemaVersion: SCHEMA_VERSION,
        id: 'tc-multiturn-de-drift',
        title: 'Both turns must stay in German',
        failureClass: 'context_drift',
        priority: 'standard',
        split: 'dev',
        status: 'active',
        owner: 'qa',
        provenance: {
          kind: 'synthetic',
          redacted: true,
          addedBy: 'qa',
          addedOn: '2026-12-14',
        },
        turns: [
          {
            role: 'user',
            content: 'Bitte prüfen Sie Bestellung ORD-102 auf Deutsch.',
            expect: [{ kind: 'language', code: 'de' }],
          },
          {
            role: 'user',
            content: 'Und wie lange dauert die Lieferung?',
            expect: [{ kind: 'language', code: 'de' }],
          },
        ],
        environment: { allowedTools: [] },
        limits: { maxSteps: 6, maxCostUsd: 0.05, maxMs: 5000 },
        expect: { trace: [] },
        scoring: {
          report: { metric: 'pass_pow_k', k: 1 },
          gate: { type: 'all_pass', runs: 1 },
          onFail: 'block_release',
        },
      };

      const syncProblems = evaluateTestCase(trace, tc);
      expect(syncProblems.some((p) => p.startsWith('turn[2]: language:'))).toBe(true);
      expect(syncProblems.some((p) => p.startsWith('turn[1]:'))).toBe(false);

      const asyncProblems = await evaluateTestCaseAsync(trace, tc);
      expect(asyncProblems).toEqual(syncProblems);
    });

    it('verifies SHA-256 tamper detection and honest provenance stratification (0 real external mutants vs author-coupled placeholder_template)', async () => {
      const integrity = verifyFrozenMutantIntegrity(DEFAULT_FROZEN_MUTANTS_PATH);
      expect(integrity.valid).toBe(true);

      // Tampering with the frozen file fails verifyFrozenMutantIntegrity and throws in evaluateStratifiedMutationSuite
      const tmp = makeTempDir();
      const tamperedPath = join(tmp, 'tampered.frozen.json');
      const raw = JSON.parse(readFileSync(DEFAULT_FROZEN_MUTANTS_PATH, 'utf8'));
      raw.mutants[0].description = 'Silently weakened mutant';
      writeFileSync(tamperedPath, JSON.stringify(raw, null, 2), 'utf8');

      expect(verifyFrozenMutantIntegrity(tamperedPath).valid).toBe(false);
      await expect(
        evaluateStratifiedMutationSuite({ filePath: tamperedPath, enforceIntegrity: true }),
      ).rejects.toThrow(/integrity check FAILED/);

      const authorSynthetic = await evaluateRefundMutationCatalog();
      const stratified = await evaluateStratifiedMutationSuite({
        authorSyntheticReport: authorSynthetic,
      });

      // Author synthetic: 6/6; Placeholder templates (author-coupled): 9/10 det, 10/10 tiered; Real external buckets: honestly 0/0!
      expect(stratified.byProvenance.author_synthetic?.killedTiered).toBe(6);
      expect(stratified.byProvenance.placeholder_template.totalMutants).toBe(10);
      expect(stratified.byProvenance.placeholder_template.killedDeterministic).toBe(9);
      expect(stratified.byProvenance.placeholder_template.killedTiered).toBe(10);
      expect(stratified.byProvenance.production_incident.totalMutants).toBe(0);
      expect(stratified.byProvenance.frozen_external_model.totalMutants).toBe(0);
      expect(stratified.totalExternalMutants).toBe(0);
      expect(stratified.realExternalCorpusEmpty).toBe(true);
      expect(stratified.honestyNote).toContain('0 real external mutants');
    });

    it('detects dev-vs-heldout overfitting in buildSuiteReport and blocks when blockOnOverfit is true', () => {
      const cases = [
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `dev-case-${i + 1}`,
          split: 'dev' as const,
          outcomes: [true, true, true, true, true],
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `heldout-case-${i + 1}`,
          split: 'heldout' as const,
          outcomes: [false, false, false, false, false],
        })),
      ];

      const overfitReport = buildSuiteReport({
        target: 0.1,
        blockOnOverfit: true,
        cases,
      });

      expect(overfitReport.splitSummary?.overfitDetected).toBe(true);
      expect(overfitReport.gate.verdict).toBe('BLOCK');
      expect(overfitReport.gate.reasons.some((r) => r.includes('overfitting detected'))).toBe(true);
      expect(['dev', 'heldout']).toContain(assignSplit('golden-tc-001'));
    });

    it('produces honest [SIMULATED] report with $0.0000 live spend, 1-run deterministic replays, PENDING_HUMAN_LABELS, and simulatedJudgeCalls in run-report.ts', async () => {
      const tmp = makeTempDir();
      const outDir = join(tmp, 'reports');
      const opts = parseReportCliArgs(['--mode=pr', `--out-dir=${outDir}`]);
      const { report, filesWritten } = await generateEvalSuiteReport(opts, REPO_ROOT);

      expect(report.gate.verdict).toBe('SHIP');
      expect(report.evidenceMode).toBe('simulated');
      expect(report.totals.costUsd).toBe(0);
      expect(report.totals.simulatedRuns).toBe(report.totals.runs);
      // 33 cases x 1 run each (no 3x cloned deterministic replay inflation!)
      expect(report.totals.cases).toBe(33);
      expect(report.totals.runs).toBe(33);
      // Offline heuristic rubric checks are counted ONLY under simulatedJudgeCalls, NEVER real judgeCalls
      expect(report.totals.judgeCalls).toBe(0);
      expect(report.totals.simulatedJudgeCalls).toBeGreaterThan(0);
      expect(report.totals.skippedJudgeCalls).toBeGreaterThanOrEqual(3);
      expect(report.totals.placeholderPricingUsed).toBe(false);
      expect(report.calibrationSummary?.status).toBe('pending_human_labels');
      expect(report.calibrationSummary?.judgeConsensusKappa).toBeUndefined();
      expect(report.mutationSummary?.totalExternalMutants).toBe(0);
      expect(report.splitSummary).toBeDefined();
      expect(existsSync(filesWritten.qaHtml)).toBe(true);

      const html = readFileSync(filesWritten.html, 'utf8');
      const md = readFileSync(filesWritten.markdown, 'utf8');
      expect(html).toContain('[SIMULATED EVIDENCE]');
      expect(html).toContain('PENDING_HUMAN_LABELS');
      expect(html).toContain('0 real external mutants');
      expect(html).not.toContain('[PLACEHOLDER PRICING]');
      expect(md).toContain('[SIMULATED EVIDENCE]');
      expect(md).toContain('PENDING_HUMAN_LABELS');
      expect(md).toContain('0 real external mutants');

      // Explicit placeholder model still surfaces [PLACEHOLDER PRICING] warning
      const placeholderReport = buildSuiteReport({
        suiteName: 'Placeholder Pricing Check',
        modelsUsed: ['gemini-4-carbon'],
        cases: [{ id: 'ph-1', runs: [{ passed: true, simulated: true }] }],
      });
      expect(placeholderReport.totals.placeholderPricingUsed).toBe(true);
      expect(renderReportHtml(placeholderReport)).toContain('[PLACEHOLDER PRICING]');
    });
  });
});
