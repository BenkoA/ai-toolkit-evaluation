import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderQaLabellingHtml } from 'production-agent-testing-kit/ci';
import {
  CachedRubricJudge,
  JUDGE_PROMPT_VERSION,
  buildJudgeCalibrationManifest,
  calibrateJudgeWithDualQa,
  computeJudgeCalibrationSpecHash,
  computeQaLabelsHash,
  createFetchJudgeTransport,
  needsJudgeRecalibration,
  type JudgeCalibrationManifest,
  type QaAnnotatorLabelFile,
  type QaLabellingQueueFile,
} from 'production-agent-testing-kit/grading';
import { prepareQaLabellingQueue } from './prepare-qa-labelling.ts';

export async function runJudgeCalibrationCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const isLive = argv.includes('--live');
  const requireHumanLabels = argv.includes('--require-human-labels');
  const minHumanKappaArg = argv.find((a) => a.startsWith('--min-human-kappa='));
  const minHumanKappa = minHumanKappaArg ? Number(minHumanKappaArg.split('=')[1]) : 0.6;
  const minKappaArg = argv.find((a) => a.startsWith('--min-kappa='));
  const minKappa = minKappaArg ? Number(minKappaArg.split('=')[1]) : 0.6;
  const maxVerbosityArg = argv.find((a) => a.startsWith('--max-verbosity-corr='));
  const maxVerbosityCorr = maxVerbosityArg ? Number(maxVerbosityArg.split('=')[1]) : undefined;
  const providerArg = argv.find((a) => a.startsWith('--provider='));
  const provider = (providerArg ? providerArg.split('=')[1] : 'gemini') as
    | 'openai'
    | 'anthropic'
    | 'gemini';
  const modelArg = argv.find((a) => a.startsWith('--model='));
  // Independent of reference agent model ('gemini-2.5-pro')
  const model = modelArg ? modelArg.split('=')[1]! : 'gemini-2.5-flash';

  const queueArg = argv.find((a) => a.startsWith('--queue='));
  const qa1Arg = argv.find((a) => a.startsWith('--qa1='));
  const qa2Arg = argv.find((a) => a.startsWith('--qa2='));
  const manifestArg = argv.find((a) => a.startsWith('--manifest='));
  const cassetteArg = argv.find((a) => a.startsWith('--cassette='));

  const queuePath = resolve(
    cwd,
    queueArg ? queueArg.slice('--queue='.length) : 'cassettes/qa_labelling_queue.json',
  );
  const htmlPath = resolve(cwd, 'reports/qa-labelling.html');
  const qa1Path = resolve(
    cwd,
    qa1Arg ? qa1Arg.slice('--qa1='.length) : 'cassettes/qa_labels_qa1.json',
  );
  const qa2Path = resolve(
    cwd,
    qa2Arg ? qa2Arg.slice('--qa2='.length) : 'cassettes/qa_labels_qa2.json',
  );
  const manifestPath = resolve(
    cwd,
    manifestArg
      ? manifestArg.slice('--manifest='.length)
      : 'cassettes/judge_calibration.manifest.json',
  );
  const cassettePath = resolve(
    cwd,
    cassetteArg
      ? cassetteArg.slice('--cassette='.length)
      : 'cassettes/judge_calibration_live.cassette.json',
  );

  let queue: QaLabellingQueueFile;
  if (!existsSync(queuePath)) {
    const prepared = await prepareQaLabellingQueue({
      cwd,
      queueOutPath: queuePath,
      htmlOutPath: htmlPath,
    });
    queue = prepared.queue;
  } else {
    queue = JSON.parse(readFileSync(queuePath, 'utf8')) as QaLabellingQueueFile;
    if (!existsSync(htmlPath)) {
      mkdirSync(dirname(htmlPath), { recursive: true });
      writeFileSync(htmlPath, renderQaLabellingHtml(queue), 'utf8');
    }
  }

  const foundQaFiles = [qa1Path, qa2Path].filter((p) => existsSync(p));
  const relHtml = relative(cwd, htmlPath) || 'reports/qa-labelling.html';
  const relQa1 = relative(cwd, qa1Path) || 'cassettes/qa_labels_qa1.json';
  const relQa2 = relative(cwd, qa2Path) || 'cassettes/qa_labels_qa2.json';

  if (foundQaFiles.length < 2) {
    console.log(
      `[Judge Calibration] STATUS: PENDING_HUMAN_LABELS (found ${foundQaFiles.length}/2 QA label files). Synthetic calibration dataset removed. ${queue.items.length} recorded outputs ready for 2 QAs in ${relHtml} -> export to ${relQa1} and ${relQa2}.`,
    );
    return requireHumanLabels ? 1 : 0;
  }

  const qa1 = JSON.parse(readFileSync(qa1Path, 'utf8')) as QaAnnotatorLabelFile;
  const qa2 = JSON.parse(readFileSync(qa2Path, 'utf8')) as QaAnnotatorLabelFile;

  const previousManifest: JudgeCalibrationManifest | null = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as JudgeCalibrationManifest)
    : null;

  const labelsHash = computeQaLabelsHash(qa1, qa2);
  const currentSpecHash = computeJudgeCalibrationSpecHash({
    judgeModel: model,
    promptVersion: JUDGE_PROMPT_VERSION,
    labelsHash,
  });
  const willRecalibrate = needsJudgeRecalibration(previousManifest, currentSpecHash);

  const judge = new CachedRubricJudge({
    model,
    cachePath: cassettePath,
    strictReplay: !isLive && willRecalibrate,
    autoSave: isLive,
    transport: isLive ? createFetchJudgeTransport({ provider, model }) : undefined,
  });

  const report = await calibrateJudgeWithDualQa(queue, qa1, qa2, judge, {
    minHumanKappa,
    targetJudgeKappa: minKappa,
    model,
    previousManifest,
  });

  const ceilingPct =
    report.ceilingAttainmentRatio !== null
      ? `${(report.ceilingAttainmentRatio * 100).toFixed(1)}% of Human Ceiling`
      : 'N/A (human ceiling <= 0)';

  const verbosityNote = report.verbosityBias
    ? ` | Verbosity ρ = ${report.verbosityBias.effectiveCorrelation.toFixed(3)} (${report.verbosityBias.biased ? 'BIASED' : 'OK'})`
    : '';

  const summaryLine = `Human-Human Ceiling κ = ${report.humanInterAnnotatorKappa.toFixed(3)} (95% CI [${report.humanKappaCi95.low.toFixed(3)}, ${report.humanKappaCi95.high.toFixed(3)}], min ${report.minHumanKappa.toFixed(2)}) | Judge Consensus κ = ${report.judgeConsensusKappa.toFixed(3)} (${ceilingPct}, target >= ${report.effectiveTargetKappa.toFixed(3)}) | Paired=${report.pairedCount}, Consensus=${report.consensusCount} | Recalibrated=${report.recalibrated} (Live $${report.costSummary.liveCostUsd.toFixed(4)}, Cached=${report.costSummary.cachedCount})${verbosityNote}`;

  const verbosityBlocked =
    maxVerbosityCorr !== undefined &&
    report.verbosityBias !== undefined &&
    Math.abs(report.verbosityBias.effectiveCorrelation) > maxVerbosityCorr;

  if (!report.passed || verbosityBlocked) {
    console.error(`[Judge Calibration] BLOCKED: ${summaryLine}`);
    if (verbosityBlocked && report.verbosityBias) {
      console.error(
        `  - Verbosity correlation |${report.verbosityBias.effectiveCorrelation.toFixed(3)}| exceeded --max-verbosity-corr=${maxVerbosityCorr.toFixed(2)}`,
      );
    }
    for (const d of report.disagreements.slice(0, 10)) {
      console.error(
        `  - ${d.id} (${d.caseId}): consensus=${d.consensusLabel ? 'PASS' : 'FAIL'} vs judge=${d.judgeLabel ? 'PASS' : 'FAIL'} (${d.judgeRationale ?? 'no rationale'})`,
      );
    }
    return 1;
  }

  if (report.recalibrated || !existsSync(manifestPath)) {
    mkdirSync(dirname(manifestPath), { recursive: true });
    const manifest = buildJudgeCalibrationManifest(report, { judgeModel: model });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  console.log(`[Judge Calibration] PASS: ${summaryLine}`);
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runJudgeCalibrationCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error('[check:judge] ERROR:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
