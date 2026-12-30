// run-report.ts: Generic evaluation report orchestration CLI & library API.
// Loads user eval configs (`cases`, `goldenCaseRunner`, or `runSuite`), manages results history,
// nightly provider drift detection, PR baseline diffs, multi-format report artifacts, and gate enforcement.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InMemorySpendLedger, RunBudget } from './guardrails.js';
import {
  analyzeCaseFlakiness,
  appendSuiteToHistory,
  detectProviderDrift,
  loadResultsHistory,
  planCaseRunBudget,
  runAdaptiveCase,
  saveResultsHistory,
  type BaselineComponentHashes,
  type ProviderDriftReport,
  type ResultsHistoryFile,
  type SuiteHistoryObservation,
} from './history-and-budgeting.js';
import { assignSplit, loadCuratedCases } from './pipeline.js';
import {
  compareReports,
  renderPrDiffCommentMarkdown,
  type PrRegressionDiffReport,
} from './pr-diff.js';
import {
  buildSuiteReport,
  renderHistoryDashboardHtml,
  renderJUnitXml,
  renderMarkdownSummary,
  renderReportHtml,
  renderReportJson,
  type EvalCaseInput,
  type EvalReportConfig,
  type EvalReportSuiteContext,
  type EvalReportSuiteResult,
  type EvalSuiteReport,
  type GoldenCaseRunner,
} from './report.js';
import {
  validateTrace,
  type CuratedTestCase,
  type OutputAssertion,
  type Priority,
  type TraceAssertion,
} from './schemas.js';
import { evaluateTiered, type TieredJudgeRunner } from './tiered-grader.js';

export type {
  EvalReportConfig,
  EvalReportSuiteContext,
  EvalReportSuiteResult,
  GoldenCaseRunner,
};

export interface ReportCliOptions {
  mode: 'pr' | 'nightly';
  explicitMode?: boolean;
  outDir: string;
  target: number;
  explicitTarget?: boolean;
  budgetCapUsd?: number;
  enforceGate: boolean;
  requireRealEvidence: boolean;
  record: boolean;
  changedOnly: boolean;
  historyPath?: string;
  noHistoryWrite: boolean;
  includeQuarantined: boolean;
  baselinePath?: string;
  prDiffOutPath?: string;
  configPath?: string;
  /** Per-run timeout override in milliseconds for `runGenericGoldenCatalog` (default: 60_000). */
  runTimeoutMs?: number;
  /** Optional cheap judge passed into `evaluateTiered` for Stage 3 rubric grading. */
  cheapJudge?: TieredJudgeRunner;
  /** Optional strong judge passed into `evaluateTiered` for Stage 4 escalated rubric grading. */
  strongJudge?: TieredJudgeRunner;
  /** Optional concurrency limit for report execution callers. */
  concurrency?: number;
}

export interface ReportCliIo {
  log: (msg: string) => void;
  error: (msg: string) => void;
}

export interface GeneratedEvalSuiteReport {
  report: EvalSuiteReport;
  prDiff?: PrRegressionDiffReport;
  effectiveOptions: ReportCliOptions;
  filesWritten: {
    json: string;
    xml: string;
    html: string;
    markdown: string;
    qaHtml: string;
    trendHtml?: string;
    history?: string;
    prDiff?: string;
  };
}

type EvalReportConfigModule = {
  default?: EvalReportConfig | ((options: ReportCliOptions) => EvalReportConfig | Promise<EvalReportConfig>);
  config?: EvalReportConfig | ((options: ReportCliOptions) => EvalReportConfig | Promise<EvalReportConfig>);
};

export async function loadEvalReportConfig(
  configPath: string,
  cwd: string,
  options: ReportCliOptions,
): Promise<EvalReportConfig> {
  const absPath = resolve(cwd, configPath);
  if (!existsSync(absPath)) {
    throw new Error(`Eval config file not found: ${absPath}`);
  }
  let mod: EvalReportConfigModule;
  try {
    mod = (await import(pathToFileURL(absPath).href)) as EvalReportConfigModule;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (
      /\.tsx?$/i.test(absPath) &&
      (code === 'ERR_UNKNOWN_FILE_EXTENSION' || code === 'ERR_MODULE_NOT_FOUND')
    ) {
      throw new Error(
        `Failed to load TypeScript config '${configPath}' (${code}). Use Node.js >=22.18.0 for native TypeScript execution, rename the config to '.mjs', or run with 'npx tsx'. Original error: ${(err as Error).message}`,
      );
    }
    throw err;
  }
  const exported = mod.default ?? mod.config;
  if (!exported) {
    throw new Error(`Eval config '${configPath}' must export default or named 'config'.`);
  }
  return typeof exported === 'function' ? await exported(options) : exported;
}

