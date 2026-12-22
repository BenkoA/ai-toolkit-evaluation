import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TraceRecorder } from 'production-agent-testing-kit/harness';
import {
  scanFixtureDirectoriesForPii,
  scanFixtureFileForPii,
  scanValueForPii,
} from 'production-agent-testing-kit/pipeline';
import {
  buildSuiteReport,
  renderJUnitXml,
  renderMarkdownSummary,
  renderReportHtml,
  renderReportJson,
} from 'production-agent-testing-kit/report';
import { wilson } from 'production-agent-testing-kit/stats';
import { runPiiCli } from '../scripts/check-pii.ts';
import { generateEvalSuiteReport, parseReportCliArgs, runReportCli } from '../scripts/run-report.ts';

describe('Eval Report Generator (src/report.ts)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-eval-report-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('computes SHIP verdict, pooled & per-case Wilson CIs, 3+2 triage, tokens, cost, and latency percentiles', () => {
    const rec = new TraceRecorder({
      traceId: 'tr-sample-1',
      runId: 'run-sample-1',
      environment: 'ci',
      agent: { gitSha: 'abc1234', promptHash: 'p1', toolsetHash: 't1' },
    });
    rec.userTurn('Refund order ORD-100');
    rec.modelTurn({
      outputText: 'Done.',
      finishReason: 'stop',
      usage: { inputTokens: 400, outputTokens: 50 },
      costUsd: 0.0025,
    });
    const sampleTrace = rec.build({ status: 'completed', finalText: 'Done.' });

    const cases = Array.from({ length: 6 }, (_, i) => ({
      id: `case-${i + 1}`,
      title: `Trajectory Case ${i + 1}`,
      priority: i < 2 ? ('blocker' as const) : ('standard' as const),
      category: 'refunds',
      stoppedEarly: true,
      runs: [10, 20, 30, 40, 100].map((ms) => ({
        passed: true,
        durationMs: ms,
        trace: sampleTrace,
      })),
    }));

    const report = buildSuiteReport({
      suiteName: 'Refund CI Gate',
      mode: 'nightly',
      generatedAt: '2026-12-12T06:00:00.000Z',
      target: 0.85,
      cases,
    });

    expect(report.gate.verdict).toBe('SHIP');
    expect(report.gate.passed).toBe(true);
    expect(report.totals.cases).toBe(6);
    expect(report.totals.runs).toBe(30);
    expect(report.totals.passes).toBe(30);

    const expectedPooled = wilson(30, 30);
    expect(report.totals.pooledWilson.low).toBeCloseTo(expectedPooled.low, 6);
    expect(report.gate.suiteCi.low).toBeGreaterThanOrEqual(0.85);

    expect(report.totals.triageCounts).toEqual({
      consistentPass: 6,
      flaky: 0,
      consistentFail: 0,
    });

    // 30 runs * (400 in + 50 out) = 13,500 tokens; 30 * $0.0025 = $0.075
    expect(report.totals.tokens).toEqual({ input: 12_000, output: 1_500, total: 13_500 });
    expect(report.totals.costUsd).toBeCloseTo(0.075, 6);
    expect(report.totals.latencyMs.p50).toBe(30);
    expect(report.totals.latencyMs.p95).toBe(100);
  });

  it('classifies 3+2 flaky triage and forces BLOCK when blocker fails, Wilson CI misses target, or budget trips', () => {
    // 1. Small-sample 4/5 pass looks like 80%, but Wilson lower bound is ~37.6% < 75% target -> BLOCK
    const smallSampleReport = buildSuiteReport({
      target: 0.75,
      cases: [
        {
          id: 'flaky-case',
          priority: 'standard',
          outcomes: [true, true, false, true, true],
          failureReasons: ['Run 3: silent empty [] hallucination'],
        },
        {
          id: 'dead-case',
          priority: 'exploratory',
          outcomes: [false, false, false],
        },
      ],
    });

    expect(smallSampleReport.gate.verdict).toBe('BLOCK');
    expect(smallSampleReport.cases[0].wilson.low).toBeCloseTo(wilson(4, 5).low, 6);
    expect(smallSampleReport.cases[0].triageLabel).toBe('flaky');
    expect(smallSampleReport.cases[1].triageLabel).toBe('consistent_fail');
    expect(smallSampleReport.totals.triageCounts).toEqual({
      consistentPass: 0,
      flaky: 1,
      consistentFail: 1,
    });

    // 2. High overall pass rate (49/50) STILL BLOCKS if 1 run of a blocker case fails
    const blockerFailCases = [
      {
        id: 'auth-blocker',
        priority: 'blocker' as const,
        outcomes: [true, true, true, true, false],
      },
      ...Array.from({ length: 9 }, (_, idx) => ({
        id: `std-${idx + 1}`,
        priority: 'standard' as const,
        outcomes: [true, true, true, true, true],
      })),
    ];
    const blockerReport = buildSuiteReport({ target: 0.7, cases: blockerFailCases });
    expect(blockerReport.gate.verdict).toBe('BLOCK');
    expect(blockerReport.gate.blockerFailures).toEqual(['auth-blocker (4/5 passed)']);
    expect(blockerReport.gate.reasons.some((r) => r.includes('Blocker case failure'))).toBe(true);

    // 3. Budget guardrail trip forces BLOCK
    const budgetTripReport = buildSuiteReport({
      target: 0.5,
      cases: [
        {
          id: 'loop-case',
          runs: Array.from({ length: 6 }, () => ({
            passed: true,
            budgetReport: {
              status: 'stopped' as const,
              stoppedBy: 'maxSteps' as const,
              usage: {
                costUsd: 0.04,
                steps: 10,
                modelTurns: 5,
                toolCalls: 5,
                elapsedMs: 120,
                retries: {},
                maxIdenticalCalls: 2,
              },
              utilisation: {
                maxCostUsd: 0.8,
                maxSteps: 1,
                maxMs: 0.1,
                maxRetriesPerTool: 0,
                maxIdenticalCalls: 0.66,
              },
              nearMisses: ['maxCostUsd', 'maxSteps'],
            },
          })),
        },
      ],
    });
    expect(budgetTripReport.gate.verdict).toBe('BLOCK');
    expect(budgetTripReport.gate.reasons.some((r) => r.includes('maxSteps'))).toBe(true);
  });

  it('computes paired baseline comparison and blocks on statistically significant regression', () => {
    const baseline: Record<string, boolean[]> = {};
    const cases = [];
    for (let i = 1; i <= 12; i++) {
      const id = `task-${i}`;
      baseline[id] = [true, true, true, true, true];
      cases.push({
        id,
        outcomes: i <= 8 ? [false, false, false, false, false] : [true, true, true, true, true],
      });
    }

    const regressed = buildSuiteReport({
      target: 0.1,
      cases,
      baseline,
    });

    expect(regressed.baselineComparison?.verdict).toBe('regressed');
    expect(regressed.baselineComparison?.delta).toBeLessThan(0);
    expect(regressed.gate.verdict).toBe('BLOCK');
    expect(regressed.gate.reasons.some((r) => r.includes('regressed'))).toBe(true);
  });

  it('renders JSON, XML-escaped JUnit XML, XSS-safe self-contained HTML with calculator link, and Markdown summary', () => {
    const xssPayload = `<script>alert("xss & 'quote'")</script>`;
    const report = buildSuiteReport({
      suiteName: `Suite <Alpha> & "Beta"`,
      mode: 'pr',
      generatedAt: '2026-12-12T12:00:00.000Z',
      target: 0.8,
      baseline: {
        'case-clean': [true, true, true],
        'case-xss': [true, true, true],
      },
      cases: [
        {
          id: 'case-clean',
          title: 'Clean trajectory check',
          priority: 'blocker',
          outcomes: [true, true, true],
        },
        {
          id: 'case-xss',
          title: `Untrusted title ${xssPayload}`,
          category: `cat<1>&"2"`,
          priority: 'standard',
          runs: [
            { passed: true, durationMs: 15, costUsd: 0.001, inputTokens: 100, outputTokens: 20 },
            {
              passed: false,
              durationMs: 42,
              costUsd: 0.002,
              inputTokens: 120,
              outputTokens: 25,
              error: `Tool error: ${xssPayload} & <failure>\u0007`,
            },
          ],
        },
      ],
    });

    // 1. JSON renderer
    const jsonText = renderReportJson(report);
    const parsedJson = JSON.parse(jsonText) as typeof report;
    expect(parsedJson.gate.verdict).toBe('BLOCK');
    expect(parsedJson.cases).toHaveLength(2);

    // 2. JUnit XML renderer (valid escaping + <failure> + Wilson & cost properties)
    const xml = renderJUnitXml(report);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<testsuite name="Suite &lt;Alpha&gt; &amp; &quot;Beta&quot;"');
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('<property name="wilson.pooled.low"');
    expect(xml).toContain('<property name="cost.totalUsd"');
    expect(xml).toContain('<failure type="EvalFailure"');
    expect(xml).not.toContain('<script>');
    expect(xml).not.toContain('\u0007');
    expect(xml).toContain('&lt;script&gt;alert(&quot;xss &amp; &apos;quote&apos;&quot;)&lt;/script&gt;');

    // 3. Self-contained HTML renderer (zero external CDNs, calculator deep-link, XSS-escaped)
    const html = renderReportHtml(report, {
      calculatorUrl: '../tools/wilson-calculator.html',
    });
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('BLOCK');
    expect(html).toContain('../tools/wilson-calculator.html#k=4&amp;n=5&amp;t=80');
    expect(html).toContain('Baseline Paired Comparison');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss &amp; &#39;quote&#39;&quot;)&lt;/script&gt;');
    expect(html).not.toMatch(/https?:\/\/(fonts\.googleapis|cdn\.|unpkg\.com|jsdelivr)/i);

    // 4. GitHub Actions Markdown summary renderer
    const md = renderMarkdownSummary(report);
    expect(md).toContain('## Agent Eval Gate: **BLOCK (FAIL)**');
    expect(md).toContain('| `case-clean` | blocker | 3/3 (100.0%) |');
    expect(md).toContain('### Baseline Comparison:');
  });

  it('writes all 4 report artifacts and appends to GITHUB_STEP_SUMMARY via CLI generator', async () => {
    const tmp = makeTempDir();
    const outDir = join(tmp, 'reports');
    const summaryFile = join(tmp, 'step-summary.md');
    const prevSummary = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryFile;

    try {
      const opts = parseReportCliArgs(['--mode=pr', `--out-dir=${outDir}`]);
      expect(opts.mode).toBe('pr');

      const cwd = resolve(import.meta.dirname, '..');
      const { report, filesWritten } = await generateEvalSuiteReport(opts, cwd);

      expect(report.gate.verdict).toBe('SHIP');
      expect(JSON.parse(readFileSync(filesWritten.json, 'utf-8')).gate.verdict).toBe('SHIP');
      expect(readFileSync(filesWritten.xml, 'utf-8')).toContain('<testsuite');
      expect(readFileSync(filesWritten.html, 'utf-8')).toContain('wilson-calculator.html');
      expect(readFileSync(summaryFile, 'utf-8')).toContain('## Agent Eval Gate: **SHIP (PASS)**');
    } finally {
      if (prevSummary === undefined) {
        delete process.env.GITHUB_STEP_SUMMARY;
      } else {
        process.env.GITHUB_STEP_SUMMARY = prevSummary;
      }
    }
  });

  it('displays pass^3 as N/A on 1-run deterministic reports instead of Wilson-low^3 0.9%', () => {
    const oneRunReport = buildSuiteReport({
      suiteName: 'Deterministic 1-Run Check',
      mode: 'pr',
      cases: [
        {
          id: 'det-001',
          priority: 'blocker',
          runs: [{ passed: true, simulated: true }],
        },
      ],
    });
    const oneRunMd = renderMarkdownSummary(oneRunReport);
    const oneRunHtml = renderReportHtml(oneRunReport);
    expect(oneRunMd).toContain('- **pass^3 Reliability:** `N/A`');
    expect(oneRunMd).not.toContain('Wilson-low^3');
    expect(oneRunMd).not.toContain('0.9%');
    expect(oneRunHtml).toContain('pass^3: N/A (1-run mode)');
    expect(oneRunHtml).toContain('pass^3: N/A (n=1)');

    const multiRunReport = buildSuiteReport({
      suiteName: 'Stochastic 3-Run Check',
      mode: 'nightly',
      cases: [
        {
          id: 'stoch-001',
          priority: 'blocker',
          runs: [{ passed: true }, { passed: true }, { passed: true }],
        },
      ],
    });
    const multiRunMd = renderMarkdownSummary(multiRunReport);
    expect(multiRunMd).toContain('unbiased across 1 task(s)');
    expect(multiRunMd).toContain('conservative Wilson-low^3');
  });

  it('supports --config=<path> to run a custom user suite without built-in refund demo cases', async () => {
    const tmp = makeTempDir();
    const outDir = join(tmp, 'reports');
    const configPath = join(tmp, 'custom.eval.config.mjs');
    writeFileSync(
      configPath,
      `export default {
  suiteName: 'Custom Team Eval Suite',
  target: 0.75,
  cases: [
    {
      id: 'team-case-001',
      title: 'Custom lookup abstention',
      priority: 'blocker',
      category: 'silent-empty',
      runs: [{ passed: true, simulated: true, costUsd: 0 }],
    },
  ],
};
`,
      'utf-8',
    );

    const exitCode = await runReportCli(
      [`--config=${configPath}`, `--out-dir=${outDir}`, '--no-history-write'],
      tmp,
    );
    expect(exitCode).toBe(0);

    const json = JSON.parse(readFileSync(join(outDir, 'eval-report.json'), 'utf-8')) as {
      suiteName: string;
      cases: Array<{ id: string }>;
    };
    const md = readFileSync(join(outDir, 'eval-summary.md'), 'utf-8');
    expect(json.suiteName).toBe('Custom Team Eval Suite');
    expect(json.cases.map((c) => c.id)).toEqual(['team-case-001']);
    expect(md).toContain('Custom Team Eval Suite');
    expect(md).not.toContain('refund-happy-001');
  });
});

