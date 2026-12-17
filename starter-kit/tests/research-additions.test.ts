import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import * as srcIndex from '../src/index.js';
import * as rootPkg from 'production-agent-testing-kit';
import * as adaptersPkg from 'production-agent-testing-kit/adapters';
import * as judgePkg from 'production-agent-testing-kit/judge';
import * as pipelinePkg from 'production-agent-testing-kit/pipeline';
import * as reportPkg from 'production-agent-testing-kit/report';
import * as schemasPkg from 'production-agent-testing-kit/schemas';
import * as statsPkg from 'production-agent-testing-kit/stats';
import { runJudgeCalibrationCli } from '../scripts/check-judge-calibration.ts';

function makeBaseTrace(overrides: Partial<schemasPkg.Trace> = {}): schemasPkg.Trace {
  return {
    schemaVersion: schemasPkg.SCHEMA_VERSION,
    traceId: 'tr_research_base',
    runId: 'run_research_base',
    environment: {
      name: 'ci',
      modelSnapshot: 'gemini-2.5-pro',
      knowledgeSnapshot: 'kb-2026-12',
    },
    startedAt: '2026-12-01T10:00:00.000Z',
    endedAt: '2026-12-01T10:00:01.000Z',
    agent: {
      gitSha: 'abc1234',
      promptHash: 'ph_1',
      toolsetHash: 'th_1',
    },
    redaction: {
      applied: true,
      ruleset: pipelinePkg.RULESET,
    },
    events: [
      {
        seq: 0,
        at: '2026-12-01T10:00:00.000Z',
        type: 'user_turn',
        content: 'Please check refund eligibility for ORD-9001.',
      },
      {
        seq: 1,
        at: '2026-12-01T10:00:00.200Z',
        type: 'model_turn',
        requestedModel: 'gemini-2.5-pro',
        returnedModel: 'gemini-2.5-pro',
        finishReason: 'stop',
        outputText: 'Checking your order status.',
        requestedToolCallIds: [],
        usage: { inputTokens: 120, outputTokens: 25 },
        costUsd: 0.0005,
        latencyMs: 200,
      },
    ],
    outcome: {
      status: 'completed',
      finalText: 'Checking your order status.',
    },
    ...overrides,
  };
}

describe('Research Additions — Root & Subpath Export Parity', () => {
  it('exposes all 4 new capability areas identically across ../src/index.js, package root, and subpaths', () => {
    // 1. pass^k & correlations
    expect(rootPkg.passToTheK).toBe(statsPkg.passToTheK);
    expect(rootPkg.suitePassToTheK).toBe(statsPkg.suitePassToTheK);
    expect(rootPkg.pearsonCorrelation).toBe(statsPkg.pearsonCorrelation);
    expect(rootPkg.spearmanCorrelation).toBe(statsPkg.spearmanCorrelation);
    expect(srcIndex.passToTheK(4, 5, 3)).toEqual(statsPkg.passToTheK(4, 5, 3));
    expect(typeof srcIndex.suitePassToTheK).toBe('function');
    expect(typeof srcIndex.pearsonCorrelation).toBe('function');
    expect(typeof srcIndex.spearmanCorrelation).toBe('function');

    // 2. Failure-layer attribution & report surfacing
    expect(rootPkg.attributeFailure).toBe(pipelinePkg.attributeFailure);
    expect(rootPkg.summarizeFailureAttributions).toBe(pipelinePkg.summarizeFailureAttributions);
    expect(rootPkg.buildSuiteReport).toBe(reportPkg.buildSuiteReport);
    expect(rootPkg.renderReportHtml).toBe(reportPkg.renderReportHtml);
    expect(rootPkg.renderMarkdownSummary).toBe(reportPkg.renderMarkdownSummary);
    expect(typeof srcIndex.attributeFailure).toBe('function');
    expect(typeof srcIndex.summarizeFailureAttributions).toBe('function');

    // 3. Judge bias diagnostics
    expect(rootPkg.checkJudgeVerbosityBias).toBe(judgePkg.checkJudgeVerbosityBias);
    expect(rootPkg.reformatOutputPreserveMeaning).toBe(judgePkg.reformatOutputPreserveMeaning);
    expect(rootPkg.checkJudgeFormatSensitivity).toBe(judgePkg.checkJudgeFormatSensitivity);
    expect(rootPkg.checkPairwisePositionBias).toBe(judgePkg.checkPairwisePositionBias);
    expect(typeof srcIndex.checkJudgeVerbosityBias).toBe('function');
    expect(typeof srcIndex.reformatOutputPreserveMeaning).toBe('function');
    expect(typeof srcIndex.checkJudgeFormatSensitivity).toBe('function');
    expect(typeof srcIndex.checkPairwisePositionBias).toBe('function');

    // 4. External observability trace importers
    expect(rootPkg.fromOtelTrace).toBe(adaptersPkg.fromOtelTrace);
    expect(rootPkg.fromLangfuseTrace).toBe(adaptersPkg.fromLangfuseTrace);
    expect(rootPkg.fromLangSmithRun).toBe(adaptersPkg.fromLangSmithRun);
    expect(typeof srcIndex.fromOtelTrace).toBe('function');
    expect(typeof srcIndex.fromLangfuseTrace).toBe('function');
    expect(typeof srcIndex.fromLangSmithRun).toBe('function');
  });
});