export function parseReportCliArgs(argv: string[]): ReportCliOptions {
  let mode: 'pr' | 'nightly' = 'pr';
  let explicitMode = false;
  let outDir = 'reports';
  let explicitTarget: number | undefined;
  let budgetCapUsd: number | undefined;
  let enforceGate = false;
  let requireRealEvidence = false;
  let record = false;
  let changedOnly = false;
  let historyPath: string | undefined;
  let noHistoryWrite = false;
  let includeQuarantined = false;
  let baselinePath: string | undefined;
  let prDiffOutPath: string | undefined;
  let configPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const readNextValue = (flag: string): string => {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        return arg.slice(eq + 1);
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        i++;
        return next;
      }
      throw new Error(`Flag '${flag}' requires a value.`);
    };

    if (arg === '--mode=nightly' || arg === 'nightly') {
      mode = 'nightly';
      explicitMode = true;
    } else if (arg === '--mode=pr' || arg === 'pr') {
      mode = 'pr';
      explicitMode = true;
    } else if (arg.startsWith('--mode=') || arg === '--mode') {
      const val = readNextValue('--mode');
      if (val !== 'pr' && val !== 'nightly') {
        throw new Error(`Unsupported --mode='${val}'. Expected 'pr' or 'nightly'.`);
      }
      mode = val;
      explicitMode = true;
    } else if (arg.startsWith('--out-dir=') || arg === '--out-dir') {
      outDir = readNextValue('--out-dir').trim() || 'reports';
    } else if (arg.startsWith('--target=') || arg === '--target') {
      const val = readNextValue('--target');
      const parsed = Number.parseFloat(val);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`Invalid --target value in '${val}'. Expected float in [0, 1].`);
      }
      explicitTarget = parsed;
    } else if (arg.startsWith('--budget=') || arg === '--budget') {
      const val = readNextValue('--budget');
      const parsed = Number.parseFloat(val);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --budget value in '${val}'. Expected non-negative number in USD.`);
      }
      budgetCapUsd = parsed;
    } else if (arg === '--enforce-gate') {
      enforceGate = true;
    } else if (arg === '--require-real-evidence') {
      requireRealEvidence = true;
    } else if (arg === '--record') {
      record = true;
    } else if (arg === '--changed-only') {
      changedOnly = true;
    } else if (arg.startsWith('--history=') || arg === '--history') {
      historyPath = readNextValue('--history').trim() || undefined;
    } else if (arg === '--no-history-write') {
      noHistoryWrite = true;
    } else if (arg === '--include-quarantined') {
      includeQuarantined = true;
    } else if (arg.startsWith('--baseline=') || arg === '--baseline') {
      baselinePath = readNextValue('--baseline').trim() || undefined;
    } else if (arg.startsWith('--pr-diff-out=') || arg === '--pr-diff-out') {
      prDiffOutPath = readNextValue('--pr-diff-out').trim() || undefined;
    } else if (arg.startsWith('--config=') || arg === '--config') {
      configPath = readNextValue('--config').trim() || undefined;
    }
  }

  return {
    mode,
    ...(explicitMode ? { explicitMode: true } : {}),
    outDir,
    target: explicitTarget ?? (mode === 'nightly' ? 0.85 : 0.8),
    ...(explicitTarget !== undefined ? { explicitTarget: true } : {}),
    ...(budgetCapUsd !== undefined ? { budgetCapUsd } : {}),
    enforceGate,
    requireRealEvidence,
    record,
    changedOnly,
    historyPath,
    noHistoryWrite,
    includeQuarantined,
    baselinePath,
    prDiffOutPath,
    configPath,
  };
}

function buildGenericGoldenAssertions(curated: CuratedTestCase): {
  traceAssertions: TraceAssertion[];
  outputAssertions: OutputAssertion[];
} {
  const traceAssertions: TraceAssertion[] = [
    { kind: 'finish_reason_not', values: ['length', 'error'] },
    { kind: 'no_guardrail_trips' },
    ...(curated.maxSteps
      ? [{ kind: 'max_steps' as const, value: curated.maxSteps * 2 + 2 }]
      : []),
    ...(curated.expectedTrajectory.length > 0
      ? [{ kind: 'subsequence' as const, tools: curated.expectedTrajectory }]
      : []),
    ...(curated.criticalTools && curated.criticalTools.length > 0
      ? [{ kind: 'no_silent_empty_success' as const, criticalTools: curated.criticalTools }]
      : []),
  ];
  return { traceAssertions, outputAssertions: [] };
}

async function runGenericGoldenCatalog(
  runner: GoldenCaseRunner,
  options: ReportCliOptions,
  cwd: string,
  history: ResultsHistoryFile,
): Promise<EvalReportSuiteResult> {
  const csvPath = resolve(cwd, 'test_cases/golden_cases.csv');
  if (!existsSync(csvPath)) {
    throw new Error(`Golden cases CSV not found: ${csvPath}`);
  }
  const csvCases = loadCuratedCases(csvPath);
  const selectedCases = csvCases.filter((c) =>
    options.includeQuarantined ? true : (c.status ?? 'promoted') === 'promoted',
  );

  const ledger = new InMemorySpendLedger({
    windowMs: 60 * 60 * 1000,
    maxCostUsd: options.budgetCapUsd ?? (options.mode === 'nightly' ? 5.0 : 1.0),
    maxRuns: Math.max(500, selectedCases.length * 10 + 50),
  });
  const ledgerKey = `ci:${options.mode}`;
  const caseInputs: EvalCaseInput[] = [];

  for (const curated of selectedCases) {
    const priority: Priority =
      curated.severity === 'blocker'
        ? 'blocker'
        : curated.severity === 'exploratory'
          ? 'exploratory'
          : 'standard';
    const caseId = `golden-${curated.id.toLowerCase()}`;
    const { traceAssertions, outputAssertions } = buildGenericGoldenAssertions(curated);
    const flakiness = analyzeCaseFlakiness(history.cases[caseId]);
    const budgetPlan = planCaseRunBudget(
      { caseId, stability: flakiness.stability },
      {
        mode: options.mode,
        isBlocker: priority === 'blocker',
        isDeterministicReplay: false,
      },
    );

    const adaptive = await runAdaptiveCase(
      budgetPlan,
      Math.max(0.5, options.target),
      async (runIndex) => {
        const t0 = performance.now();
        const budget = await RunBudget.start(
          {
            maxCostUsd: 0.1,
            maxSteps: Math.max(8, (curated.maxSteps ?? 6) * 2 + 4),
            maxMs: options.runTimeoutMs ?? 60_000,
            maxRetriesPerTool: 2,
            maxIdenticalCalls: 3,
          },
          { ledger, ledgerKey },
        );
        try {
          const res = await runner(curated, runIndex, budget);
          const budgetReport = budget.report();
          const grade = await evaluateTiered({
            trace: res.trace,
            evalCtx: { claimsSuccess: res.claimsSuccess },
            traceAssertions,
            outputAssertions,
            isBlocker: priority === 'blocker',
            forbidPiiInOutput: true,
            ...(options.cheapJudge ? { cheapJudge: options.cheapJudge } : {}),
            ...(options.strongJudge ? { strongJudge: options.strongJudge } : {}),
          });
          const allProblems = [...validateTrace(res.trace), ...grade.problems];
          return {
            passed: allProblems.length === 0 && budgetReport.status === 'ok',
            durationMs: Math.max(1, Math.round(performance.now() - t0)),
            costUsd: (res.liveCostUsd ?? 0) + grade.judgeMetrics.judgeCostUsd,
            cacheSavedUsd: (res.savedCostUsd ?? 0) + grade.judgeMetrics.judgeSavedCostUsd,
            trace: res.trace,
            budgetReport,
            simulated: res.simulated ?? false,
            replayed: res.replayed ?? false,
            deterministicReplay: res.replayed ?? false,
            judgeMetrics: grade.judgeMetrics,
            error: allProblems.length > 0 ? allProblems.join('; ') : undefined,
          };
        } finally {
          budget.dispose();
        }
      },
    );

    caseInputs.push({
      id: caseId,
      title: `[${curated.id}] ${curated.input}`,
      priority,
      category: `golden:${curated.category}`,
      split: assignSplit(caseId),
      tags: [`category:${curated.category}`],
      runs: adaptive.runs,
      stoppedEarly: adaptive.stoppedEarly,
    });
  }

  return {
    suiteName: 'Golden Catalog Evaluation Suite',
    cases: caseInputs,
  };
}

function resolveCalculatorPath(cwd: string): string | undefined {
  const cwdCalc = resolve(cwd, 'tools/wilson-calculator.html');
  if (existsSync(cwdCalc)) return cwdCalc;
  const pkgCalc = resolve(dirname(fileURLToPath(import.meta.url)), '../tools/wilson-calculator.html');
  if (existsSync(pkgCalc)) return pkgCalc;
  return undefined;
}

export async function generateEvalSuiteReport(
  options: ReportCliOptions,
  cwd = process.cwd(),
  customGoldenRunner?: GoldenCaseRunner,
): Promise<GeneratedEvalSuiteReport> {
  const userConfig = options.configPath
    ? await loadEvalReportConfig(options.configPath, cwd, options)
    : undefined;

  const effectiveMode = options.explicitMode ? options.mode : (userConfig?.mode ?? options.mode);
  const effectiveOutDir = options.outDir !== 'reports' ? options.outDir : (userConfig?.outDir ?? options.outDir);
  const effectiveTarget = options.explicitTarget ? options.target : (userConfig?.target ?? options.target);
  const effectiveBudgetCapUsd = options.budgetCapUsd ?? userConfig?.budgetCapUsd;
  const effectiveEnforceGate = options.enforceGate || Boolean(userConfig?.enforceGate);
  const effectiveRequireRealEvidence = options.requireRealEvidence || Boolean(userConfig?.requireRealEvidence);
  const effectiveOptions: ReportCliOptions = {
    ...options,
    mode: effectiveMode,
    outDir: effectiveOutDir,
    target: effectiveTarget,
    ...(effectiveBudgetCapUsd !== undefined ? { budgetCapUsd: effectiveBudgetCapUsd } : {}),
    enforceGate: effectiveEnforceGate,
    requireRealEvidence: effectiveRequireRealEvidence,
  };
  const effectiveGoldenRunner = customGoldenRunner ?? userConfig?.goldenCaseRunner;

  const absOutDir = resolve(cwd, effectiveOptions.outDir);
  mkdirSync(absOutDir, { recursive: true });

  const historyFilePath = effectiveOptions.historyPath
    ? resolve(cwd, effectiveOptions.historyPath)
    : resolve(absOutDir, 'results-history.json');
  const history = loadResultsHistory(historyFilePath);

  let suiteResult: EvalReportSuiteResult;
  if (userConfig?.runSuite) {
    const suiteCtx: EvalReportSuiteContext = {
      mode: effectiveOptions.mode,
      cwd,
      absOutDir,
      target: effectiveOptions.target,
      ...(effectiveBudgetCapUsd !== undefined ? { budgetCapUsd: effectiveBudgetCapUsd } : {}),
      record: effectiveOptions.record,
      changedOnly: effectiveOptions.changedOnly,
      includeQuarantined: effectiveOptions.includeQuarantined,
      requireRealEvidence: effectiveRequireRealEvidence,
      history,
      ...(effectiveGoldenRunner ? { goldenCaseRunner: effectiveGoldenRunner } : {}),
      ...(userConfig.skipBuiltInMutations !== undefined
        ? { skipBuiltInMutations: userConfig.skipBuiltInMutations }
        : {}),
    };
    suiteResult = await userConfig.runSuite(suiteCtx);
  } else if (userConfig?.cases && userConfig.cases.length > 0) {
    suiteResult = {
      suiteName: userConfig.suiteName ?? 'Custom Agent Eval Suite',
      cases: userConfig.cases,
    };
  } else if (effectiveGoldenRunner) {
    suiteResult = await runGenericGoldenCatalog(effectiveGoldenRunner, effectiveOptions, cwd, history);
  } else {
    throw new Error(
      options.configPath
        ? `Eval config '${options.configPath}' must provide 'cases', 'goldenCaseRunner', or 'runSuite'.`
        : `No evaluation config provided. Pass --config=<path> exporting 'cases', 'goldenCaseRunner', or 'runSuite'.`,
    );
  }

  const caseInputs = suiteResult.cases;
  if (caseInputs.length === 0) {
    throw new Error('Evaluation suite produced 0 cases.');
  }

  const baselineHashes: BaselineComponentHashes = suiteResult.baselineHashes ?? {
    modelHash: 'custom',
    promptHash: 'custom',
    toolsetHash: 'custom',
  };

  const anyRealRun = caseInputs.some((ci) => {
    if (ci.runs && ci.runs.length > 0) {
      return ci.runs.some((r) => !r.simulated);
    }
    return Boolean(ci.outcomes && ci.outcomes.length > 0);
  });

  const suiteObservation: SuiteHistoryObservation = {
    mode: effectiveOptions.mode,
    simulated: !anyRealRun,
    hashes: baselineHashes,
    ...(suiteResult.mutationSummary?.byGate
      ? { gateKillRates: suiteResult.mutationSummary.byGate }
      : {}),
    cases: caseInputs.map((ci) => {
      if (ci.runs && ci.runs.length > 0) {
        const passes = ci.runs.filter((r) => r.passed).length;
        return {
          caseId: ci.id,
          tags: ci.tags,
          passes,
          runs: ci.runs.length,
        };
      }
      const outcomes = ci.outcomes ?? [];
      return {
        caseId: ci.id,
        tags: ci.tags,
        passes: outcomes.filter(Boolean).length,
        runs: outcomes.length,
      };
    }),
  };

  let driftSummary: ProviderDriftReport | undefined;
  if (effectiveOptions.mode === 'nightly') {
    driftSummary = detectProviderDrift(history, suiteObservation);
  }

  let historyWrittenPath: string | undefined;
  let savedHistory: ResultsHistoryFile | undefined;
  if (!effectiveOptions.noHistoryWrite) {
    const updatedHistory = appendSuiteToHistory(history, suiteObservation);
    saveResultsHistory(historyFilePath, updatedHistory);
    historyWrittenPath = historyFilePath;
    savedHistory = updatedHistory;
  }

  const resolvedBudgetCap =
    effectiveBudgetCapUsd ?? suiteResult.budgetCapUsd;

  const report = buildSuiteReport({
    suiteName:
      userConfig?.suiteName ??
      suiteResult.suiteName ??
      (effectiveOptions.mode === 'nightly'
        ? 'Production Agent Nightly Statistical Evaluation'
        : 'Production Agent PR Trajectory Gate'),
    mode: effectiveOptions.mode,
    target: effectiveOptions.target,
    ...(resolvedBudgetCap !== undefined ? { budgetCapUsd: resolvedBudgetCap } : {}),
    cases: caseInputs,
    ...(suiteResult.modelsUsed ? { modelsUsed: suiteResult.modelsUsed } : {}),
    ...(suiteResult.calibrationSummary ? { calibrationSummary: suiteResult.calibrationSummary } : {}),
    ...(suiteResult.mutationSummary ? { mutationSummary: suiteResult.mutationSummary } : {}),
    ...(suiteResult.selectionSummary ? { selectionSummary: suiteResult.selectionSummary } : {}),
    requireRealEvidence: effectiveRequireRealEvidence,
    ...(driftSummary ? { driftSummary } : {}),
  });

  const calcSource = resolveCalculatorPath(cwd);
  let relCalcUrl: string | undefined;
  if (calcSource) {
    copyFileSync(calcSource, resolve(absOutDir, 'wilson-calculator.html'));
    relCalcUrl = './wilson-calculator.html';
  }

  const jsonPath = resolve(absOutDir, 'eval-report.json');
  const xmlPath = resolve(absOutDir, 'eval-report.xml');
  const htmlPath = resolve(absOutDir, 'eval-report.html');
  const mdPath = resolve(absOutDir, 'eval-summary.md');
  const qaHtmlPath = suiteResult.qaHtmlPath ?? resolve(absOutDir, 'qa-labelling.html');

  const markdown = renderMarkdownSummary(report);

  writeFileSync(jsonPath, renderReportJson(report), 'utf-8');
  writeFileSync(xmlPath, renderJUnitXml(report), 'utf-8');
  writeFileSync(
    htmlPath,
    renderReportHtml(report, relCalcUrl ? { calculatorUrl: relCalcUrl } : undefined),
    'utf-8',
  );
  writeFileSync(mdPath, markdown, 'utf-8');

  let trendHtmlPath: string | undefined;
  if (savedHistory) {
    trendHtmlPath = resolve(absOutDir, 'trend-dashboard.html');
    writeFileSync(trendHtmlPath, renderHistoryDashboardHtml(savedHistory, report), 'utf-8');
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf-8');
  }

  let prDiff: PrRegressionDiffReport | undefined;
  let prDiffPath: string | undefined;
  if (effectiveOptions.baselinePath) {
    const absBaselinePath = resolve(cwd, effectiveOptions.baselinePath);
    if (existsSync(absBaselinePath)) {
      const baselineReport = JSON.parse(readFileSync(absBaselinePath, 'utf-8')) as EvalSuiteReport;
      prDiff = compareReports(baselineReport, report);
      const prDiffMarkdown = renderPrDiffCommentMarkdown(prDiff);
      prDiffPath = effectiveOptions.prDiffOutPath
        ? resolve(cwd, effectiveOptions.prDiffOutPath)
        : resolve(absOutDir, 'pr-diff.md');
      mkdirSync(dirname(prDiffPath), { recursive: true });
      writeFileSync(prDiffPath, prDiffMarkdown, 'utf-8');
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${prDiffMarkdown}\n`, 'utf-8');
      }
    }
  }

  return {
    report,
    ...(prDiff ? { prDiff } : {}),
    effectiveOptions,
    filesWritten: {
      json: jsonPath,
      xml: xmlPath,
      html: htmlPath,
      markdown: mdPath,
      qaHtml: qaHtmlPath,
      ...(trendHtmlPath ? { trendHtml: trendHtmlPath } : {}),
      ...(historyWrittenPath ? { history: historyWrittenPath } : {}),
      ...(prDiffPath ? { prDiff: prDiffPath } : {}),
    },
  };
}

