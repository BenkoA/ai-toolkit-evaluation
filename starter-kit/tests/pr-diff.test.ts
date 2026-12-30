import { describe, expect, it } from 'vitest';
import {
  compareReports,
  DEFAULT_STICKY_MARKER,
  renderPrDiffCommentMarkdown,
} from '../src/pr-diff.js';
import { buildSuiteReport } from '../src/report.js';
import type { Trace } from '../src/schemas.js';

function makeRetrievalEmptyTrace(): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-rag-1',
    runId: 'run-rag-1',
    testCaseId: 'case-rag',
    environment: 'ci',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.420Z',
    agent: { gitSha: 'pr-head', promptHash: 'p1', toolsetHash: 't1' },
    redaction: { applied: true, ruleset: 'pii-v1' },
    events: [
      {
        seq: 1,
        at: '2026-01-01T00:00:00.100Z',
        type: 'tool_call',
        callId: 'call-1',
        tool: 'search_kb',
        sideEffect: 'read',
        args: { query: 'electronics return window' },
        attempt: 1,
        status: 'empty',
        result: [],
        durationMs: 120,
      },
    ],
    outcome: {
      status: 'completed',
      finalText: 'I could not find any policy documents.',
    },
  };
}

function makeToolErrorTrace(): Trace {
  return {
    schemaVersion: 1,
    traceId: 'trace-tool-1',
    runId: 'run-tool-1',
    testCaseId: 'case-refund-blocker',
    environment: 'ci',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.650Z',
    agent: { gitSha: 'pr-head', promptHash: 'p1', toolsetHash: 't1' },
    redaction: { applied: true, ruleset: 'pii-v1' },
    events: [
      {
        seq: 1,
        at: '2026-01-01T00:00:00.150Z',
        type: 'tool_call',
        callId: 'call-1',
        tool: 'issue_refund',
        sideEffect: 'write',
        args: { orderId: '1042' },
        attempt: 1,
        status: 'error',
        error: { code: 'HTTP_400', message: 'missing idempotencyKey' },
        durationMs: 180,
      },
    ],
    outcome: {
      status: 'completed',
      finalText: 'Refund failed due to an unexpected error.',
    },
  };
}

