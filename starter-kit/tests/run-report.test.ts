import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateEvalSuiteReport, parseReportCliArgs, runReportCli } from '../scripts/run-report.ts';
import { buildSuiteReport, renderReportHtml } from '../src/report.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

describe('Suite Report Runner (src/run-report.ts)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'run-report-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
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

  it('parses all CLI flags and rejects invalid mode, target, and budget values', () => {
    const defaults = parseReportCliArgs([]);
    expect(defaults.mode).toBe('pr');
    expect(defaults.target).toBe(0.8);
    expect(defaults.outDir).toBe('reports');

    const nightly = parseReportCliArgs([
      'nightly',
      '--out-dir=custom-out',
      '--target=0.92',
      '--budget=2.5',
      '--enforce-gate',
      '--require-real-evidence',
      '--record',
      '--changed-only',
      '--history=hist.json',
      '--no-history-write',
      '--include-quarantined',
      '--baseline=base.json',
      '--pr-diff-out=diff.md',
      '--config=eval.config.ts',
    ]);
    expect(nightly).toMatchObject({
      mode: 'nightly',
      explicitMode: true,
      outDir: 'custom-out',
      target: 0.92,
      explicitTarget: true,
      budgetCapUsd: 2.5,
      enforceGate: true,
      requireRealEvidence: true,
      record: true,
      changedOnly: true,
      historyPath: 'hist.json',
      noHistoryWrite: true,
      includeQuarantined: true,
      baselinePath: 'base.json',
      prDiffOutPath: 'diff.md',
      configPath: 'eval.config.ts',
    });

    const prPositional = parseReportCliArgs(['pr', '--out-dir=']);
    expect(prPositional.mode).toBe('pr');
    expect(prPositional.outDir).toBe('reports');

    expect(() => parseReportCliArgs(['--mode=staging'])).toThrow(/Unsupported --mode/);
    expect(() => parseReportCliArgs(['--target=1.5'])).toThrow(/Invalid --target/);
    expect(() => parseReportCliArgs(['--target=-0.1'])).toThrow(/Invalid --target/);
    expect(() => parseReportCliArgs(['--budget=-1'])).toThrow(/Invalid --budget/);
    expect(() => parseReportCliArgs(['--budget=not-a-num'])).toThrow(/Invalid --budget/);
  });

  it('writes trend-dashboard.html alongside eval-report.html when history is saved and omits it with --no-history-write', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'eval.config.mjs');
    writeFileSync(
      configPath,
      `export default {
        suiteName: 'Trend Artifact Suite',
        target: 0.2,
        cases: [
          { id: 'c-1', title: 'Case 1', priority: 'blocker', outcomes: [true, true, true] },
        ],
      };`,
      'utf8',
    );

    const logs: string[] = [];
    const exitWithHistory = await runReportCli(
      [`--config=${configPath}`, '--out-dir=out-with-history', '--history=out-with-history/history.json'],
      dir,
      { log: (m) => logs.push(m), error: (m) => logs.push(m) },
    );
    expect(exitWithHistory).toBe(0);
    expect(existsSync(join(dir, 'out-with-history/trend-dashboard.html'))).toBe(true);
    expect(logs.join('\n')).toContain('trend-dashboard.html');

    const exitNoHistory = await runReportCli(
      [`--config=${configPath}`, '--out-dir=out-no-history', '--no-history-write'],
      dir,
      { log: () => {}, error: () => {} },
    );
    expect(exitNoHistory).toBe(0);
    expect(existsSync(join(dir, 'out-no-history/trend-dashboard.html'))).toBe(false);
  });
});
