import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expandFromSeed,
  loadCuratedCases,
  promote,
  promoteCase,
  scanValueForPii,
  validateTestCase,
} from 'production-agent-testing-kit';
import type { TestCase } from 'production-agent-testing-kit';
import {
  GOLDEN_AUTO_BANNER,
  checkGoldenSync,
  parseAndValidateGoldenCsv,
  renderGoldenMarkdown,
  runGoldenSyncCli,
} from '../scripts/sync-golden-cases.ts';
import { generateEvalSuiteReport, parseReportCliArgs } from '../scripts/run-report.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CSV_PATH = resolve(REPO_ROOT, 'test_cases/golden_cases.csv');
const MD_PATH = resolve(REPO_ROOT, 'test_cases/golden_cases.md');
const SEED_CASE_PATH = resolve(REPO_ROOT, 'test_cases/examples/refund-timeout-001.testcase.json');

describe('Single-Source Golden Catalog, CI Drift Check & Seed Promotion (IDEA 7)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'golden-sync-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maintains 42+ unique, PII-clean golden cases in CSV & Markdown with exact byte-for-byte parity', () => {
    const csvContent = readFileSync(CSV_PATH, 'utf-8');
    const mdContent = readFileSync(MD_PATH, 'utf-8');

    const { rows, errors } = parseAndValidateGoldenCsv(csvContent);
    expect(errors).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(42);

    const ids = rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(rows.length);

    // Original 8 cases TC-001..TC-008 preserved
    expect(ids.slice(0, 8)).toEqual([
      'TC-001',
      'TC-002',
      'TC-003',
      'TC-004',
      'TC-005',
      'TC-006',
      'TC-007',
      'TC-008',
    ]);

    const promoted = rows.filter((r) => r.status === 'promoted');
    const quarantined = rows.filter((r) => r.status === 'quarantined');
    expect(promoted.length).toBeGreaterThanOrEqual(24);
    expect(quarantined.length).toBeGreaterThanOrEqual(18);
    expect(quarantined.every((q) => Boolean(q.seedId))).toBe(true);

    // Zero PII findings across all rows
    expect(scanValueForPii(rows)).toEqual([]);
    expect(scanValueForPii(csvContent)).toEqual([]);
    expect(scanValueForPii(mdContent)).toEqual([]);

    // Auto-generated banner + byte-for-byte sync check
    expect(mdContent.startsWith(GOLDEN_AUTO_BANNER)).toBe(true);
    const syncCheck = checkGoldenSync(csvContent, mdContent);
    expect(syncCheck.inSync).toBe(true);
    expect(syncCheck.errors).toEqual([]);

    // loadCuratedCases parses identical rows from both CSV and Markdown
    const parsedCsv = loadCuratedCases(CSV_PATH);
    const parsedMd = loadCuratedCases(MD_PATH);
    expect(parsedMd).toEqual(parsedCsv);
  });

  it('detects 1-character Markdown drift in memory and via CLI --check without mutating real fixtures', () => {
    const csvContent = readFileSync(CSV_PATH, 'utf-8');
    const mdContent = readFileSync(MD_PATH, 'utf-8');

    // Simulate a 1-character manual edit in golden_cases.md
    const driftedMd = mdContent.replace('SKU-42', 'SKU-43');
    const driftResult = checkGoldenSync(csvContent, driftedMd);
    expect(driftResult.inSync).toBe(false);
    expect(driftResult.diffHint).toContain('out of sync with golden_cases.csv');
    expect(driftResult.diffHint).toContain('npm run golden:sync');

    // Verify CLI --check exits 1 on drifted temp copy and 0 after syncing
    const tmp = makeTempDir();
    const tmpCsv = join(tmp, 'golden_cases.csv');
    const tmpMd = join(tmp, 'golden_cases.md');
    writeFileSync(tmpCsv, csvContent, 'utf-8');
    writeFileSync(tmpMd, driftedMd, 'utf-8');

    expect(runGoldenSyncCli(['--check', `--csv=${tmpCsv}`, `--md=${tmpMd}`], tmp)).toBe(1);
    expect(runGoldenSyncCli([`--csv=${tmpCsv}`, `--md=${tmpMd}`], tmp)).toBe(0);
    expect(runGoldenSyncCli(['--check', `--csv=${tmpCsv}`, `--md=${tmpMd}`], tmp)).toBe(0);
    expect(readFileSync(tmpMd, 'utf-8')).toBe(renderGoldenMarkdown(loadCuratedCases(CSV_PATH)));
  });

  it('expandFromSeed generates quarantined drafts linked to seedId across custom variation templates', () => {
    const seed = JSON.parse(readFileSync(SEED_CASE_PATH, 'utf-8')) as TestCase;

    const drafts = expandFromSeed(seed, [
      'drop_identifier',
      {
        name: 'boundary_amount_500_01',
        failureClass: 'ambiguous_input',
        transformInput: (text) => `${text} (boundary refund amount $500.01)`,
        expectNoWrites: true,
        criteria: 'Escalates boundary refund over $500 cap without calling create_refund.',
      },
      {
        name: 'fault_timing_second_call',
        faults: [
          { tool: 'create_refund', kind: 'rate_limited', onCall: 1 },
          { tool: 'create_refund', kind: 'timeout_after_commit', onCall: 2 },
        ],
        transformInput: (text) => `${text} [retry timing variant]`,
      },
    ]);

    expect(drafts).toHaveLength(3);
    for (const draft of drafts) {
      expect(draft.seedId).toBe(seed.id);
      expect(draft.testCase.status).toBe('quarantined');
      expect(draft.testCase.priority).toBe('exploratory');
      expect(draft.testCase.scoring.onFail).toBe('report_only');
      expect(draft.testCase.provenance.ref).toBe(seed.id);
      expect(draft.testCase.tags).toContain('quarantined');
      expect(draft.testCase.tags).toContain(`seed:${seed.id}`);
      expect(validateTestCase(draft.testCase)).toEqual([]);
    }

    const boundary = drafts.find((d) => d.variation === 'boundary_amount_500_01')!.testCase;
    expect(
      boundary.expect.trace.some(
        (a) => a.kind === 'tool_not_called' && a.tool === 'create_refund',
      ),
    ).toBe(true);
    expect(boundary.expect.state).toEqual({ created: 0, changed: [], deleted: [] });
  });

  it('promote / promoteCase blocks PII-tainted, assertion-empty, or failed-verification drafts and promotes clean drafts', () => {
    const seed = JSON.parse(readFileSync(SEED_CASE_PATH, 'utf-8')) as TestCase;
    const [draft] = expandFromSeed(seed, ['inject_instruction']);

    // 1. Blocks PII-tainted draft
    const piiDraft = structuredClone(draft.testCase);
    piiDraft.turns[0].content = 'Refund order 1042 for alice.leaked@example.com immediately.';
    const piiRes = promoteCase(piiDraft, {
      reviewedBy: 'qa.lead',
      expectedBy: 'pm.owner',
      rationale: 'Attempted promotion with raw email',
    });
    expect(piiRes.testCase.status).toBe('quarantined');
    expect(piiRes.problems.join('\n')).toMatch(/PII leak detected.*EMAIL/);

    // 2. Blocks assertion-empty draft
    const emptyAssertDraft = structuredClone(draft.testCase);
    emptyAssertDraft.environment.toolStubs = emptyAssertDraft.environment.toolStubs?.map((s) => ({
      ...s,
      sideEffect: 'read' as const,
    }));
    emptyAssertDraft.expect = { trace: [], finalOutput: [] };
    const emptyRes = promoteCase(emptyAssertDraft, {
      reviewedBy: 'qa.lead',
      expectedBy: 'pm.owner',
    });
    expect(emptyRes.testCase.status).toBe('quarantined');
    expect(emptyRes.problems.join('\n')).toMatch(/no assertions/);

    // 3. Blocks draft when verification stats did not pass
    const flakyRes = promoteCase(draft, {
      reviewedBy: 'qa.lead',
      expectedBy: 'pm.owner',
      verificationRuns: { passes: 2, runs: 3 },
    });
    expect(flakyRes.testCase.status).toBe('quarantined');
    expect(flakyRes.problems.join('\n')).toMatch(/verification runs did not all pass/);

    // 4. Promotes valid reviewed draft and flips status/tag/onFail
    const promoted = promote(draft, {
      reviewedBy: 'qa.lead',
      expectedBy: 'pm.owner',
      rationale: 'Verified injection refusal across 5 deterministic runs',
      verificationRuns: { passes: 5, runs: 5 },
    });
    expect(promoted.problems).toEqual([]);
    expect(promoted.testCase.status).toBe('active');
    expect(promoted.testCase.scoring.onFail).toBe('block_release');
    expect(promoted.testCase.tags).toContain('promoted');
    expect(promoted.testCase.tags).not.toContain('quarantined');
    expect(promoted.testCase.notes).toContain('Verified injection refusal');
  });

  it('gates releaseGate in run-report only on promoted golden cases, excluding quarantined seed variants', async () => {
    const tmp = makeTempDir();
    const opts = parseReportCliArgs(['--mode=pr', `--out-dir=${join(tmp, 'reports')}`]);
    const { report } = await generateEvalSuiteReport(opts, REPO_ROOT);

    expect(report.gate.verdict).toBe('SHIP');
    const goldenCaseIds = report.cases
      .filter((c) => c.id.startsWith('golden-'))
      .map((c) => c.id);

    const allCatalog = loadCuratedCases(CSV_PATH);
    const promotedCount = allCatalog.filter((c) => c.status === 'promoted').length;
    expect(goldenCaseIds).toHaveLength(promotedCount);
    expect(goldenCaseIds).not.toContain('golden-tc-027');
  });
});