describe('PII Fixture & Cassette Gate (check:pii)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-pii-gate-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes with 0 findings across all committed starter-kit test_cases/ fixtures', () => {
    const testCasesDir = resolve(import.meta.dirname, '../test_cases');
    const summary = scanFixtureDirectoriesForPii([testCasesDir]);

    expect(summary.scannedFiles).toBeGreaterThanOrEqual(5);
    expect(summary.totalFindings).toBe(0);
    expect(summary.filesWithFindings).toEqual([]);
  });

  it('detects unredacted emails, cards, API secrets, and sensitive keys in synthetic fixtures while masking samples', () => {
    const directFindings = scanValueForPii({
      customerNote: 'Reach jane.doe@corp.io or +1 415 555 0199',
      apiKey: 'plain-unredacted-key-value',
    });
    const rules = directFindings.map((f) => f.rule);
    expect(rules).toContain('EMAIL');
    expect(rules).toContain('PHONE');
    expect(rules).toContain('KEY:apikey');

    const tmp = makeTempDir();
    const cleanFile = join(tmp, 'clean.json');
    writeFileSync(
      cleanFile,
      JSON.stringify({
        id: 'clean-001',
        turns: [{ role: 'user', content: 'Refund order 1042 for <EMAIL_1>.' }],
        apiKey: '[REDACTED:apikey]',
      }),
      'utf-8',
    );

    const leakyFile = join(tmp, 'leaky-cassette.json');
    const rawSecret = ['sk', 'live', '99887766554433221100abcdef'].join('_');
    writeFileSync(
      leakyFile,
      JSON.stringify({
        cassetteVersion: 1,
        Authorization: `Bearer ${rawSecret}`,
        payload: {
          email: 'leak.user@example.org',
          card: '4111 1111 1111 1111',
        },
      }),
      'utf-8',
    );

    expect(scanFixtureFileForPii(cleanFile)).toEqual([]);

    const summary = scanFixtureDirectoriesForPii([tmp]);
    expect(summary.scannedFiles).toBe(2);
    expect(summary.cleanFiles).toBe(1);
    expect(summary.filesWithFindings).toHaveLength(1);
    expect(summary.filesWithFindings[0].filePath).toBe(leakyFile);

    const foundRules = summary.filesWithFindings[0].findings.map((f) => f.rule);
    expect(foundRules).toContain('EMAIL');
    expect(foundRules).toContain('CARD');
    expect(foundRules).toContain('KEY:authorization');

    // Ensure raw secret/email is masked in findings so CI logs never leak PII
    const serializedFindings = JSON.stringify(summary.filesWithFindings);
    expect(serializedFindings).not.toContain(rawSecret);
    expect(serializedFindings).not.toContain('leak.user@example.org');

    // CLI returns non-zero exit code on leaky directory and 0 on clean file
    const failCode = runPiiCli([tmp], tmp);
    expect(failCode).toBe(1);
  });
});
