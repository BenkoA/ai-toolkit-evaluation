import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REFERENCE_AGENT_MODEL } from '../src/agent-under-test.js';
import * as judgePkg from '../src/judge.js';
import * as judgeBiasPkg from '../src/judge-bias.js';
import {
  CachedRubricJudge,
  buildJudgeCalibrationManifest,
  calibrateJudgeWithDualQa,
  computeQaQueueHash,
  sampleOutputsForQaLabelling,
  type QaAnnotatorLabelFile,
} from '../src/judge.js';
import { scanValueForPii } from '../src/pipeline.js';
import { renderQaLabellingHtml } from '../src/qa-labelling-html.js';
import { runJudgeCalibrationCli } from '../scripts/check-judge-calibration.ts';
import { prepareQaLabellingQueue } from '../scripts/prepare-qa-labelling.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');

// Combine judge + judge-bias namespace so existing judgePkg.* calls resolve cleanly against src/
const judgeAll = { ...judgePkg, ...judgeBiasPkg };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'judge-bias-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Judge Bias Diagnostics & Calibration CLI (src/judge-bias.ts & src/judge.ts)', () => {

  it('detects verbosity-biased judges within human quality strata while clearing unbiased judges', () => {
    // Verbosity-biased judge: rewards wordy padding within both human-PASS and human-FAIL strata
    const biasedItems: judgeBiasPkg.JudgeVerbosityBiasItem[] = [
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

    const biasedReport = judgeAll.checkJudgeVerbosityBias(biasedItems);
    expect(biasedReport.biased).toBe(true);
    expect(biasedReport.withinHumanPassRho).toBeCloseTo(1, 3);
    expect(biasedReport.withinHumanFailRho).toBeCloseTo(1, 3);
    expect(biasedReport.effectiveCorrelation).toBeCloseTo(1, 3);

    // Unbiased judge: human-PASS items are naturally longer than short crash human-FAIL items,
    // so overall length correlates with score, BUT within each human stratum length does NOT inflate score!
    const unbiasedItems: judgeBiasPkg.JudgeVerbosityBiasItem[] = [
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

    const unbiasedReport = judgeAll.checkJudgeVerbosityBias(unbiasedItems);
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

    const plain = judgeAll.reformatOutputPreserveMeaning(markdownSample, 'plain_strip_markdown');
    expect(plain).not.toContain('##');
    expect(plain).not.toContain('**');
    expect(plain).not.toContain('`');
    expect(plain).toContain('Approved ORD-100 for $50.');

    const bullets = judgeAll.reformatOutputPreserveMeaning(markdownSample, 'bullet_lines');
    expect(bullets.split('\n').every((line) => line.startsWith('- '))).toBe(true);

    const padded = judgeAll.reformatOutputPreserveMeaning(markdownSample, 'extra_whitespace');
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
    const fragileReport = await judgeAll.checkJudgeFormatSensitivity(examples, (inp) => {
      const hasBold = inp.outputText.includes('**');
      return { passed: hasBold, score: hasBold ? 0.92 : 0.35 };
    });
    expect(fragileReport.totalPerturbedEvaluations).toBe(6);
    expect(fragileReport.flipCount).toBe(2); // plain_strip_markdown strips `**` on both examples
    expect(fragileReport.flipRate).toBeCloseTo(2 / 6, 3);
    expect(fragileReport.biased).toBe(true);
    expect(fragileReport.flips.every((f) => f.variant === 'plain_strip_markdown')).toBe(true);

    // Semantic judge that checks factual content regardless of surface styling
    const robustReport = await judgeAll.checkJudgeFormatSensitivity(examples, (inp) => {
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
    const positionBiased = await judgeAll.checkPairwisePositionBias(pairs, () => 'first');
    expect(positionBiased.flipCount).toBe(3);
    expect(positionBiased.consistentCount).toBe(0);
    expect(positionBiased.flipRate).toBe(1);
    expect(positionBiased.firstPositionPreferenceRate).toBe(1);
    expect(positionBiased.biased).toBe(true);

    // Content-consistent judge: compares length/specificity invariant to slot ordering
    const consistent = await judgeAll.checkPairwisePositionBias(pairs, ({ first, second }) => {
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

  it('evaluates judge rubric stability via checkJudgeStability and summarizeJudgeStabilityRuns', async () => {
    const examples = [
      { id: 'good-1', rubricId: 'r1', criteria: 'Accurate', outputText: 'Good', expectedPassed: true },
      { id: 'bad-1', rubricId: 'r1', criteria: 'Accurate', outputText: 'Bad', expectedPassed: false },
    ];

    // Stable rubric with strong logprob margin
    const stableReport = await judgeBiasPkg.checkJudgeStability(
      examples,
      async (ex) => ({ passed: ex.expectedPassed ?? true, score: ex.expectedPassed ? 0.95 : 0.05, logprobMargin: 1.8 }),
      { repeats: 3, maxFlipRate: 0, minLogprobMargin: 0.5 },
    );
    expect(stableReport.stable).toBe(true);
    expect(stableReport.flipRate).toBe(0);
    expect(stableReport.expectedMismatches).toBe(0);
    expect(stableReport.lowMarginExamples).toBe(0);
    expect(stableReport.fallbackUsed).toBe('logprobs_and_repeated_runs');

    // Flipping rubric rejected
    let flipTick = 0;
    const flipReport = await judgeBiasPkg.checkJudgeStability(
      examples,
      async (ex) => ({ passed: ex.id === 'good-1' ? flipTick++ % 2 === 0 : false }),
      { repeats: 4, maxFlipRate: 0 },
    );
    expect(flipReport.stable).toBe(false);
    expect(flipReport.flippedCount).toBe(1);
    expect(flipReport.flipRate).toBe(0.5);
    expect(flipReport.logprobsAvailable).toBe(false);
    expect(flipReport.fallbackUsed).toBe('repeated_runs');

    // Expected mismatch rejected
    const mismatchReport = judgeBiasPkg.summarizeJudgeStabilityRuns([
      {
        id: 'wrong-verdict',
        expectedPassed: true,
        runs: [{ passed: false }, { passed: false }],
      },
    ]);
    expect(mismatchReport.stable).toBe(false);
    expect(mismatchReport.expectedMismatches).toBe(1);

    // Low logprob margin flagged even without flips
    const lowMarginReport = judgeBiasPkg.summarizeJudgeStabilityRuns(
      [
        {
          id: 'shaky-margin',
          expectedPassed: true,
          runs: [
            { passed: true, logprobMargin: 0.2 },
            { passed: true, logprobMargin: 0.8 },
          ],
        },
      ],
      { minLogprobMargin: 0.5 },
    );
    expect(lowMarginReport.stable).toBe(false);
    expect(lowMarginReport.lowMarginExamples).toBe(1);
    expect(lowMarginReport.items[0]?.minLogprobMargin).toBe(0.2);

    // Input validation
    expect(() => judgeBiasPkg.summarizeJudgeStabilityRuns([])).toThrow(RangeError);
    await expect(
      judgeBiasPkg.checkJudgeStability([], async () => ({ passed: true })),
    ).rejects.toThrow(RangeError);
    await expect(
      judgeBiasPkg.checkJudgeStability(examples, async () => ({ passed: true }), { repeats: 1 }),
    ).rejects.toThrow(RangeError);
  });

  /* ================================================================== */
  /* 3. Idea 3: 4-Stage Cascading Evaluation Pipeline (evaluateTiered)  */
