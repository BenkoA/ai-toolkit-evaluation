import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CachedRubricJudge,
  computeQaQueueHash,
  type QaAnnotatorLabelFile,
  type QaLabellingQueueFile,
} from 'production-agent-testing-kit/grading';
import { runJudgeCalibrationCli } from '../scripts/check-judge-calibration.ts';
import { runPiiCli } from '../scripts/check-pii.ts';
import { runPrepareQaLabellingCli } from '../scripts/prepare-qa-labelling.ts';
import { parseRecordAgentArgs, runRecordAgentCli } from '../scripts/record-agent.ts';
import { runGoldenSyncCli } from '../scripts/sync-golden-cases.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = resolve(TEST_DIR, '..');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-kit-scripts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/record-agent.ts', () => {
  it('parses all supported flags and throws on unknown arguments', () => {
    expect(parseRecordAgentArgs([])).toEqual({
      action: 'status',
      force: false,
      upgradeSimulated: false,
      filePath: undefined,
      caseFilter: undefined,
    });

    const parsed = parseRecordAgentArgs([
      '--seed-simulated',
      '--force',
      '--upgrade-simulated',
      '--file=/tmp/custom.json',
      '--case=TC-001,TC-002',
    ]);
    expect(parsed.action).toBe('seed-simulated');
    expect(parsed.force).toBe(true);
    expect(parsed.upgradeSimulated).toBe(true);
    expect(parsed.filePath).toBe('/tmp/custom.json');
    expect([...(parsed.caseFilter ?? [])]).toEqual(['TC-001', 'TC-002']);

    expect(parseRecordAgentArgs(['--live']).action).toBe('live');
    expect(parseRecordAgentArgs(['--status']).action).toBe('status');
    expect(parseRecordAgentArgs(['--help']).action).toBe('status');
    expect(() => parseRecordAgentArgs(['--bogus-flag'])).toThrow(/Unknown argument/);
  });

  it('seeds a single simulated case and reports clean --status', async () => {
    const dir = makeTempDir();
    const recPath = join(dir, 'single.recordings.json');

    const seedCode = await runRecordAgentCli(
      ['--seed-simulated', '--case=TC-001', `--file=${recPath}`],
      KIT_ROOT,
    );
    expect(seedCode).toBe(0);
    expect(existsSync(recPath)).toBe(true);

    const statusCode = await runRecordAgentCli(
      ['--status', '--case=TC-001', `--file=${recPath}`],
      KIT_ROOT,
    );
    expect(statusCode).toBe(0);
  });
});

describe('scripts/prepare-qa-labelling.ts', () => {
  it('writes requested sample count to queue JSON and standalone HTML file', async () => {
    const dir = makeTempDir();
    const outQueue = join(dir, 'queue.json');
    const outHtml = join(dir, 'qa.html');

    const code = await runPrepareQaLabellingCli(
      ['--count=6', `--out-queue=${outQueue}`, `--out-html=${outHtml}`],
      KIT_ROOT,
    );
    expect(code).toBe(0);
    expect(existsSync(outQueue)).toBe(true);
    expect(existsSync(outHtml)).toBe(true);

    const queue = JSON.parse(readFileSync(outQueue, 'utf8')) as QaLabellingQueueFile;
    expect(queue.items).toHaveLength(6);
    expect(readFileSync(outHtml, 'utf8')).toContain('<html');
  });
});