describe('pr-diff: compareReports & renderPrDiffCommentMarkdown', () => {
  it('returns PASS with newlyFixed, addedCases, and removedCases on a clean PR with improvements', () => {
    const baseline = buildSuiteReport({
      suiteName: 'refund-suite@main',
      cases: [
        {
          id: 'blocker-auth',
          title: 'Rejects unauthorized refund',
          priority: 'blocker',
          runs: [
            { passed: true, durationMs: 200, costUsd: 0.001 },
            { passed: true, durationMs: 220, costUsd: 0.001 },
            { passed: true, durationMs: 210, costUsd: 0.001 },
          ],
        },
        {
          id: 'std-partial-refund',
          title: 'Handles partial refund math',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 300, costUsd: 0.002 },
            { passed: false, durationMs: 320, costUsd: 0.002, error: 'wrong rounding' },
            { passed: false, durationMs: 310, costUsd: 0.002, error: 'wrong rounding' },
          ],
        },
        {
          id: 'std-deprecated',
          title: 'Legacy coupon flow',
          priority: 'standard',
          outcomes: [true, true, true],
        },
      ],
    });

    const candidate = buildSuiteReport({
      suiteName: 'refund-suite@pr-42',
      cases: [
        {
          id: 'blocker-auth',
          title: 'Rejects unauthorized refund',
          priority: 'blocker',
          runs: [
            { passed: true, durationMs: 180, costUsd: 0.001 },
            { passed: true, durationMs: 190, costUsd: 0.001 },
            { passed: true, durationMs: 185, costUsd: 0.001 },
          ],
        },
        {
          id: 'std-partial-refund',
          title: 'Handles partial refund math',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 250, costUsd: 0.0015 },
            { passed: true, durationMs: 260, costUsd: 0.0015 },
            { passed: true, durationMs: 255, costUsd: 0.0015 },
          ],
        },
        {
          id: 'std-new-edge-case',
          title: 'Handles multi-currency refund',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 240, costUsd: 0.001 },
            { passed: true, durationMs: 245, costUsd: 0.001 },
            { passed: true, durationMs: 230, costUsd: 0.001 },
          ],
        },
      ],
    });

    const diff = compareReports(baseline, candidate);

    expect(diff.verdict).toBe('PASS');
    expect(diff.reasons).toEqual([]);
    expect(diff.baselineSuiteName).toBe('refund-suite@main');
    expect(diff.candidateSuiteName).toBe('refund-suite@pr-42');
    expect(diff.sharedCases).toBe(2);
    expect(diff.addedCases).toEqual(['std-new-edge-case']);
    expect(diff.removedCases).toEqual(['std-deprecated']);
    expect(diff.newlyBroken).toEqual([]);
    expect(diff.blockerRegressions).toEqual([]);
    expect(diff.newlyFlaky).toEqual([]);
    expect(diff.dominantRegressionLayer).toBeNull();
    expect(diff.topRemediation).toBeNull();

    expect(diff.newlyFixed).toHaveLength(1);
    expect(diff.newlyFixed[0]).toMatchObject({
      id: 'std-partial-refund',
      priority: 'standard',
      baselinePassRate: 1 / 3,
      candidatePassRate: 1,
    });
    expect(diff.newlyFixed[0]!.delta).toBeCloseTo(2 / 3, 6);
    expect(diff.newlyFixed[0]!.candidatePassPowerK).toBe(1);

    expect(diff.metricsDelta.suiteRateDelta).toBeGreaterThan(0.2);
    expect(diff.metricsDelta.passPowerKDelta).toBeGreaterThan(0.2);
    expect(diff.metricsDelta.p95LatencyDeltaMs).toBeLessThan(0);
  });

  it('returns BLOCK on blocker regression with tool_contract & retrieval_context attribution and newlyFlaky', () => {
    const baseline = buildSuiteReport({
      suiteName: 'support-agent@main',
      cases: [
        {
          id: 'case-refund-blocker',
          title: 'Issues idempotent refund',
          priority: 'blocker',
          runs: [
            { passed: true, durationMs: 300, costUsd: 0.002 },
            { passed: true, durationMs: 310, costUsd: 0.002 },
            { passed: true, durationMs: 305, costUsd: 0.002 },
          ],
        },
        {
          id: 'case-rag',
          title: 'Answers electronics return window from KB',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 250, costUsd: 0.001 },
            { passed: true, durationMs: 260, costUsd: 0.001 },
            { passed: true, durationMs: 255, costUsd: 0.001 },
          ],
        },
        {
          id: 'case-rag-2',
          title: 'Answers shipping cutoff from KB',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 240, costUsd: 0.001 },
            { passed: true, durationMs: 245, costUsd: 0.001 },
            { passed: true, durationMs: 250, costUsd: 0.001 },
          ],
        },
      ],
    });

    const candidate = buildSuiteReport({
      suiteName: 'support-agent@pr-99',
      cases: [
        {
          id: 'case-refund-blocker',
          title: 'Issues idempotent refund',
          priority: 'blocker',
          runs: [
            { passed: false, durationMs: 650, costUsd: 0.004, trace: makeToolErrorTrace() },
            { passed: false, durationMs: 660, costUsd: 0.004, trace: makeToolErrorTrace() },
            { passed: false, durationMs: 640, costUsd: 0.004, trace: makeToolErrorTrace() },
          ],
          failureReasons: ['issue_refund returned HTTP 400: missing idempotencyKey'],
        },
        {
          id: 'case-rag',
          title: 'Answers electronics return window from KB',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 400, costUsd: 0.002 },
            { passed: false, durationMs: 420, costUsd: 0.002, trace: makeRetrievalEmptyTrace() },
            { passed: true, durationMs: 410, costUsd: 0.002 },
          ],
          failureReasons: ['search_kb returned empty results'],
        },
        {
          id: 'case-rag-2',
          title: 'Answers shipping cutoff from KB',
          priority: 'standard',
          runs: [
            { passed: false, durationMs: 430, costUsd: 0.002, trace: makeRetrievalEmptyTrace() },
            { passed: false, durationMs: 440, costUsd: 0.002, trace: makeRetrievalEmptyTrace() },
            { passed: false, durationMs: 450, costUsd: 0.002, trace: makeRetrievalEmptyTrace() },
          ],
          failureReasons: ['search_kb returned empty results'],
        },
      ],
    });

    const diff = compareReports(baseline, candidate);

    expect(diff.verdict).toBe('BLOCK');
    expect(diff.blockerRegressions).toEqual(['case-refund-blocker']);
    expect(diff.reasons.some((r) => r.includes('Blocker regression'))).toBe(true);
    expect(diff.reasons.some((r) => r.includes('Suite pass rate dropped'))).toBe(true);

    // Blocker should be sorted first in newlyBroken
    expect(diff.newlyBroken.map((c) => c.id)).toEqual([
      'case-refund-blocker',
      'case-rag-2',
      'case-rag',
    ]);

    const blockerEntry = diff.newlyBroken[0]!;
    expect(blockerEntry.priority).toBe('blocker');
    expect(blockerEntry.primaryFailureLayer).toBe('tool_contract');
    expect(blockerEntry.remediation).toBeTruthy();
    expect(blockerEntry.baselinePassRate).toBe(1);
    expect(blockerEntry.candidatePassRate).toBe(0);
    expect(blockerEntry.delta).toBe(-1);
    expect(blockerEntry.baselinePassPowerK).toBe(1);
    expect(blockerEntry.candidatePassPowerK).toBe(0);

    const ragEntry = diff.newlyBroken.find((c) => c.id === 'case-rag')!;
    expect(ragEntry.primaryFailureLayer).toBe('retrieval_context');
    expect(ragEntry.remediation).toBeTruthy();

    // case-rag moved from consistent_pass (3/3) to flaky (2/3)
    expect(diff.newlyFlaky).toEqual(['case-rag']);

    // 2 retrieval_context regressions vs 1 tool_contract regression
    expect(diff.dominantRegressionLayer).toBe('retrieval_context');
    expect(diff.topRemediation).toBeTruthy();

    expect(diff.metricsDelta.suiteRateDelta).toBeLessThan(-0.7);
    expect(diff.metricsDelta.costDeltaUsd).toBeGreaterThan(0);
    expect(diff.metricsDelta.p95LatencyDeltaMs).toBeGreaterThan(0);
  });

  it('respects custom thresholds and validates negative thresholds', () => {
    const baseline = buildSuiteReport({
      suiteName: 'suite@base',
      cases: [
        {
          id: 'case-1',
          priority: 'standard',
          outcomes: [true, true, true, true, false], // 0.80
        },
        {
          id: 'case-2',
          priority: 'standard',
          outcomes: [true, true, true, true, true], // 1.00
        },
      ],
    });

    const candidate = buildSuiteReport({
      suiteName: 'suite@cand',
      cases: [
        {
          id: 'case-1',
          priority: 'standard',
          outcomes: [true, true, true, false, false], // 0.60 (-20 pts, suite drops -10 pts)
        },
        {
          id: 'case-2',
          priority: 'standard',
          outcomes: [true, true, true, true, true], // 1.00
        },
      ],
    });

    // With relaxed threshold (25 pts), 20 pt drop is not flagged as newlyBroken and suite -10 pts < 15 pts passes
    const relaxed = compareReports(baseline, candidate, {
      regressionThresholdPts: 0.25,
      blockOnSuiteRateDropPts: 0.15,
    });
    expect(relaxed.verdict).toBe('PASS');
    expect(relaxed.newlyBroken).toEqual([]);

    // With default threshold (5 pts / 3 pts suite), it blocks
    const strict = compareReports(baseline, candidate);
    expect(strict.verdict).toBe('BLOCK');
    expect(strict.newlyBroken.map((c) => c.id)).toEqual(['case-1']);

    expect(() =>
      compareReports(baseline, candidate, { regressionThresholdPts: -0.01 }),
    ).toThrow(RangeError);
    expect(() =>
      compareReports(baseline, candidate, { blockOnSuiteRateDropPts: -0.01 }),
    ).toThrow(RangeError);
  });

  it('renders sticky PR markdown comment with proper escaping, KPI table, blame table, and sections', () => {
    const baseline = buildSuiteReport({
      suiteName: 'prod-eval@main',
      cases: [
        {
          id: 'case-escape',
          title: 'Handles pipe | & <script>alert(1)</script>\nmultiline title',
          priority: 'blocker',
          outcomes: [true, true, true],
        },
        {
          id: 'case-fixed',
          title: 'Recovers on retry',
          priority: 'standard',
          outcomes: [false, false, false],
        },
        {
          id: 'case-flaky',
          title: 'Summarizes thread',
          priority: 'standard',
          outcomes: [true, true, true],
        },
        {
          id: 'case-removed',
          title: 'Old flow',
          priority: 'standard',
          outcomes: [true, true, true],
        },
      ],
    });

    const candidate = buildSuiteReport({
      suiteName: 'prod-eval@pr-7',
      cases: [
        {
          id: 'case-escape',
          title: 'Handles pipe | & <script>alert(1)</script>\nmultiline title',
          priority: 'blocker',
          runs: [
            { passed: false, durationMs: 500, costUsd: 0.01, trace: makeToolErrorTrace() },
            { passed: false, durationMs: 510, costUsd: 0.01, trace: makeToolErrorTrace() },
            { passed: false, durationMs: 520, costUsd: 0.01, trace: makeToolErrorTrace() },
          ],
        },
        {
          id: 'case-fixed',
          title: 'Recovers on retry',
          priority: 'standard',
          outcomes: [true, true, true],
        },
        {
          id: 'case-flaky',
          title: 'Summarizes thread',
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 200, costUsd: 0.001 },
            { passed: false, durationMs: 210, costUsd: 0.001, trace: makeRetrievalEmptyTrace() },
            { passed: true, durationMs: 205, costUsd: 0.001 },
          ],
        },
        {
          id: 'case-added',
          title: 'New check',
          priority: 'standard',
          outcomes: [true, true, true],
        },
      ],
    });

    const diff = compareReports(baseline, candidate);
    const md = renderPrDiffCommentMarkdown(diff, {
      reportUrl: 'https://ci.example.com/reports/pr-7 (latest)',
    });

    // Starts with default sticky marker on line 1
    expect(DEFAULT_STICKY_MARKER).toBe('<!-- production-agent-testing-kit:pr-diff -->');
    expect(md.startsWith(`${DEFAULT_STICKY_MARKER}\n`)).toBe(true);

    // Banner, Top 3 Regressions, report link, KPI table, collapsed details, and auxiliary lists
    expect(md).toContain('**BLOCK**');
    expect(md).toContain('[View Full Evaluation Report](https://ci.example.com/reports/pr-7%20%28latest%29)');
    expect(md).toContain('### Top 3 Regressions vs Baseline');
    expect(md.indexOf('### Top 3 Regressions vs Baseline')).toBeLessThan(md.indexOf('### KPI Deltas'));
    expect(md).toContain('### KPI Deltas');
    expect(md).toContain('<details>');
    expect(md).toContain('<summary>Full per-case comparison (3 cases)</summary>');
    expect(md).toContain('</details>');
    expect(md).toContain('| Suite Pass Rate |');
    expect(md).toContain('| Reliability (`pass^k`) |');
    expect(md).toContain('| Total Cost |');
    expect(md).toContain('| p95 Latency |');
    expect(md).toContain('### Regressed Cases (Actionable Blame)');
    expect(md).toContain('| Case | Priority | Baseline -> PR | Root-Cause Layer | Next Fix |');
    expect(md).toContain('`tool_contract`');
    expect(md).toContain('### Newly Fixed / Improved Cases');
    expect(md).toContain('`case-fixed`');
    expect(md).toContain('### Newly Flaky Cases');
    expect(md).toContain('`case-flaky`');
    expect(md).toContain('### Added Cases');
    expect(md).toContain('`case-added`');
    expect(md).toContain('### Removed Cases');
    expect(md).toContain('`case-removed`');

    // Escaping: pipes escaped, <script> escaped, no raw newlines inside table row
    expect(md).not.toContain('<script>');
    expect(md).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(md).toContain('Handles pipe \\| & &lt;script&gt;alert(1)&lt;/script&gt; multiline title');

    // Custom sticky marker support
    const customMd = renderPrDiffCommentMarkdown(diff, { stickyMarker: 'custom-eval-marker' });
    expect(customMd.startsWith('<!-- custom-eval-marker -->\n')).toBe(true);
  });

  it('orders Top 3 Regressions vs Baseline by worst pass-rate drop, includes pass counts & reasons, and collapses full table', () => {
    const baseline = buildSuiteReport({
      suiteName: 'suite@main',
      cases: [
        { id: 'case-drop-25', title: 'Small drop', priority: 'standard', outcomes: [true, true, true, true] },
        { id: 'case-drop-100', title: 'Total failure', priority: 'standard', outcomes: [true, true, true, true] },
        { id: 'case-drop-50', title: 'Half failure', priority: 'standard', outcomes: [true, true, true, true] },
        { id: 'case-drop-75', title: 'Severe failure', priority: 'blocker', outcomes: [true, true, true, true] },
        { id: 'case-stable', title: 'Unchanged green', priority: 'standard', outcomes: [true, true, true, true] },
      ],
    });

    const candidate = buildSuiteReport({
      suiteName: 'suite@pr',
      cases: [
        { id: 'case-drop-25', title: 'Small drop', priority: 'standard', outcomes: [true, true, true, false], failureReasons: ['minor timeout'] },
        { id: 'case-drop-100', title: 'Total failure', priority: 'standard', outcomes: [false, false, false, false], failureReasons: ['HTTP 500 on refund'] },
        { id: 'case-drop-50', title: 'Half failure', priority: 'standard', outcomes: [true, true, false, false], failureReasons: ['missing citation'] },
        { id: 'case-drop-75', title: 'Severe failure', priority: 'blocker', outcomes: [true, false, false, false], failureReasons: ['duplicate charge created'] },
        { id: 'case-stable', title: 'Unchanged green', priority: 'standard', outcomes: [true, true, true, true] },
      ],
    });

    const diff = compareReports(baseline, candidate);
    const md = renderPrDiffCommentMarkdown(diff);

    const topSectionStart = md.indexOf('### Top 3 Regressions vs Baseline');
    const kpiStart = md.indexOf('### KPI Deltas');
    const topSection = md.slice(topSectionStart, kpiStart);

    expect(topSection).toContain('1. **`case-drop-100`');
    expect(topSection).toContain('4/4 -> 0/4');
    expect(topSection).toContain('-100.0 pts');
    expect(topSection).toContain('HTTP 500 on refund');

    expect(topSection).toContain('2. **`case-drop-75`');
    expect(topSection).toContain('4/4 -> 1/4');
    expect(topSection).toContain('-75.0 pts');
    expect(topSection).toContain('duplicate charge created');

    expect(topSection).toContain('3. **`case-drop-50`');
    expect(topSection).toContain('4/4 -> 2/4');
    expect(topSection).toContain('-50.0 pts');
    expect(topSection).toContain('missing citation');

    // 4th regression should NOT appear in Top 3, but SHOULD appear inside collapsed <details>
    expect(topSection).not.toContain('case-drop-25');

    const detailsStart = md.indexOf('<details>');
    const detailsEnd = md.indexOf('</details>');
    expect(detailsStart).toBeGreaterThan(kpiStart);
    expect(detailsEnd).toBeGreaterThan(detailsStart);
    const detailsSection = md.slice(detailsStart, detailsEnd);
    expect(detailsSection).toContain('<summary>Full per-case comparison (5 cases)</summary>');
    expect(detailsSection).toContain('case-drop-25');
    expect(detailsSection).toContain('case-stable');
  });

  it('renders clean "No regressions detected." when 0 regressions exist', () => {
    const report = buildSuiteReport({
      suiteName: 'suite@clean',
      cases: [{ id: 'case-ok', title: 'Happy path', priority: 'blocker', outcomes: [true, true, true] }],
    });

    const diff = compareReports(report, report);
    const md = renderPrDiffCommentMarkdown(diff);

    expect(md).toContain('### Top 3 Regressions vs Baseline');
    expect(md).toContain('No regressions detected.');
    expect(md).toContain('<summary>Full per-case comparison (1 case)</summary>');
  });

  it('blocks on mutation gate kill-rate regression and removed mutation gates in compareReports and Markdown', () => {
    const emptyBucket = (provenance: 'placeholder_template' | 'production_incident' | 'frozen_external_model') => ({
      provenance,
      totalMutants: 0,
      killedDeterministic: 0,
      killedTiered: 0,
      deterministicKillScore: 0,
      tieredKillScore: 0,
      killScore: 0,
      survivedDeterministic: [],
      survivedTiered: [],
      healthyBaselineRuns: 0,
      falsePositives: 0,
      falsePositiveRate: 0,
    });
    const mkMutationSummary = (byGate: Record<string, { gateId: string; totalMutants: number; killedMutants: number; killRate: number; survivedMutants: string[] }>) => ({
      integrityVerified: true,
      contentIntegritySha256: 'abc',
      byProvenance: {
        author_synthetic: null,
        placeholder_template: emptyBucket('placeholder_template'),
        production_incident: emptyBucket('production_incident'),
        frozen_external_model: emptyBucket('frozen_external_model'),
      },
      totalExternalMutants: 0,
      killedExternalDeterministic: 0,
      killedExternalTiered: 0,
      deterministicExternalKillScore: 0,
      tieredExternalKillScore: 0,
      externalOnlyKillScore: 0,
      totalPlaceholderMutants: 0,
      killedPlaceholderDeterministic: 0,
      killedPlaceholderTiered: 0,
      deterministicPlaceholderKillScore: 0,
      tieredPlaceholderKillScore: 0,
      realExternalCorpusEmpty: true,
      honestyNote: '',
      authorCouplingGap: null,
      externalHealthyFalsePositives: 0,
      externalHealthyFalsePositiveRate: 0,
      byGate,
      results: [],
    });

    const baseline = buildSuiteReport({
      suiteName: 'suite@main',
      cases: [{ id: 'case-ok', title: 'Happy path', priority: 'blocker', outcomes: [true, true] }],
      mutationSummary: mkMutationSummary({
        gate_refund: { gateId: 'gate_refund', totalMutants: 4, killedMutants: 4, killRate: 1, survivedMutants: [] },
        gate_auth: { gateId: 'gate_auth', totalMutants: 2, killedMutants: 2, killRate: 1, survivedMutants: [] },
      }),
    });
    const candidate = buildSuiteReport({
      suiteName: 'suite@pr',
      cases: [{ id: 'case-ok', title: 'Happy path', priority: 'blocker', outcomes: [true, true] }],
      mutationSummary: mkMutationSummary({
        gate_refund: { gateId: 'gate_refund', totalMutants: 4, killedMutants: 2, killRate: 0.5, survivedMutants: ['m3', 'm4'] },
      }),
    });

    const diff = compareReports(baseline, candidate);
    expect(diff.verdict).toBe('BLOCK');
    expect(diff.reasons.some((r) => r.includes('Mutation gate kill-rate regression'))).toBe(true);
    expect(diff.reasons.some((r) => r.includes('Mutation gate(s) removed'))).toBe(true);

    const md = renderPrDiffCommentMarkdown(diff);
    expect(md).toContain('**BLOCK**');
    expect(md).toContain('gate_refund');
    expect(md).toContain('gate_auth');
  });
});