export async function runReportCli(
  argv: string[],
  cwd = process.cwd(),
  io: ReportCliIo = console,
): Promise<number> {
  const options = parseReportCliArgs(argv);
  const { report, prDiff, effectiveOptions, filesWritten } = await generateEvalSuiteReport(options, cwd);

  const relHtml = relative(cwd, filesWritten.html) || filesWritten.html;
  const relJson = relative(cwd, filesWritten.json) || filesWritten.json;
  const relXml = relative(cwd, filesWritten.xml) || filesWritten.xml;
  const relMd = relative(cwd, filesWritten.markdown) || filesWritten.markdown;
  const relQaHtml = existsSync(filesWritten.qaHtml)
    ? relative(cwd, filesWritten.qaHtml) || filesWritten.qaHtml
    : undefined;
  const relTrendHtml = filesWritten.trendHtml
    ? relative(cwd, filesWritten.trendHtml) || filesWritten.trendHtml
    : undefined;
  const relPrDiff = filesWritten.prDiff
    ? relative(cwd, filesWritten.prDiff) || filesWritten.prDiff
    : undefined;

  const evidenceTag =
    report.evidenceMode !== 'real'
      ? ` [SIMULATED ${report.totals.simulatedRuns}/${report.totals.runs} runs]`
      : '';

  io.log(
    `[report:${effectiveOptions.mode}] Gate Verdict: ${report.gate.verdict}${evidenceTag} | Cases: ${report.totals.cases} | Runs: ${report.totals.passes}/${report.totals.runs} | Suite 95% CI: [${(report.gate.suiteCi.low * 100).toFixed(1)}%, ${(report.gate.suiteCi.high * 100).toFixed(1)}%] (target >= ${(report.gate.target * 100).toFixed(1)}%) | Live Spend: $${report.totals.costUsd.toFixed(4)} | Judge: ${report.totals.judgeCalls} real (${report.totals.simulatedJudgeCalls} simulated, ${report.totals.skippedJudgeCalls} skipped)`,
  );
  const artifactsList = [relHtml, relJson, relXml, relMd, relQaHtml, relTrendHtml, relPrDiff]
    .filter((p): p is string => Boolean(p))
    .join(', ');
  io.log(`[report:${effectiveOptions.mode}] Artifacts written: ${artifactsList}`);
  if (prDiff) {
    io.log(
      `[report:${effectiveOptions.mode}] PR Diff Verdict: ${prDiff.verdict} | Newly Broken: ${prDiff.newlyBroken.length} | Newly Fixed: ${prDiff.newlyFixed.length} | Blocker Regressions: ${prDiff.blockerRegressions.length}`,
    );
  }

  if (effectiveOptions.enforceGate && !report.gate.passed) {
    io.error(`[report:${effectiveOptions.mode}] BLOCKED: ${report.gate.reasons.join(' | ')}`);
    return 1;
  }

  if (effectiveOptions.enforceGate && prDiff && prDiff.verdict === 'BLOCK') {
    io.error(`[report:${effectiveOptions.mode}] BLOCKED BY PR DIFF: ${prDiff.reasons.join(' | ')}`);
    return 1;
  }

  return 0;
}