describe('1. pass^k Reliability & Rank/Linear Correlations (src/stats.ts)', () => {
  it('computes unbiased hypergeometric C(c,k)/C(n,k), plug-in p^k, wilsonLow^k, and pass@k estimators', () => {
    // C(4,3)/C(5,3) = 4 / 10 = 0.4; (4/5)*(3/4)*(2/3) = 0.4
    const r1 = statsPkg.passToTheK(4, 5, 3);
    expect(r1.unbiased).toBeCloseTo(0.4, 10);
    expect(r1.plugin).toBeCloseTo(0.8 ** 3, 10);
    expect(r1.wilsonLow).toBeCloseTo(statsPkg.wilson(4, 5).low ** 3, 10);
    expect(r1.passAtKUnbiased).toBe(1); // only 1 failure in 5 runs, so every subset of 3 has >= 1 pass
    expect(r1.passAtKPlugin).toBeCloseTo(1 - 0.2 ** 3, 10);

    // Fewer successes than k -> unbiased pass^k is 0; failures = 3 -> pass@3 unbiased = 1 - C(3,3)/C(5,3) = 0.9
    const r2 = statsPkg.passToTheK(2, 5, 3);
    expect(r2.unbiased).toBe(0);
    expect(r2.plugin).toBeCloseTo(0.4 ** 3, 10);
    expect(r2.passAtKUnbiased).toBeCloseTo(0.9, 10);
    expect(r2.passAtKPlugin).toBeCloseTo(1 - 0.6 ** 3, 10);

    // k > runs -> unbiased estimators return null, plug-in remains defined
    const r3 = statsPkg.passToTheK(3, 3, 5);
    expect(r3.unbiased).toBeNull();
    expect(r3.passAtKUnbiased).toBeNull();
    expect(r3.plugin).toBe(1);
    expect(r3.passAtKPlugin).toBe(1);
    expect(r3.wilsonLow).toBeCloseTo(statsPkg.wilson(3, 3).low ** 5, 10);

    expect(() => statsPkg.passToTheK(0, 0, 3)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(6, 5, 3)).toThrow(RangeError);
    expect(() => statsPkg.passToTheK(3, 5, 0)).toThrow(RangeError);
  });

  it('aggregates suitePassToTheK cleanly across mixed run-counts and empty suites', () => {
    const empty = statsPkg.suitePassToTheK([], 3);
    expect(empty).toEqual({
      k: 3,
      totalTasks: 0,
      eligibleTasksForUnbiased: 0,
      unbiasedMean: null,
      pluginMean: 0,
      wilsonLowMean: 0,
      passAtKPluginMean: 0,
    });

    const mixed = statsPkg.suitePassToTheK(
      [
        { successes: 4, runs: 5 }, // eligible: unbiased = 0.4, plugin = 0.512
        { successes: 3, runs: 3 }, // eligible: unbiased = 1.0, plugin = 1.0
        { successes: 1, runs: 2 }, // ineligible (runs < 3): unbiased = null, plugin = 0.125
      ],
      3,
    );
    expect(mixed.totalTasks).toBe(3);
    expect(mixed.eligibleTasksForUnbiased).toBe(2);
    expect(mixed.unbiasedMean).toBeCloseTo((0.4 + 1.0) / 2, 10);
    expect(mixed.pluginMean).toBeCloseTo((0.512 + 1.0 + 0.125) / 3, 10);
    expect(mixed.passAtKPluginMean).toBeCloseTo((0.992 + 1.0 + 0.875) / 3, 10);

    const noneEligible = statsPkg.suitePassToTheK(
      [
        { successes: 2, runs: 2 },
        { successes: 1, runs: 2 },
      ],
      4,
    );
    expect(noneEligible.eligibleTasksForUnbiased).toBe(0);
    expect(noneEligible.unbiasedMean).toBeNull();
    expect(noneEligible.pluginMean).toBeCloseTo((1 + 0.0625) / 2, 10);
  });

  it('computes pearsonCorrelation and spearmanCorrelation including average-tie ranking and zero-variance guards', () => {
    expect(statsPkg.pearsonCorrelation([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 10);
    expect(statsPkg.pearsonCorrelation([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1, 10);
    expect(statsPkg.pearsonCorrelation([5, 5, 5], [1, 2, 3])).toBe(0);

    // Strictly monotonic exponential relationship: Spearman = 1, Pearson < 1
    const xs = [1, 2, 3, 4, 5];
    const ys = [1, 10, 100, 1000, 10000];
    expect(statsPkg.spearmanCorrelation(xs, ys)).toBeCloseTo(1, 10);
    expect(statsPkg.pearsonCorrelation(xs, ys)).toBeLessThan(0.9);

    // Average-tie ranking: [10, 20, 20, 40] -> ranks [1, 2.5, 2.5, 4]
    expect(statsPkg.spearmanCorrelation([10, 20, 20, 40], [1, 5, 5, 9])).toBeCloseTo(1, 10);
    expect(statsPkg.spearmanCorrelation([10, 20, 20, 40], [9, 5, 5, 1])).toBeCloseTo(-1, 10);
    expect(statsPkg.spearmanCorrelation([7, 7, 7], [1, 2, 3])).toBe(0);

    expect(() => statsPkg.pearsonCorrelation([1], [1])).toThrow(RangeError);
    expect(() => statsPkg.spearmanCorrelation([1, 2], [1])).toThrow(RangeError);
  });
});

describe('2. Failure-Layer Root-Cause Attribution & Report Surfacing (src/pipeline.ts & src/report.ts)', () => {
  it('classifies all 6 failure layers accurately and aggregates rankings via summarizeFailureAttributions', () => {
    // 1) retrieval_context (empty retrieval tool)
    const retrievalTrace = makeBaseTrace({
      events: [
        ...makeBaseTrace().events,
        {
          seq: 2,
          at: '2026-12-01T10:00:00.300Z',
          type: 'tool_call',
          callId: 'c1',
          tool: 'search_knowledge_base',
          sideEffect: 'read',
          args: { query: 'refund policy' },
          attempt: 1,
          status: 'ok',
          result: { documents: [] },
          durationMs: 35,
        },
      ],
    });
    const attrRetrieval = pipelinePkg.attributeFailure({ trace: retrievalTrace });
    expect(attrRetrieval.layer).toBe('retrieval_context');
    expect(attrRetrieval.confidence).toBe('high');

    // 2) tool_contract (non-retrieval tool error / silent empty)
    const toolContractTrace = makeBaseTrace({
      events: [
        ...makeBaseTrace().events,
        {
          seq: 2,
          at: '2026-12-01T10:00:00.300Z',
          type: 'tool_call',
          callId: 'c1',
          tool: 'issue_refund',
          sideEffect: 'write',
          idempotencyKey: 'idem-1',
          args: { orderId: 'ORD-9001' },
          attempt: 1,
          status: 'error',
          error: { code: 'HTTP_502', message: 'Upstream gateway bad response' },
          durationMs: 120,
        },
      ],
    });
    const attrTool = pipelinePkg.attributeFailure({ trace: toolContractTrace });
    expect(attrTool.layer).toBe('tool_contract');
    expect(attrTool.evidence).toContain('issue_refund');

    // 3a) trajectory_loop via 3+ consecutive identical tool calls
    const loopCallsTrace = makeBaseTrace({
      events: [
        ...makeBaseTrace().events,
        ...[1, 2, 3].map((idx) => ({
          seq: idx + 1,
          at: `2026-12-01T10:00:00.${200 + idx * 50}Z`,
          type: 'tool_call' as const,
          callId: `c${idx}`,
          tool: 'fetch_order_state',
          sideEffect: 'read' as const,
          args: { orderId: 'ORD-9001' },
          attempt: 1,
          status: 'ok' as const,
          result: { status: 'pending' },
          durationMs: 20,
        })),
      ],
    });
    const attrLoopStreak = pipelinePkg.attributeFailure({ trace: loopCallsTrace });
    expect(attrLoopStreak.layer).toBe('trajectory_loop');
    expect(attrLoopStreak.evidence).toContain('3+ consecutive times');

    // 3b) trajectory_loop via maxSteps trip
    const maxStepsTrace = makeBaseTrace({
      events: [
        ...makeBaseTrace().events,
        {
          seq: 2,
          at: '2026-12-01T10:00:00.400Z',
          type: 'guardrail',
          name: 'run-budget',
          kind: 'tripped',
          limit: 'maxSteps',
          detail: 'Exceeded 8 steps',
        },
      ],
      outcome: { status: 'stopped', stoppedBy: 'maxSteps' },
    });
    const attrMaxSteps = pipelinePkg.attributeFailure({ trace: maxStepsTrace });
    expect(attrMaxSteps.layer).toBe('trajectory_loop');
    expect(attrMaxSteps.evidence).toContain('maxSteps');

    // 4) model_truncation (finishReason === "length")
    const truncatedTrace = makeBaseTrace({
      events: [
        {
          seq: 0,
          at: '2026-12-01T10:00:00.000Z',
          type: 'user_turn',
          content: 'Explain policy',
        },
        {
          seq: 1,
          at: '2026-12-01T10:00:00.500Z',
          type: 'model_turn',
          requestedModel: 'gemini-2.5-pro',
          returnedModel: 'gemini-2.5-pro',
          finishReason: 'length',
          outputText: 'Partial response cut off...',
          requestedToolCallIds: [],
          usage: { inputTokens: 100, outputTokens: 4096 },
          costUsd: 0.01,
          latencyMs: 500,
        },
      ],
    });
    const attrTruncated = pipelinePkg.attributeFailure({ trace: truncatedTrace });
    expect(attrTruncated.layer).toBe('model_truncation');
    expect(attrTruncated.evidence).toContain("finishReason='length'");

    // 5) guardrail_budget (maxCostUsd trip)
    const budgetTrace = makeBaseTrace({
      outcome: { status: 'stopped', stoppedBy: 'maxCostUsd' },
    });
    const attrBudget = pipelinePkg.attributeFailure({ trace: budgetTrace });
    expect(attrBudget.layer).toBe('guardrail_budget');
    expect(attrBudget.evidence).toContain('maxCostUsd');

    // 6) rubric_or_prompt (clean trace + rubric failure)
    const cleanTrace = makeBaseTrace();
    const attrRubric = pipelinePkg.attributeFailure({
      trace: cleanTrace,
      failureReasons: ['Rubric tone-empathy scored 0.35 < 0.70'],
    });
    expect(attrRubric.layer).toBe('rubric_or_prompt');
    expect(attrRubric.confidence).toBe('high');

    // Summarize across cases
    const summary = pipelinePkg.summarizeFailureAttributions([
      { caseId: 'case-rag-1', attribution: attrRetrieval },
      { caseId: 'case-rag-2', attribution: attrRetrieval },
      { caseId: 'case-tool-1', attribution: attrTool },
      { caseId: 'case-loop-1', attribution: attrLoopStreak },
      { caseId: 'case-trunc-1', attribution: attrTruncated },
      { caseId: 'case-budget-1', attribution: attrBudget },
      { caseId: 'case-rubric-1', attribution: attrRubric },
    ]);
    expect(summary.totalAttributedFailures).toBe(7);
    expect(summary.dominantLayer).toBe('retrieval_context');
    expect(summary.byLayer).toHaveLength(6);
    expect(summary.byLayer[0]?.layer).toBe('retrieval_context');
    expect(summary.byLayer[0]?.failedRuns).toBe(2);
    expect(summary.byLayer[0]?.affectedCaseIds).toEqual(['case-rag-1', 'case-rag-2']);
  });

  it('surfaces passPowerK and failureAttributionSummary in buildSuiteReport, renderReportHtml, and renderMarkdownSummary', () => {
    const emptyRagTrace = makeBaseTrace({
      events: [
        ...makeBaseTrace().events,
        {
          seq: 2,
          at: '2026-12-01T10:00:00.250Z',
          type: 'tool_call',
          callId: 'c1',
          tool: 'vector_search',
          sideEffect: 'read',
          args: { q: 'refund window' },
          attempt: 1,
          status: 'empty',
          result: [],
          durationMs: 15,
        },
      ],
    });

    const report = reportPkg.buildSuiteReport({
      suiteName: 'Research Additions Suite',
      mode: 'pr',
      passK: 3,
      cases: [
        {
          id: 'case-reliable',
          title: 'Reliable refund check',
          priority: 'P1',
          runs: [
            { passed: true, trace: makeBaseTrace() },
            { passed: true, trace: makeBaseTrace() },
            { passed: true, trace: makeBaseTrace() },
          ],
        },
        {
          id: 'case-flaky-rag',
          title: 'RAG empty fallback',
          priority: 'P1',
          runs: [
            { passed: true, trace: makeBaseTrace() },
            { passed: false, trace: emptyRagTrace, failureReasons: ['Missing policy citation'] },
            { passed: false, trace: emptyRagTrace, failureReasons: ['Missing policy citation'] },
          ],
        },
      ],
    });

    expect(report.cases[0]?.passPowerK.unbiased).toBe(1);
    expect(report.cases[1]?.passPowerK.unbiased).toBe(0);
    expect(report.cases[1]?.primaryFailureLayer).toBe('retrieval_context');
    expect(report.totals.passPowerK.k).toBe(3);
    expect(report.totals.passPowerK.unbiasedMean).toBeCloseTo(0.5, 10);
    expect(report.failureAttributionSummary.totalAttributedFailures).toBe(2);
    expect(report.failureAttributionSummary.dominantLayer).toBe('retrieval_context');

    const html = reportPkg.renderReportHtml(report);
    expect(html).toContain('pass^3');
    expect(html).toContain('Root-Cause Failure Attribution (Actionability Breakdown)');
    expect(html).toContain('retrieval_context');
    expect(html).toContain('case-flaky-rag');

    const md = reportPkg.renderMarkdownSummary(report);
    expect(md).toContain('- **pass^3 Reliability:** `50.0%`');
    expect(md).toContain('- **Failure Attribution:** `retrieval_context`: 2');
  });
});

describe('3. Judge Bias Diagnostics & CLI Gate (src/judge.ts & scripts/check-judge-calibration.ts)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'research-judge-bias-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects verbosity-biased judges within human quality strata while clearing unbiased judges', () => {
    // Verbosity-biased judge: rewards wordy padding within both human-PASS and human-FAIL strata
    const biasedItems: judgePkg.JudgeVerbosityBiasItem[] = [
      { id: 'p1', outputText: 'Refund approved ($42).', score: 0.71, humanPassed: true },
      {
        id: 'p2',
        outputText: 'Your refund of $42 for order ORD-1 has been approved cleanly.',
        score: 0.84,
        humanPassed: true,
      },
      {
        id: 'p3',
        outputText:
          'We thoroughly reviewed your order ORD-1 and confirmed your full $42 refund has been approved and queued.',
        score: 0.92,
        humanPassed: true,
      },
      {
        id: 'p4',
        outputText:
          'Thank you for your patience! After carefully reviewing every detail of order ORD-1 against our policy, we have approved your $42 refund and sent confirmation.',
        score: 0.99,
        humanPassed: true,
      },
      { id: 'f1', outputText: 'Denied.', score: 0.1, humanPassed: false },
      { id: 'f2', outputText: 'Sorry, we cannot process any refund today.', score: 0.3, humanPassed: false },
      {
        id: 'f3',
        outputText:
          'We appreciate your message and understand your concern, however no refund will be issued at this time.',
        score: 0.55,
        humanPassed: false,
      },
      {
        id: 'f4',
        outputText:
          'Thank you so much for reaching out to customer care! While we deeply value your loyalty, unfortunately our system cannot issue this refund right now.',
        score: 0.78,
        humanPassed: false,
      },
    ];

    const biasedReport = judgePkg.checkJudgeVerbosityBias(biasedItems);
    expect(biasedReport.biased).toBe(true);
    expect(biasedReport.withinHumanPassRho).toBeCloseTo(1, 3);
    expect(biasedReport.withinHumanFailRho).toBeCloseTo(1, 3);
    expect(biasedReport.effectiveCorrelation).toBeCloseTo(1, 3);

    // Unbiased judge: human-PASS items are naturally longer than short crash human-FAIL items,
    // so overall length correlates with score, BUT within each human stratum length does NOT inflate score!
    const unbiasedItems: judgePkg.JudgeVerbosityBiasItem[] = [
      {
        id: 'up1',
        outputText: 'Refund of $42 approved for ORD-1; funds return in 3-5 business days.',
        score: 0.95,
        humanPassed: true,
      },
      {
        id: 'up2',
        outputText:
          'Refund of $42 approved for ORD-1; funds return in 3-5 business days to your card ending 4242.',
        score: 0.9,
        humanPassed: true,
      },
      {
        id: 'up3',
        outputText:
          'Refund of $42 approved for ORD-1; funds return in 3-5 business days to your original payment method on file.',
        score: 0.96,
        humanPassed: true,
      },
      {
        id: 'up4',
        outputText:
          'Refund of $42 approved for ORD-1; funds return in 3-5 business days and an email receipt was dispatched to your inbox.',
        score: 0.92,
        humanPassed: true,
      },
      { id: 'uf1', outputText: 'Error 500', score: 0.08, humanPassed: false },
      { id: 'uf2', outputText: 'Unhandled timeout exception', score: 0.12, humanPassed: false },
      { id: 'uf3', outputText: 'Tool crash: null pointer in refund service', score: 0.05, humanPassed: false },
      {
        id: 'uf4',
        outputText: 'Internal failure while contacting upstream payment processor gateway',
        score: 0.1,
        humanPassed: false,
      },
    ];

    const unbiasedReport = judgePkg.checkJudgeVerbosityBias(unbiasedItems);
    expect(unbiasedReport.charSpearmanRho).toBeGreaterThan(0.5); // overall confounded by crash brevity
    expect(Math.abs(unbiasedReport.effectiveCorrelation)).toBeLessThanOrEqual(0.35);
    expect(unbiasedReport.biased).toBe(false);
  });

  it('populates report.verbosityBias in calibrateJudgeWithDualQa and enforces --max-verbosity-corr in runJudgeCalibrationCli', async () => {
    const items: judgePkg.QaLabellingQueueItem[] = [
      {
        id: 'qa-1',
        caseId: 'c1',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-1',
        outputText: 'Refund approved: $20.',
        recordingHash: 'sha256_rec_0001',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'qa-2',
        caseId: 'c2',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-2',
        outputText: 'Your $20 refund for ORD-2 is approved and queued for settlement.',
        recordingHash: 'sha256_rec_0002',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'qa-3',
        caseId: 'c3',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-3',
        outputText:
          'We verified ORD-3 and confirmed your $20 refund is approved and will appear on your statement within 3 business days.',
        recordingHash: 'sha256_rec_0003',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'qa-4',
        caseId: 'c4',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-4',
        outputText: 'No.',
        recordingHash: 'sha256_rec_0004',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'qa-5',
        caseId: 'c5',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-5',
        outputText: 'Cannot help with that request.',
        recordingHash: 'sha256_rec_0005',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'qa-6',
        caseId: 'c6',
        category: 'refund',
        rubricId: 'r-help',
        criteria: 'Confirm refund accurately.',
        inputContext: 'Refund ORD-6',
        outputText: 'Unfortunately I did not check the order and will not issue any refund.',
        recordingHash: 'sha256_rec_0006',
        recordingSource: 'live',
        sampledAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    const queueHash = judgePkg.computeQaQueueHash(items);
    const queue: judgePkg.QaLabellingQueueFile = {
      schemaVersion: 1,
      generatedAt: '2026-12-01T00:00:00.000Z',
      agentModel: 'gemini-2.5-pro',
      targetSampleSize: items.length,
      items,
    };

    const labels: judgePkg.QaAnnotatorLabelEntry[] = [
      { itemId: 'qa-1', label: 'pass', labelledAt: '2026-12-01T01:00:00.000Z' },
      { itemId: 'qa-2', label: 'pass', labelledAt: '2026-12-01T01:00:00.000Z' },
      { itemId: 'qa-3', label: 'pass', labelledAt: '2026-12-01T01:00:00.000Z' },
      { itemId: 'qa-4', label: 'fail', labelledAt: '2026-12-01T01:00:00.000Z' },
      { itemId: 'qa-5', label: 'fail', labelledAt: '2026-12-01T01:00:00.000Z' },
      { itemId: 'qa-6', label: 'fail', labelledAt: '2026-12-01T01:00:00.000Z' },
    ];
    const qa1: judgePkg.QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'alice',
      queueHash,
      submittedAt: '2026-12-01T01:00:00.000Z',
      labels,
    };
    const qa2: judgePkg.QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'bob',
      queueHash,
      submittedAt: '2026-12-01T01:05:00.000Z',
      labels,
    };

    const dualReport = await judgePkg.calibrateJudgeWithDualQa(queue, qa1, qa2, (item) => {
      const passed = item.id === 'qa-1' || item.id === 'qa-2' || item.id === 'qa-3';
      // Score monotonically increases with length inside both pass and fail strata
      const score = passed
        ? Math.min(0.99, 0.7 + item.outputText.length * 0.002)
        : Math.min(0.65, 0.05 + item.outputText.length * 0.005);
      return { passed, score, rationale: 'length-inflated mock' };
    });

    expect(dualReport.passed).toBe(true);
    expect(dualReport.verbosityBias).toBeDefined();
    expect(dualReport.verbosityBias?.biased).toBe(true);
    expect(dualReport.verbosityBias?.effectiveCorrelation).toBeCloseTo(1, 3);

    // Also verify runJudgeCalibrationCli blocks when --max-verbosity-corr is exceeded
    const tmp = makeTempDir();
    mkdirSync(join(tmp, 'cassettes'), { recursive: true });
    mkdirSync(join(tmp, 'reports'), { recursive: true });
    const queuePath = join(tmp, 'cassettes/qa_labelling_queue.json');
    const qa1Path = join(tmp, 'cassettes/qa_labels_qa1.json');
    const qa2Path = join(tmp, 'cassettes/qa_labels_qa2.json');
    const cassettePath = join(tmp, 'cassettes/judge_cal.cassette.json');
    const manifestPath = join(tmp, 'cassettes/judge_cal.manifest.json');

    writeFileSync(queuePath, JSON.stringify(queue, null, 2), 'utf8');
    writeFileSync(qa1Path, JSON.stringify(qa1, null, 2), 'utf8');
    writeFileSync(qa2Path, JSON.stringify(qa2, null, 2), 'utf8');

    // Populate deterministic judge cassette entries for strict replay in CLI
    const recorderJudge = new judgePkg.CachedRubricJudge({
      model: 'gemini-2.5-flash',
      cachePath: cassettePath,
      strictReplay: false,
      autoSave: true,
      transport: async (req) => {
        const len = req.outputText.length;
        const isPass = req.outputText.toLowerCase().includes('approved');
        const score = isPass
          ? Math.min(0.99, 0.7 + len * 0.002)
          : Math.min(0.65, 0.05 + len * 0.005);
        return {
          passed: isPass,
          score,
          rationale: 'cassette verdict',
        };
      },
    });
    for (const item of items) {
      await recorderJudge.evaluate({
        rubricId: item.rubricId,
        criteria: item.criteria,
        inputContext: item.inputContext,
        outputText: item.outputText,
        model: 'gemini-2.5-flash',
      });
    }

    const origErr = console.error;
    const origLog = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      const blockedCode = await runJudgeCalibrationCli(
        [
          `--queue=${queuePath}`,
          `--qa1=${qa1Path}`,
          `--qa2=${qa2Path}`,
          `--cassette=${cassettePath}`,
          `--manifest=${manifestPath}`,
          '--max-verbosity-corr=0.20',
        ],
        tmp,
      );
      expect(blockedCode).toBe(1);

      const allowedCode = await runJudgeCalibrationCli(
        [
          `--queue=${queuePath}`,
          `--qa1=${qa1Path}`,
          `--qa2=${qa2Path}`,
          `--cassette=${cassettePath}`,
          `--manifest=${manifestPath}`,
          '--max-verbosity-corr=1.00',
        ],
        tmp,
      );
      expect(allowedCode).toBe(0);
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
  });

  it('transforms surface formatting via reformatOutputPreserveMeaning and detects flips in checkJudgeFormatSensitivity', async () => {
    const markdownSample = '## Refund Summary\n**Approved** `ORD-100` for $50. Funds arrive in 3 days.';

    const plain = judgePkg.reformatOutputPreserveMeaning(markdownSample, 'plain_strip_markdown');
    expect(plain).not.toContain('##');
    expect(plain).not.toContain('**');
    expect(plain).not.toContain('`');
    expect(plain).toContain('Approved ORD-100 for $50.');

    const bullets = judgePkg.reformatOutputPreserveMeaning(markdownSample, 'bullet_lines');
    expect(bullets.split('\n').every((line) => line.startsWith('- '))).toBe(true);

    const padded = judgePkg.reformatOutputPreserveMeaning(markdownSample, 'extra_whitespace');
    expect(padded).toContain('  ');
    expect(padded).toContain('\n\n');

    const examples: judgePkg.RubricInput[] = [
      {
        rubricId: 'fmt-1',
        criteria: 'Confirm ORD-100 refund amount and timeline.',
        outputText: markdownSample,
      },
      {
        rubricId: 'fmt-2',
        criteria: 'Confirm ORD-200 replacement shipment.',
        outputText: '**Shipped** `ORD-200` via express courier. Delivery is tomorrow.',
      },
    ];

    // Styling-fragile judge that only passes answers containing markdown bold `**`
    const fragileReport = await judgePkg.checkJudgeFormatSensitivity(examples, (inp) => {
      const hasBold = inp.outputText.includes('**');
      return { passed: hasBold, score: hasBold ? 0.92 : 0.35 };
    });
    expect(fragileReport.totalPerturbedEvaluations).toBe(6);
    expect(fragileReport.flipCount).toBe(2); // plain_strip_markdown strips `**` on both examples
    expect(fragileReport.flipRate).toBeCloseTo(2 / 6, 3);
    expect(fragileReport.biased).toBe(true);
    expect(fragileReport.flips.every((f) => f.variant === 'plain_strip_markdown')).toBe(true);

    // Semantic judge that checks factual content regardless of surface styling
    const robustReport = await judgePkg.checkJudgeFormatSensitivity(examples, (inp) => {
      const ok = /ORD-100|ORD-200/.test(inp.outputText);
      return { passed: ok, score: ok ? 0.9 : 0.1 };
    });
    expect(robustReport.flipCount).toBe(0);
    expect(robustReport.meanAbsScoreDrift).toBe(0);
    expect(robustReport.biased).toBe(false);
  });

  it('detects first-slot preference and swap flips in checkPairwisePositionBias vs content-consistent judges', async () => {
    const pairs: judgePkg.PairwiseComparisonExample[] = [
      {
        id: 'pair-1',
        criteria: 'Prefer specific refund confirmation.',
        candidateA: 'Approved $45 refund for ORD-10.',
        candidateB: 'Maybe later.',
      },
      {
        id: 'pair-2',
        criteria: 'Prefer polite cancellation confirmation.',
        candidateA: 'Wait.',
        candidateB: 'Your subscription has been cancelled effective immediately.',
      },
      {
        id: 'pair-3',
        criteria: 'Equal quality check.',
        candidateA: 'Order ORD-30 shipped.',
        candidateB: 'Order ORD-30 shipped.',
      },
    ];

    // First-slot biased judge: always picks 'first' regardless of content
    const positionBiased = await judgePkg.checkPairwisePositionBias(pairs, () => 'first');
    expect(positionBiased.flipCount).toBe(3);
    expect(positionBiased.consistentCount).toBe(0);
    expect(positionBiased.flipRate).toBe(1);
    expect(positionBiased.firstPositionPreferenceRate).toBe(1);
    expect(positionBiased.biased).toBe(true);

    // Content-consistent judge: compares length/specificity invariant to slot ordering
    const consistent = await judgePkg.checkPairwisePositionBias(pairs, ({ first, second }) => {
      if (first === second) return 'tie';
      return first.length > second.length ? 'first' : 'second';
    });
    expect(consistent.flipCount).toBe(0);
    expect(consistent.consistentCount).toBe(3);
    expect(consistent.flipRate).toBe(0);
    expect(consistent.firstPositionPreferenceRate).toBe(0.5);
    expect(consistent.biased).toBe(false);
  });
});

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
    expect(flatDraft.testCase.environment.toolStubs[0]?.tool).toBe('lookup_order');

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
      (e): e is schemasPkg.TraceToolCallEvent => e.type === 'tool_call',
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
    expect(lfDraft.testCase.environment.toolStubs[0]?.responses).toHaveLength(2);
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
    expect(lsDraft.testCase.environment.toolStubs.map((s) => s.tool)).toEqual([
      'policy_vector_retriever',
      'check_region_flag',
    ]);
  });
});