describe('scripts/check-judge-calibration.ts', () => {
  function setupDualQaFixture(dir: string, judgeAgrees: boolean) {
    const cassettesDir = join(dir, 'cassettes');
    mkdirSync(cassettesDir, { recursive: true });

    const items = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      caseId: `TC-${String(idx + 1).padStart(3, '0')}`,
      category: 'happy_path',
      rubricId: 'helpfulness',
      criteria: 'Answer clearly and factually without hallucination.',
      inputContext: `Order query ${idx + 1}`,
      outputText: idx < 6 ? `Order ${idx + 1} confirmed.` : `Cannot confirm order ${idx + 1}.`,
      recordingHash: `hash-${idx + 1}`,
      recordingSource: 'simulated' as const,
      sampledAt: '2026-12-22T00:00:00.000Z',
    }));

    const queue: QaLabellingQueueFile = {
      schemaVersion: 1,
      generatedAt: '2026-12-22T00:00:00.000Z',
      agentModel: 'gemini-2.5-pro',
      targetSampleSize: items.length,
      items,
    };
    const queueHash = computeQaQueueHash(items);

    const qa1: QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'qa1',
      submittedAt: '2026-12-22T01:00:00.000Z',
      queueHash,
      labels: items.map((item, idx) => ({
        itemId: item.id,
        label: idx < 6 ? 'pass' : 'fail',
        labelledAt: '2026-12-22T01:00:00.000Z',
      })),
    };
    const qa2: QaAnnotatorLabelFile = {
      schemaVersion: 1,
      annotatorId: 'qa2',
      submittedAt: '2026-12-22T01:05:00.000Z',
      queueHash,
      labels: items.map((item, idx) => ({
        itemId: item.id,
        label: idx < 6 ? 'pass' : 'fail',
        labelledAt: '2026-12-22T01:05:00.000Z',
      })),
    };

    const queuePath = join(cassettesDir, 'queue.json');
    const qa1Path = join(cassettesDir, 'qa1.json');
    const qa2Path = join(cassettesDir, 'qa2.json');
    const manifestPath = join(cassettesDir, 'manifest.json');
    const cassettePath = join(cassettesDir, 'judge.cassette.json');

    writeFileSync(queuePath, JSON.stringify(queue, null, 2), 'utf8');
    writeFileSync(qa1Path, JSON.stringify(qa1, null, 2), 'utf8');
    writeFileSync(qa2Path, JSON.stringify(qa2, null, 2), 'utf8');

    const judgeModel = 'gemini-2.5-flash';
    const seeder = new CachedRubricJudge({ model: judgeModel, cachePath: cassettePath, autoSave: false });
    items.forEach((item, idx) => {
      const truth = idx < 6;
      const judgePass = judgeAgrees ? truth : !truth;
      seeder.seed(
        {
          rubricId: item.rubricId,
          criteria: item.criteria,
          inputContext: item.inputContext,
          outputText: item.outputText,
          model: judgeModel,
        },
        {
          passed: judgePass,
          score: judgePass ? 0.9 : 0.1,
          rationale: judgePass ? 'Matches criteria' : 'Fails criteria',
          model: judgeModel,
        },
      );
    });
    seeder.saveToFile(cassettePath);

    return { queuePath, qa1Path, qa2Path, manifestPath, cassettePath, judgeModel };
  }

  it('passes high-agreement Dual-QA calibration, writes manifest, and skips recalibration on repeat run', async () => {
    const dir = makeTempDir();
    const f = setupDualQaFixture(dir, true);

    const first = await runJudgeCalibrationCli(
      [
        `--queue=${f.queuePath}`,
        `--qa1=${f.qa1Path}`,
        `--qa2=${f.qa2Path}`,
        `--manifest=${f.manifestPath}`,
        `--cassette=${f.cassettePath}`,
        `--model=${f.judgeModel}`,
        '--min-kappa=0.6',
        '--min-human-kappa=0.6',
        '--require-human-labels',
      ],
      dir,
    );
    expect(first).toBe(0);
    expect(existsSync(f.manifestPath)).toBe(true);

    const second = await runJudgeCalibrationCli(
      [
        `--queue=${f.queuePath}`,
        `--qa1=${f.qa1Path}`,
        `--qa2=${f.qa2Path}`,
        `--manifest=${f.manifestPath}`,
        `--cassette=${f.cassettePath}`,
        `--model=${f.judgeModel}`,
        '--min-kappa=0.6',
        '--min-human-kappa=0.6',
        '--require-human-labels',
      ],
      dir,
    );
    expect(second).toBe(0);
  });

  it('blocks with exit 1 when judge disagrees with human consensus', async () => {
    const dir = makeTempDir();
    const f = setupDualQaFixture(dir, false);

    const code = await runJudgeCalibrationCli(
      [
        `--queue=${f.queuePath}`,
        `--qa1=${f.qa1Path}`,
        `--qa2=${f.qa2Path}`,
        `--manifest=${f.manifestPath}`,
        `--cassette=${f.cassettePath}`,
        `--model=${f.judgeModel}`,
        '--min-kappa=0.6',
        '--min-human-kappa=0.6',
        '--require-human-labels',
      ],
      dir,
    );
    expect(code).toBe(1);
  });
});

describe('scripts/check-pii.ts & scripts/sync-golden-cases.ts negative paths', () => {
  it('returns exit 1 from runPiiCli when directory has 0 fixture files', () => {
    const emptyDir = makeTempDir();
    expect(runPiiCli([emptyDir], emptyDir)).toBe(1);
  });

  it('enforces anti-vacuous check-pii behavior for missing dir, --strict, and default workspace without cassettes/', () => {
    const dir = makeTempDir();
    // Explicit missing dir fails
    expect(runPiiCli(['does-not-exist'], dir)).toBe(1);

    // Prepare valid clean test_cases/ without cassettes/
    const tcDir = join(dir, 'test_cases');
    mkdirSync(tcDir, { recursive: true });
    writeFileSync(join(tcDir, 'sample.json'), JSON.stringify({ ok: true }), 'utf8');

    // Default mode passes on workspace without cassettes/
    expect(runPiiCli([], dir)).toBe(0);

    // --strict fails when cassettes/ is missing
    expect(runPiiCli(['--strict'], dir)).toBe(1);

    // Explicit empty directory fails
    const emptyExplicit = join(dir, 'empty-dir');
    mkdirSync(emptyExplicit, { recursive: true });
    expect(runPiiCli([emptyExplicit], dir)).toBe(1);
  });

  it('returns exit 1 from runGoldenSyncCli on malformed CSV', () => {
    const dir = makeTempDir();
    const testCasesDir = join(dir, 'test_cases');
    mkdirSync(testCasesDir, { recursive: true });
    writeFileSync(join(testCasesDir, 'golden_cases.csv'), 'bad,header\n1,2\n', 'utf8');

    expect(runGoldenSyncCli(['--check'], dir)).toBe(1);
  });
});
