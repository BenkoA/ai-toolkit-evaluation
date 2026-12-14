import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CachedRubricJudge,
  calibrateJudge,
  createFetchJudgeTransport,
  type JudgeCalibrationExample,
} from 'production-agent-testing-kit/judge';

export async function runJudgeCalibrationCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const isLive = argv.includes('--live');
  const minKappaArg = argv.find((a) => a.startsWith('--min-kappa='));
  const minKappa = minKappaArg ? Number(minKappaArg.split('=')[1]) : 0.6;
  const providerArg = argv.find((a) => a.startsWith('--provider='));
  const provider = (providerArg ? providerArg.split('=')[1] : 'openai') as 'openai' | 'anthropic' | 'gemini';
  const modelArg = argv.find((a) => a.startsWith('--model='));
  const model = modelArg ? modelArg.split('=')[1] : 'gpt-4.1-mini';

  const datasetPath = resolve(cwd, 'cassettes/judge_calibration.dataset.json');
  const cassettePath = resolve(cwd, 'cassettes/judge_calibration.cassette.json');
  const examples = JSON.parse(readFileSync(datasetPath, 'utf8')) as JudgeCalibrationExample[];

  const judge = new CachedRubricJudge({
    model,
    cachePath: cassettePath,
    strictReplay: !isLive,
    autoSave: isLive,
    transport: isLive ? createFetchJudgeTransport({ provider, model }) : undefined,
  });

  const report = await calibrateJudge(examples, judge, { minKappa, model });
  const { tp, tn, fp, fn } = report.confusionMatrix;

  if (!report.passed) {
    console.error(
      `[check:judge] BLOCKED: Rubric judge Cohen's kappa ${report.kappa.toFixed(3)} < ${report.minKappa.toFixed(2)} across ${report.totalExamples} human-labeled examples (agreement ${(report.agreementRate * 100).toFixed(1)}%, TP=${tp} TN=${tn} FP=${fp} FN=${fn}).`,
    );
    for (const d of report.disagreements) {
      console.error(
        `  - ${d.id}: human=${d.humanLabel ? 'PASS' : 'FAIL'} vs judge=${d.judgeLabel ? 'PASS' : 'FAIL'} (${d.judgeRationale ?? 'no rationale'})`,
      );
    }
    return 1;
  }

  console.log(
    `[check:judge] PASS: Cohen's kappa = ${report.kappa.toFixed(3)} (>= ${report.minKappa.toFixed(2)}) across ${report.totalExamples} human-labeled examples | Agreement ${(report.agreementRate * 100).toFixed(1)}% (TP=${tp}, TN=${tn}, FP=${fp}, FN=${fn}) | Live $${report.costSummary.liveCostUsd.toFixed(4)} / Saved $${report.costSummary.savedCostUsd.toFixed(4)} (${report.costSummary.cachedCount} cached).`,
  );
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
