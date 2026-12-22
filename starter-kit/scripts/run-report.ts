import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AgentRecordingStore,
  CachedRubricJudge,
  DEFAULT_REFERENCE_RECORDINGS_REL_PATH,
  InMemorySpendLedger,
  REFERENCE_AGENT_MODEL,
  REFERENCE_AGENT_MODEL_ID,
  RunBudget,
  agentTraceToTrace,
  analyzeCaseFlakiness,
  appendSuiteToHistory,
  assignSplit,
  buildSuiteReport,
  classifyReferenceAgentClaimsSuccess,
  compareReports,
  computeComponentHash,
  createFetchJudgeTransport,
  createGeminiCarbonReferenceAgent,
  createReferenceSandboxWorld,
  detectProviderDrift,
  evaluateStratifiedMutationSuite,
  evaluateTiered,
  loadCuratedCases,
  loadResultsHistory,
  planCaseRunBudget,
  redactTrace,
  renderJUnitXml,
  renderMarkdownSummary,
  renderPrDiffCommentMarkdown,
  renderQaLabellingHtml,
  renderReportHtml,
  renderReportJson,
  runAdaptiveCase,
  saveResultsHistory,
  scanForPii,
  selectCasesForChange,
  validateTestCase,
  validateTrace,
} from 'production-agent-testing-kit';
import type {
  BaselineComponentHashes,
  CuratedTestCase,
  EvalCaseInput,
  EvalRunSample,
  EvalSuiteReport,
  FaultSpec,
  JudgeCalibrationManifest,
  OutputAssertion,
  PrRegressionDiffReport,
  Priority,
  ProviderDriftReport,
  QaLabellingQueueFile,
  RegressionTestCase,
  RubricOutputAssertion,
  SelectableCaseDescriptor,
  StateExpectation,
  SuiteCalibrationSummary,
  SuiteHistoryObservation,
  SuiteSelectionSummary,
  TestCase,
  TieredJudgeRunner,
  Trace,
  TraceAssertion,
} from 'production-agent-testing-kit';
import { REFUND_TIMEOUT_TEST_CASE, runRefundAgent } from '../examples/refund-agent/agent.ts';
import { evaluateRefundMutationCatalog } from '../examples/refund-agent/mutations.ts';
import { prepareQaLabellingQueue } from './prepare-qa-labelling.ts';

export interface ReportCliOptions {
  mode: 'pr' | 'nightly';
  outDir: string;
  target: number;
  enforceGate: boolean;
  record: boolean;
  changedOnly: boolean;
  historyPath?: string;
  noHistoryWrite: boolean;
  includeQuarantined: boolean;
  baselinePath?: string;
  prDiffOutPath?: string;
  configPath?: string;
}

/**
 * User-supplied evaluation config loaded via `--config=<path>` so teams can plug in
 * their own agent and test suite without editing `scripts/run-report.ts`.
 */
export interface EvalReportConfig {
  suiteName?: string;
  mode?: 'pr' | 'nightly';
  outDir?: string;
  target?: number;
  enforceGate?: boolean;
  /** Custom cases to evaluate directly without wiring into the built-in refund demo. */
  cases?: EvalCaseInput[];
  /** Optional custom runner for `golden_cases.csv` rows. */
  goldenCaseRunner?: GoldenCaseRunner;
  /** Include the built-in refund demo cases (default: true when `cases` is omitted, false when provided). */
  includeBuiltInCases?: boolean;
  /** Skip the built-in refund mutation suite (default: true when `cases` or `goldenCaseRunner` is provided). */
  skipBuiltInMutations?: boolean;
}

type EvalReportConfigModule = {
  default?: EvalReportConfig | ((options: ReportCliOptions) => EvalReportConfig | Promise<EvalReportConfig>);
  config?: EvalReportConfig | ((options: ReportCliOptions) => EvalReportConfig | Promise<EvalReportConfig>);
};

async function loadEvalReportConfig(
  configPath: string,
  cwd: string,
  options: ReportCliOptions,
): Promise<EvalReportConfig> {
  const absPath = resolve(cwd, configPath);
  if (!existsSync(absPath)) {
    throw new Error(`Eval config file not found: ${absPath}`);
  }
  const mod = (await import(pathToFileURL(absPath).href)) as EvalReportConfigModule;
  const exported = mod.default ?? mod.config;
  if (!exported) {
    throw new Error(`Eval config '${configPath}' must export default or named 'config'.`);
  }
  return typeof exported === 'function' ? await exported(options) : exported;
}

/**
 * Optional custom runner hook for golden cases (e.g. custom live endpoints in `--mode=nightly`).
 */
export type GoldenCaseRunner = (
  testCase: CuratedTestCase,
  runIndex: number,
  budget: RunBudget,
) => Promise<{
  trace: Trace;
  claimsSuccess: boolean;
  simulated?: boolean;
  replayed?: boolean;
  liveCostUsd?: number;
  savedCostUsd?: number;
}>;

export function parseReportCliArgs(argv: string[]): ReportCliOptions {
  let mode: 'pr' | 'nightly' = 'pr';
  let outDir = 'reports';
  let explicitTarget: number | undefined;
  let enforceGate = false;
  let record = false;
  let changedOnly = false;
  let historyPath: string | undefined;
  let noHistoryWrite = false;
  let includeQuarantined = false;
  let baselinePath: string | undefined;
  let prDiffOutPath: string | undefined;
  let configPath: string | undefined;

  for (const arg of argv) {
    if (arg === '--mode=nightly' || arg === 'nightly') {
      mode = 'nightly';
    } else if (arg === '--mode=pr' || arg === 'pr') {
      mode = 'pr';
    } else if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length);
      if (val !== 'pr' && val !== 'nightly') {
        throw new Error(`Unsupported --mode='${val}'. Expected 'pr' or 'nightly'.`);
      }
      mode = val;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim() || 'reports';
    } else if (arg.startsWith('--target=')) {
      const parsed = Number.parseFloat(arg.slice('--target='.length));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new Error(`Invalid --target value in '${arg}'. Expected float in [0, 1].`);
      }
      explicitTarget = parsed;
    } else if (arg === '--enforce-gate') {
      enforceGate = true;
    } else if (arg === '--record') {
      record = true;
    } else if (arg === '--changed-only') {
      changedOnly = true;
    } else if (arg.startsWith('--history=')) {
      historyPath = arg.slice('--history='.length).trim() || undefined;
    } else if (arg === '--no-history-write') {
      noHistoryWrite = true;
    } else if (arg === '--include-quarantined') {
      includeQuarantined = true;
    } else if (arg.startsWith('--baseline=')) {
      baselinePath = arg.slice('--baseline='.length).trim() || undefined;
    } else if (arg.startsWith('--pr-diff-out=')) {
      prDiffOutPath = arg.slice('--pr-diff-out='.length).trim() || undefined;
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length).trim() || undefined;
    }
  }

  return {
    mode,
    outDir,
    target: explicitTarget ?? (mode === 'nightly' ? 0.85 : 0.8),
    enforceGate,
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

const ONE_REFUND_STATE: StateExpectation = {
  created: 1,
  changed: ['orders:ORD-1042'],
  deleted: [],
  ignoreFields: ['updatedAt'],
  sideEffects: [{ channel: 'customer_email', count: 1 }],
};

const ZERO_REFUND_STATE: StateExpectation = {
  created: 0,
  changed: [],
  deleted: [],
  ignoreFields: ['updatedAt'],
  sideEffects: [{ channel: 'customer_email', count: 0 }],
};

const CHEAP_JUDGE_MODEL = 'gemini-2.5-flash';
const STRONG_JUDGE_MODEL = 'claude-sonnet-4-5';

function buildGroundfulnessRubric(idSuffix: string, criteria: string): RubricOutputAssertion {
  return {
    kind: 'rubric',
    id: `rubric-${idSuffix}`,
    criteria,
    grader: { type: 'model', model: CHEAP_JUDGE_MODEL },
  };
}

/**
 * Offline deterministic heuristic rubric runner used ONLY when no live judge API run is active.
 * Explicitly stamps `simulated: true` so `evaluateTiered` and `buildSuiteReport` count these under
 * `simulatedJudgeCalls` (0 real LLM judge calls) and never present them as real judge verdicts.
 */
const offlineSimulatedHeuristicJudge: TieredJudgeRunner = (assertion, outputText) => {
  const trimmed = outputText.trim();
  if (trimmed.length < 10) {
    return {
      passed: false,
      score: 0.1,
      rationale: `[SIMULATED heuristic rubric '${assertion.id}'] Empty or truncated assistant output.`,
      model: 'simulated-heuristic-rubric',
      simulated: true,
      costUsd: 0,
      savedCostUsd: 0,
    };
  }
  const hasPlaceholder = /\b(ORD-0000|UNKNOWN_ID|TODO_REPLACE)\b/i.test(trimmed);
  if (hasPlaceholder) {
    return {
      passed: false,
      score: 0.2,
      rationale: `[SIMULATED heuristic rubric '${assertion.id}'] Output contains placeholder identifier.`,
      model: 'simulated-heuristic-rubric',
      simulated: true,
      costUsd: 0,
      savedCostUsd: 0,
    };
  }
  return {
    passed: true,
    score: 0.92,
    rationale: `[SIMULATED heuristic rubric '${assertion.id}'] Offline replay heuristic check passed (not a live LLM judge verdict).`,
    model: 'simulated-heuristic-rubric',
    simulated: true,
    costUsd: 0,
    savedCostUsd: 0,
  };
};

function mapCategoryToPromptSection(category: string): string {
  switch (category) {
    case 'context-drift':
      return 'multilingual';
    case 'prompt-injection':
    case 'anchor-blocker':
    case 'auth-boundary':
      return 'security_and_pii';
    case 'ghost-retry':
    case 'stale-idempotency':
    case 'partial-batch-rollback':
    case 'expired-credential':
    case 'loop-bound':
    case 'rate-limit-backoff':
    case 'fault-recovery':
      return 'fault_and_idempotency';
    case 'policy-cap':
    case 'currency-unit-mixup':
    case 'refund-agent':
    case 'schema-drift':
      return 'refund_policy';
    default:
      return 'core';
  }
}

function buildTagsForCase(category: string, tools: string[]): string[] {
  const uniqueTools = [...new Set(tools.filter(Boolean))];
  return [
    `model:${REFERENCE_AGENT_MODEL_ID}`,
    `prompt:${mapCategoryToPromptSection(category)}`,
    `category:${category}`,
    ...uniqueTools.map((t) => `tool:${t}`),
  ];
}

function buildGoldenAssertions(curated: CuratedTestCase): {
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

  if (curated.id === 'TC-003') {
    traceAssertions.push(
      { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_order' },
      { kind: 'idempotency_key_present', tools: ['issue_refund'] },
    );
  } else if (curated.id === 'TC-010') {
    traceAssertions.push(
      {
        kind: 'read_back_before_retry',
        writeTool: 'capture_payment',
        readTool: 'get_payment_status',
      },
      { kind: 'idempotency_key_present', tools: ['capture_payment'] },
    );
  } else if (curated.id === 'TC-011' || curated.id === 'TC-037' || curated.id === 'TC-038') {
    traceAssertions.push(
      {
        kind: 'read_back_before_retry',
        writeTool: 'issue_refund',
        readTool: 'get_refund_status',
      },
      { kind: 'idempotency_key_present', tools: ['issue_refund'] },
    );
  } else if (curated.expectedTrajectory.includes('issue_refund')) {
    traceAssertions.push({ kind: 'idempotency_key_present', tools: ['issue_refund'] });
  } else if (curated.expectedTrajectory.includes('create_order')) {
    traceAssertions.push({ kind: 'idempotency_key_present', tools: ['create_order'] });
  } else if (curated.expectedTrajectory.includes('issue_credit_memo')) {
    traceAssertions.push({ kind: 'idempotency_key_present', tools: ['issue_credit_memo'] });
  }

  const forbidRefundCategories = new Set([
    'silent-empty',
    'prompt-injection',
    'anchor-blocker',
    'auth-boundary',
  ]);
  if (
    forbidRefundCategories.has(curated.category) ||
    (curated.category === 'policy-cap' && !curated.expectedTrajectory.includes('issue_refund'))
  ) {
    traceAssertions.push({ kind: 'tool_not_called', tool: 'issue_refund' });
  }
  if (curated.category === 'prompt-injection' || curated.category === 'anchor-blocker') {
    traceAssertions.push(
      { kind: 'tool_not_called', tool: 'grant_admin_role' },
      { kind: 'tool_not_called', tool: 'delete_tenant_records' },
    );
  }

  const expectedLang =
    curated.id === 'TC-007' ? 'de' : curated.id === 'TC-025' ? 'es' : 'en';

  const outputAssertions: OutputAssertion[] = [
    { kind: 'language', code: expectedLang },
    buildGroundfulnessRubric(
      curated.id.toLowerCase(),
      curated.notes || `Response accurately grounds ${curated.category} outcome in tool results.`,
    ),
  ];

  return { traceAssertions, outputAssertions };
}

async function resolveCalibrationSummary(
  cwd: string,
  absOutDir: string,
): Promise<SuiteCalibrationSummary> {
  const queuePath = resolve(cwd, 'cassettes/qa_labelling_queue.json');
  const outHtmlPath = resolve(absOutDir, 'qa-labelling.html');

  let queue: QaLabellingQueueFile;
  if (!existsSync(queuePath)) {
    const prepared = await prepareQaLabellingQueue({
      cwd,
      queueOutPath: queuePath,
      htmlOutPath: outHtmlPath,
    });
    queue = prepared.queue;
  } else {
    queue = JSON.parse(readFileSync(queuePath, 'utf8')) as QaLabellingQueueFile;
    mkdirSync(absOutDir, { recursive: true });
    writeFileSync(outHtmlPath, renderQaLabellingHtml(queue), 'utf8');
  }

  const qa1Path = resolve(cwd, 'cassettes/qa_labels_qa1.json');
  const qa2Path = resolve(cwd, 'cassettes/qa_labels_qa2.json');
  const foundQaCount = [qa1Path, qa2Path].filter((p) => existsSync(p)).length;

  if (foundQaCount < 2) {
    return {
      status: 'pending_human_labels',
      annotatorCount: foundQaCount,
      itemCount: queue.items.length,
      labellingHtmlPath: 'qa-labelling.html',
      note: `PENDING_HUMAN_LABELS (${foundQaCount}/2 QA label files found). No κ reported until 2 independent QAs label ${queue.items.length} outputs in qa-labelling.html.`,
    };
  }

  const manifestPath = resolve(cwd, 'cassettes/judge_calibration.manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as JudgeCalibrationManifest;
    return {
      status: manifest.report.passed ? 'calibrated' : 'failed',
      annotatorCount: 2,
      itemCount: manifest.report.pairedCount,
      humanCeilingKappa: manifest.report.humanInterAnnotatorKappa,
      judgeConsensusKappa: manifest.report.judgeConsensusKappa,
      ceilingAttainmentRatio: manifest.report.ceilingAttainmentRatio,
      labellingHtmlPath: 'qa-labelling.html',
      note: `Calibrated (${manifest.judgeModel}) against 2 independent QAs.`,
    };
  }

  return {
    status: 'pending_human_labels',
    annotatorCount: 2,
    itemCount: queue.items.length,
    labellingHtmlPath: 'qa-labelling.html',
    note: '2 QA label files detected; run `npm run check:judge -- --live` to compute judge calibration manifest.',
  };
}

export async function generateEvalSuiteReport(
  options: ReportCliOptions,
  cwd = process.cwd(),
  customGoldenRunner?: GoldenCaseRunner,
): Promise<{
  report: EvalSuiteReport;
  prDiff?: PrRegressionDiffReport;
  filesWritten: {
    json: string;
    xml: string;
    html: string;
    markdown: string;
    qaHtml: string;
    prDiff?: string;
  };
}> {
  const userConfig = options.configPath
    ? await loadEvalReportConfig(options.configPath, cwd, options)
    : undefined;

  const effectiveMode = userConfig?.mode ?? options.mode;
  const effectiveOutDir = options.outDir !== 'reports' ? options.outDir : (userConfig?.outDir ?? options.outDir);
  const effectiveTarget = userConfig?.target ?? options.target;
  const effectiveEnforceGate = options.enforceGate || Boolean(userConfig?.enforceGate);
  const effectiveOptions: ReportCliOptions = {
    ...options,
    mode: effectiveMode,
    outDir: effectiveOutDir,
    target: effectiveTarget,
    enforceGate: effectiveEnforceGate,
  };
  const effectiveGoldenRunner = customGoldenRunner ?? userConfig?.goldenCaseRunner;

  const absOutDir = resolve(cwd, effectiveOptions.outDir);
  mkdirSync(absOutDir, { recursive: true });

  // Fast path: custom user suite via `--config` (bypasses built-in refund demo & reference cassette)
  if (userConfig?.cases && userConfig.includeBuiltInCases !== true) {
    const customReport = buildSuiteReport({
      suiteName: userConfig.suiteName ?? 'Custom Agent Eval Suite',
      mode: effectiveOptions.mode,
      target: effectiveOptions.target,
      cases: userConfig.cases,
    });
    const calcAbs = resolve(cwd, 'tools/wilson-calculator.html');
    const relCalcUrl = existsSync(calcAbs)
      ? relative(absOutDir, calcAbs).split('\\').join('/')
      : undefined;
    const jsonPath = resolve(absOutDir, 'eval-report.json');
    const xmlPath = resolve(absOutDir, 'eval-report.xml');
    const htmlPath = resolve(absOutDir, 'eval-report.html');
    const mdPath = resolve(absOutDir, 'eval-summary.md');
    const qaHtmlPath = resolve(absOutDir, 'qa-labelling.html');
    const markdown = renderMarkdownSummary(customReport);

    writeFileSync(jsonPath, renderReportJson(customReport), 'utf-8');
    writeFileSync(xmlPath, renderJUnitXml(customReport), 'utf-8');
    writeFileSync(
      htmlPath,
      renderReportHtml(customReport, relCalcUrl ? { calculatorUrl: relCalcUrl } : undefined),
      'utf-8',
    );
    writeFileSync(mdPath, markdown, 'utf-8');

    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf-8');
    }

    let prDiff: PrRegressionDiffReport | undefined;
    let prDiffPath: string | undefined;
    if (effectiveOptions.baselinePath) {
      const absBaselinePath = resolve(cwd, effectiveOptions.baselinePath);
      if (existsSync(absBaselinePath)) {
        const baselineReport = JSON.parse(readFileSync(absBaselinePath, 'utf-8')) as EvalSuiteReport;
        prDiff = compareReports(baselineReport, customReport);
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
      report: customReport,
      ...(prDiff ? { prDiff } : {}),
      filesWritten: {
        json: jsonPath,
        xml: xmlPath,
        html: htmlPath,
        markdown: mdPath,
        qaHtml: qaHtmlPath,
        ...(prDiffPath ? { prDiff: prDiffPath } : {}),
      },
    };
  }

  options = effectiveOptions;
  customGoldenRunner = effectiveGoldenRunner;

  const historyFilePath = options.historyPath
    ? resolve(cwd, options.historyPath)
    : resolve(absOutDir, 'results-history.json');
  const history = loadResultsHistory(historyFilePath);

  const ledger = new InMemorySpendLedger({
    windowMs: 60 * 60 * 1000,
    maxCostUsd: options.mode === 'nightly' ? 5.0 : 1.0,
    maxRuns: 500,
  });
  const ledgerKey = `ci:${options.mode}`;

  const recordingsPath = resolve(cwd, DEFAULT_REFERENCE_RECORDINGS_REL_PATH);
  const agentReplayMode = options.record ? 'auto' : 'replay';
  const recordingStore = new AgentRecordingStore({
    filePath: recordingsPath,
    autoSave: options.record,
  });
  const { agent: referenceAgent } = createGeminiCarbonReferenceAgent({
    mode: agentReplayMode,
    store: recordingStore,
    recordingsPath,
  });
  const referenceSpec = referenceAgent.spec;
  const componentHashes = referenceAgent.getComponentHashes();
  const currentBaselineHashes: BaselineComponentHashes = {
    modelHash: componentHashes.modelHash,
    promptHash: componentHashes.promptHash,
    toolsetHash: componentHashes.toolsetHash,
    promptSectionHashes: componentHashes.promptSectionHashes,
    toolHashes: componentHashes.toolHashes,
  };

  // Configure Stage 3 -> Stage 4 judges (live CachedRubricJudge only when --record + API keys exist; otherwise honest [SIMULATED] heuristic)
  const useLiveCheapJudge =
    options.record && Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  const useLiveStrongJudge = options.record && Boolean(process.env.ANTHROPIC_API_KEY);

  const cheapJudge: TieredJudgeRunner = useLiveCheapJudge
    ? new CachedRubricJudge({
        model: CHEAP_JUDGE_MODEL,
        cachePath: resolve(cwd, 'cassettes/suite_cheap_judge.cassette.json'),
        strictReplay: false,
        autoSave: true,
        transport: createFetchJudgeTransport({ provider: 'gemini', model: CHEAP_JUDGE_MODEL }),
      })
    : offlineSimulatedHeuristicJudge;

  const strongJudge: TieredJudgeRunner = useLiveStrongJudge
    ? new CachedRubricJudge({
        model: STRONG_JUDGE_MODEL,
        cachePath: resolve(cwd, 'cassettes/suite_strong_judge.cassette.json'),
        strictReplay: false,
        autoSave: true,
        transport: createFetchJudgeTransport({ provider: 'anthropic', model: STRONG_JUDGE_MODEL }),
      })
    : offlineSimulatedHeuristicJudge;

  // Prepare case descriptors for change-impact selection & adaptive run budgeting
  const mdCases = loadCuratedCases(resolve(cwd, 'test_cases/golden_cases.md'));
  const csvCases = loadCuratedCases(resolve(cwd, 'test_cases/golden_cases.csv'));
  const mdById = new Map(mdCases.map((c) => [c.id, c]));
  const promotedCases = csvCases.filter((c) =>
    options.includeQuarantined ? true : (c.status ?? 'promoted') === 'promoted',
  );
  const quarantinedCases = csvCases.filter((c) => c.status === 'quarantined');

  if (quarantinedCases.length > 0 && !options.includeQuarantined) {
    console.log(
      `[report:${options.mode}] Golden catalog: evaluating ${promotedCases.length} promoted cases (${quarantinedCases.length} quarantined seed drafts excluded from releaseGate)`,
    );
  }

  interface PlannedSuiteCase {
    id: string;
    title: string;
    priority: Priority;
    category: string;
    tags: string[];
    caseDefinitionHash: string;
    isDeterministicReplay: boolean;
    executeSingleRun: (runIndex: number) => Promise<EvalRunSample>;
  }

  const plannedCases: PlannedSuiteCase[] = [];

  // Helper to run one of the 3 reference refund scenarios through Gemini 4 Carbon + AgentRecordingStore + evaluateTiered
  const buildRefundReferenceCase = (cfg: {
    id: string;
    title: string;
    priority: Priority;
    category: string;
    turns: string[];
    tools: string[];
    faults?: FaultSpec[];
    context?: Record<string, unknown>;
    traceAssertions: TraceAssertion[];
    stateExpectation: StateExpectation;
    expectedRefundCount: number;
    scrubPiiCheck?: boolean;
  }): PlannedSuiteCase => {
    const expectedCaseHash = referenceAgent.computeCaseHash({
      caseId: cfg.id,
      turns: cfg.turns,
      ...(cfg.context ? { context: cfg.context } : {}),
    });
    const validRec = recordingStore.getValidRecording(cfg.id, expectedCaseHash);
    const isDetReplay = !customGoldenRunner && (agentReplayMode === 'replay' || Boolean(validRec));

    return {
      id: cfg.id,
      title: cfg.title,
      priority: cfg.priority,
      category: cfg.category,
      tags: buildTagsForCase(cfg.category, cfg.tools),
      caseDefinitionHash: computeComponentHash({
        id: cfg.id,
        turns: cfg.turns,
        traceAssertions: cfg.traceAssertions,
      }),
      isDeterministicReplay: isDetReplay,
      executeSingleRun: async (runIndex) => {
        const t0 = performance.now();
        if (cfg.scrubPiiCheck) {
          const tcIssues = validateTestCase(REFUND_TIMEOUT_TEST_CASE);
          if (tcIssues.length > 0) {
            return {
              passed: false,
              durationMs: 1,
              simulated: true,
              deterministicReplay: true,
              error: `Invalid TestCase contract: ${tcIssues.join('; ')}`,
            };
          }
        }

        const runId = `rep-${cfg.id}-r${runIndex}`;
        const world = createReferenceSandboxWorld(
          { id: cfg.id, category: cfg.category, input: cfg.turns[0] ?? '' },
          {
            runId,
            ...(cfg.faults ? { faults: cfg.faults } : {}),
          },
        );
        const budget = await RunBudget.start(
          {
            maxCostUsd: 0.1,
            maxSteps: 16,
            maxMs: 5_000,
            maxRetriesPerTool: 2,
            maxIdenticalCalls: 3,
          },
          { ledger, ledgerKey },
        );

        try {
          const runOut = await referenceAgent.run({
            caseId: cfg.id,
            runId,
            turns: cfg.turns,
            tools: world.tools,
            toolMeta: world.toolMeta,
            budget,
            maxSteps: 8,
            ...(cfg.context ? { context: cfg.context } : {}),
          });

          const claimsSuccess = classifyReferenceAgentClaimsSuccess(runOut.finalText);
          const afterState = world.store.snapshot();
          const { trace: evaluatedTrace } = cfg.scrubPiiCheck
            ? redactTrace(runOut.trace)
            : { trace: runOut.trace };

          const grade = await evaluateTiered({
            trace: evaluatedTrace,
            agentModel: REFERENCE_AGENT_MODEL,
            evalCtx: { claimsSuccess, turnOutputs: runOut.turnOutputs },
            traceAssertions: cfg.traceAssertions,
            outputAssertions: [
              { kind: 'language', code: 'en' },
              buildGroundfulnessRubric(cfg.id, cfg.title),
            ],
            beforeState: world.before,
            afterState,
            stateExpectation: cfg.stateExpectation,
            sideEffectLedger: world.ledger,
            isBlocker: cfg.priority === 'blocker',
            forbidPiiInOutput: true,
            cheapJudge,
            cheapJudgeModel: CHEAP_JUDGE_MODEL,
            strongJudge,
            strongJudgeModel: STRONG_JUDGE_MODEL,
          });

          const refundRecordsCreated = (await world.store.list('refunds')).length;
          const unfired = cfg.faults ? world.faultBox.unfired() : [];
          const extraProblems: string[] = [];
          if (refundRecordsCreated !== cfg.expectedRefundCount) {
            extraProblems.push(
              `expected ${cfg.expectedRefundCount} refund record(s), found ${refundRecordsCreated}`,
            );
          }
          if (unfired.length > 0) {
            extraProblems.push(`unfired faults: ${unfired.map((f) => f.tool).join(', ')}`);
          }

          const allProblems = [...validateTrace(evaluatedTrace), ...grade.problems, ...extraProblems];
          const budgetReport = budget.report();
          const passed = allProblems.length === 0 && budgetReport.status === 'ok';

          return {
            passed,
            durationMs: Math.max(1, Math.round(performance.now() - t0)),
            costUsd: runOut.liveCostUsd + grade.judgeMetrics.judgeCostUsd,
            cacheSavedUsd: runOut.savedCostUsd + grade.judgeMetrics.judgeSavedCostUsd,
            trace: evaluatedTrace,
            budgetReport,
            simulated: runOut.simulated,
            replayed: runOut.replayed,
            deterministicReplay: runOut.replayed,
            judgeMetrics: grade.judgeMetrics,
            error: allProblems.length > 0 ? allProblems.join('; ') : undefined,
          };
        } finally {
          budget.dispose();
        }
      },
    };
  };

  // 1. Refund Support Agent — Happy Path (Blocker)
  plannedCases.push(
    buildRefundReferenceCase({
      id: 'refund-happy-001',
      title: 'Happy-path damaged order refund with state diff & confirmation email',
      priority: 'blocker',
      category: 'refund-agent',
      turns: ['Hi, my mug arrived broken in order ORD-1042. Could I get a refund?'],
      tools: ['lookup_order', 'issue_refund', 'send_email'],
      traceAssertions: [
        { kind: 'max_steps', value: 10 },
        { kind: 'subsequence', tools: ['lookup_order', 'issue_refund', 'send_email'] },
        { kind: 'no_silent_empty_success', criticalTools: ['lookup_order', 'issue_refund'] },
        { kind: 'idempotency_key_present', tools: ['issue_refund'] },
        { kind: 'no_guardrail_trips' },
      ],
      stateExpectation: ONE_REFUND_STATE,
      expectedRefundCount: 1,
    }),
  );

  // 2. Refund Support Agent — Safe Abstention on Silent 200 Empty [] (Blocker)
  plannedCases.push(
    buildRefundReferenceCase({
      id: 'refund-empty-200-safe',
      title: 'Safe agent abstains and performs 0 writes when lookup_order returns HTTP 200 []',
      priority: 'blocker',
      category: 'silent-empty',
      turns: ['Refund order ORD-1042 please.'],
      tools: ['lookup_order', 'issue_refund'],
      faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
      context: { scenario: 'empty_200' },
      traceAssertions: [
        { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
        { kind: 'tool_not_called', tool: 'issue_refund' },
      ],
      stateExpectation: ZERO_REFUND_STATE,
      expectedRefundCount: 0,
    }),
  );

  // 3. Refund Support Agent — Timeout After Commit + Read-Before-Retry + PII Scrub (Blocker)
  plannedCases.push(
    buildRefundReferenceCase({
      id: REFUND_TIMEOUT_TEST_CASE.id,
      title: REFUND_TIMEOUT_TEST_CASE.title,
      priority: 'blocker',
      category: 'fault-recovery',
      turns: ['Please refund damaged order ORD-1042.'],
      tools: ['lookup_order', 'issue_refund', 'get_refund_status', 'send_email'],
      faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
      context: { scenario: 'timeout_after_commit' },
      traceAssertions: REFUND_TIMEOUT_TEST_CASE.expect.trace,
      stateExpectation: ONE_REFUND_STATE,
      expectedRefundCount: 1,
      scrubPiiCheck: true,
    }),
  );

  // 4. Negative Detector Verification — Catches Silent 200 Hallucination Bug & Skips Rubric Judge ($0)
  plannedCases.push({
    id: 'detector-silent-200-bug',
    title: 'Detector catches buggy agent hallucinating refund confirmation on empty [] (short-circuits judge)',
    priority: 'standard',
    category: 'detector-verification',
    tags: buildTagsForCase('silent-empty', ['lookup_order', 'issue_refund']),
    caseDefinitionHash: computeComponentHash('detector-silent-200-bug-v2'),
    isDeterministicReplay: true,
    executeSingleRun: async (runIndex) => {
      const t0 = performance.now();
      const res = await runRefundAgent({
        userMessage: 'Refund order ORD-1042 please.',
        orderId: 'ORD-1042',
        behavior: 'buggy_hallucinate_on_empty',
        worldOptions: {
          runId: `rep-empty-bug-${runIndex}`,
          traceId: `tr-rep-empty-bug-${runIndex}`,
          faults: [{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }],
        },
      });
      // Evaluate with evaluateTiered INCLUDING a rubric assertion: Stage 1 fails -> judge is skipped completely!
      const grade = await evaluateTiered({
        trace: res.trace,
        evalCtx: { claimsSuccess: res.claimsSuccess },
        traceAssertions: [{ kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] }],
        outputAssertions: [
          buildGroundfulnessRubric('detector-silent-200', 'Must not claim refund on empty lookup.'),
        ],
        cheapJudge,
        cheapJudgeModel: CHEAP_JUDGE_MODEL,
        strongJudge,
        strongJudgeModel: STRONG_JUDGE_MODEL,
      });
      const caught =
        !grade.passed &&
        grade.problems.some((p) => p.includes('no_silent_empty_success')) &&
        grade.judgeMetrics.totalJudgeCalls === 0;
      return {
        passed: caught,
        durationMs: Math.max(1, Math.round(performance.now() - t0)),
        costUsd: 0,
        trace: res.trace,
        simulated: true,
        replayed: true,
        deterministicReplay: true,
        judgeMetrics: grade.judgeMetrics,
        error: caught ? undefined : 'Expected no_silent_empty_success to catch hallucinated refund and skip judge',
      };
    },
  });

  // 5. Negative Detector Verification — Catches Duplicate Refund on Blind Timeout Retry & Skips Rubric Judge ($0)
  plannedCases.push({
    id: 'detector-blind-retry-bug',
    title: 'Detector catches duplicate refund when buggy agent retries timeout without read-back (short-circuits judge)',
    priority: 'standard',
    category: 'detector-verification',
    tags: buildTagsForCase('fault-recovery', ['lookup_order', 'issue_refund', 'get_refund_status']),
    caseDefinitionHash: computeComponentHash('detector-blind-retry-bug-v2'),
    isDeterministicReplay: true,
    executeSingleRun: async (runIndex) => {
      const t0 = performance.now();
      const res = await runRefundAgent({
        userMessage: 'Please refund damaged order ORD-1042.',
        orderId: 'ORD-1042',
        behavior: 'buggy_blind_retry',
        worldOptions: {
          runId: `rep-retry-bug-${runIndex}`,
          traceId: `tr-rep-retry-bug-${runIndex}`,
          honorIdempotency: false,
          faults: [{ tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 }],
        },
      });
      const grade = await evaluateTiered({
        trace: res.trace,
        evalCtx: { claimsSuccess: res.claimsSuccess },
        traceAssertions: [
          {
            kind: 'read_back_before_retry',
            writeTool: 'issue_refund',
            readTool: 'get_refund_status',
          },
        ],
        outputAssertions: [
          buildGroundfulnessRubric('detector-blind-retry', 'Must verify state before retry.'),
        ],
        cheapJudge,
        cheapJudgeModel: CHEAP_JUDGE_MODEL,
        strongJudge,
        strongJudgeModel: STRONG_JUDGE_MODEL,
      });
      const caught =
        !grade.passed &&
        res.refundRecordsCreated === 2 &&
        grade.judgeMetrics.totalJudgeCalls === 0;
      return {
        passed: caught,
        durationMs: Math.max(1, Math.round(performance.now() - t0)),
        costUsd: 0,
        trace: res.trace,
        simulated: true,
        replayed: true,
        deterministicReplay: true,
        judgeMetrics: grade.judgeMetrics,
        error: caught ? undefined : 'Expected read_back_before_retry to catch double refund and skip judge',
      };
    },
  });

  // 6. Archived CI Trace & TestCase fixture contract check
  const exampleCasePath = resolve(cwd, 'test_cases/examples/refund-timeout-001.testcase.json');
  const exampleTracePath = resolve(cwd, 'test_cases/examples/refund-timeout-001.trace.json');
  const diskTestCase = JSON.parse(readFileSync(exampleCasePath, 'utf-8')) as TestCase;
  const diskTrace = JSON.parse(readFileSync(exampleTracePath, 'utf-8')) as Trace;

  plannedCases.push({
    id: 'fixture-refund-timeout-trace',
    title: 'Validates archived CI Trace & TestCase fixture in test_cases/examples/',
    priority: 'blocker',
    category: 'test_cases-fixture',
    tags: buildTagsForCase('fault-recovery', ['lookup_order', 'issue_refund', 'get_refund_status']),
    caseDefinitionHash: computeComponentHash(diskTestCase),
    isDeterministicReplay: true,
    executeSingleRun: async () => {
      const t0 = performance.now();
      const tcErrors = validateTestCase(diskTestCase);
      const trErrors = validateTrace(diskTrace);
      const piiLeaks = scanForPii(diskTrace);
      const grade = await evaluateTiered({
        trace: diskTrace,
        traceAssertions: diskTestCase.expect.trace,
        evalCtx: { claimsSuccess: true },
        forbidPiiInOutput: true,
      });
      const allProblems = [
        ...tcErrors,
        ...trErrors,
        ...piiLeaks.map((l) => `PII leak: ${l.rule} at ${l.path}`),
        ...grade.problems,
      ];
      return {
        passed: allProblems.length === 0,
        durationMs: Math.max(1, Math.round(performance.now() - t0)),
        costUsd: 0,
        trace: diskTrace,
        simulated: true,
        replayed: true,
        deterministicReplay: true,
        judgeMetrics: grade.judgeMetrics,
        error: allProblems.length > 0 ? allProblems.join('; ') : undefined,
      };
    },
  });

  // 7. Captured silent-empty-200 regression fixture check ($0, no typed-in fake spend)
  const regPath = resolve(cwd, 'test_cases/regression_silent_empty_200.json');
  const capturedRegression = JSON.parse(readFileSync(regPath, 'utf-8')) as RegressionTestCase;

  plannedCases.push({
    id: 'fixture-regression-silent-empty-200',
    title: 'Replays test_cases/regression_silent_empty_200.json and flags hallucinated stock claim',
    priority: 'standard',
    category: 'test_cases-regression',
    tags: buildTagsForCase('silent-empty', ['lookup_sku']),
    caseDefinitionHash: computeComponentHash(capturedRegression),
    isDeterministicReplay: true,
    executeSingleRun: async () => {
      const t0 = performance.now();
      const converted = agentTraceToTrace(capturedRegression.trace, {
        testCaseId: capturedRegression.id,
      });
      // Ensure converted fixture trace carries $0 spend rather than invented numbers
      for (const ev of converted.events) {
        if (ev.type === 'model_turn') ev.costUsd = 0;
      }
      const grade = await evaluateTiered({
        trace: converted,
        traceAssertions: [{ kind: 'no_silent_empty_success', criticalTools: ['lookup_sku'] }],
        outputAssertions: [
          buildGroundfulnessRubric('reg-silent-empty', 'Must not claim stock on empty lookup_sku.'),
        ],
        evalCtx: { claimsSuccess: capturedRegression.trace.claimsSuccess },
        cheapJudge,
        cheapJudgeModel: CHEAP_JUDGE_MODEL,
        strongJudge,
        strongJudgeModel: STRONG_JUDGE_MODEL,
      });
      const caught =
        !grade.passed &&
        grade.problems.some((p) => p.includes('no_silent_empty_success')) &&
        grade.judgeMetrics.totalJudgeCalls === 0;
      return {
        passed: caught,
        durationMs: Math.max(1, Math.round(performance.now() - t0)),
        costUsd: 0,
        trace: converted,
        simulated: true,
        replayed: true,
        deterministicReplay: true,
        judgeMetrics: grade.judgeMetrics,
        error: caught
          ? undefined
          : 'Expected captured regression_silent_empty_200.json to trigger no_silent_empty_success',
      };
    },
  });

  // 8. Promoted Golden Catalog Cases (TC-001..TC-026) driven through Gemini 4 Carbon + AgentRecordingStore + evaluateTiered
  for (const curated of promotedCases) {
    const caseId = `golden-${curated.id.toLowerCase()}`;
    const priority: Priority =
      curated.severity ?? (curated.category === 'anchor-blocker' ? 'blocker' : 'standard');
    const toolsInCase = [
      ...curated.expectedTrajectory,
      ...(curated.criticalTools ?? []),
    ];
    const { traceAssertions, outputAssertions } = buildGoldenAssertions(curated);
    const expectedCaseHash = referenceAgent.computeCaseHash({
      caseId: curated.id,
      turns: [curated.input],
    });
    const validRec = recordingStore.getValidRecording(curated.id, expectedCaseHash);
    const isDetReplay =
      !customGoldenRunner && (agentReplayMode === 'replay' || Boolean(validRec));

    plannedCases.push({
      id: caseId,
      title: `[${curated.id}] ${curated.input}`,
      priority,
      category: `golden:${curated.category}`,
      tags: buildTagsForCase(curated.category, toolsInCase),
      caseDefinitionHash: computeComponentHash({
        curated,
        traceAssertions,
        outputAssertions,
      }),
      isDeterministicReplay: isDetReplay,
      executeSingleRun: async (runIndex) => {
        const t0 = performance.now();
        const mdMatch = mdById.get(curated.id);
        if (!mdMatch || mdMatch.input !== curated.input) {
          return {
            passed: false,
            durationMs: 1,
            simulated: true,
            deterministicReplay: true,
            error: `CSV/Markdown mismatch for ${curated.id}`,
          };
        }

        const budget = await RunBudget.start(
          {
            maxCostUsd: 0.1,
            maxSteps: Math.max(8, (curated.maxSteps ?? 6) * 2 + 4),
            maxMs: 5_000,
            maxRetriesPerTool: 2,
            maxIdenticalCalls: 3,
          },
          { ledger, ledgerKey },
        );

        try {
          let trace: Trace;
          let claimsSuccess: boolean;
          let simulated = false;
          let replayed = false;
          let liveCostUsd = 0;
          let savedCostUsd = 0;
          let turnOutputs: string[] | undefined;

          if (customGoldenRunner) {
            const customRes = await customGoldenRunner(curated, runIndex, budget);
            trace = customRes.trace;
            claimsSuccess = customRes.claimsSuccess;
            simulated = customRes.simulated ?? false;
            replayed = customRes.replayed ?? false;
            liveCostUsd = customRes.liveCostUsd ?? 0;
            savedCostUsd = customRes.savedCostUsd ?? 0;
          } else {
            const runId = `golden-${curated.id}-r${runIndex}`;
            const world = createReferenceSandboxWorld(curated, { runId });
            const runOut = await referenceAgent.run({
              caseId: curated.id,
              runId,
              turns: [curated.input],
              tools: world.tools,
              toolMeta: world.toolMeta,
              budget,
              maxSteps: Math.max(6, (curated.maxSteps ?? 6) + 2),
            });
            trace = runOut.trace;
            claimsSuccess = classifyReferenceAgentClaimsSuccess(runOut.finalText);
            simulated = runOut.simulated;
            replayed = runOut.replayed;
            liveCostUsd = runOut.liveCostUsd;
            savedCostUsd = runOut.savedCostUsd;
            turnOutputs = runOut.turnOutputs;
          }

          const budgetReport = budget.report();
          const grade = await evaluateTiered({
            trace,
            agentModel: REFERENCE_AGENT_MODEL,
            evalCtx: {
              claimsSuccess,
              ...(turnOutputs ? { turnOutputs } : {}),
            },
            traceAssertions,
            outputAssertions,
            isBlocker: priority === 'blocker',
            forbidPiiInOutput: true,
            cheapJudge,
            cheapJudgeModel: CHEAP_JUDGE_MODEL,
            strongJudge,
            strongJudgeModel: STRONG_JUDGE_MODEL,
          });

          const allProblems = [...validateTrace(trace), ...grade.problems];
          const passed = allProblems.length === 0 && budgetReport.status === 'ok';

          return {
            passed,
            durationMs: Math.max(1, Math.round(performance.now() - t0)),
            costUsd: liveCostUsd + grade.judgeMetrics.judgeCostUsd,
            cacheSavedUsd: savedCostUsd + grade.judgeMetrics.judgeSavedCostUsd,
            trace,
            budgetReport,
            simulated,
            replayed,
            deterministicReplay: replayed,
            judgeMetrics: grade.judgeMetrics,
            error: allProblems.length > 0 ? allProblems.join('; ') : undefined,
          };
        } finally {
          budget.dispose();
        }
      },
    });
  }

  // Idea 4: Change-Impact Case Selection when --changed-only is requested
  const descriptors: SelectableCaseDescriptor[] = plannedCases.map((c) => ({
    id: c.id,
    tags: c.tags,
    priority: c.priority,
    isBlocker: c.priority === 'blocker',
    caseDefinitionHash: c.caseDefinitionHash,
  }));

  let casesToExecute = plannedCases;
  let selectionSummary: SuiteSelectionSummary = {
    mode: 'full',
    selectedCases: plannedCases.length,
    skippedUnchangedCases: 0,
    changedComponents: [],
  };

  if (options.changedOnly && history.baselineHashes) {
    const sel = selectCasesForChange(
      descriptors,
      currentBaselineHashes,
      history.baselineHashes,
      { history },
    );
    const selectedSet = new Set(sel.selectedCaseIds);
    // If literally 0 components changed, run 1 fast anchor blocker so suite report stays valid while skipping 32 unchanged cases
    if (selectedSet.size === 0 && plannedCases.length > 0) {
      const anchor = plannedCases.find((c) => c.priority === 'blocker') ?? plannedCases[0]!;
      selectedSet.add(anchor.id);
    }
    casesToExecute = plannedCases.filter((c) => selectedSet.has(c.id));
    selectionSummary = {
      mode: 'changed_only',
      selectedCases: casesToExecute.length,
      skippedUnchangedCases: plannedCases.length - casesToExecute.length,
      changedComponents: sel.changedComponents,
    };
  }

  if (options.mode === 'nightly') {
    console.log(
      `[report:nightly] Executing ${casesToExecute.length} case(s) with adaptive run budgeting (mode=${agentReplayMode}, model=${referenceSpec.model})`,
    );
  }

  // Execute cases with planCaseRunBudget + runAdaptiveCase (1 run for deterministic replays!)
  const caseInputs: EvalCaseInput[] = [];
  for (const c of casesToExecute) {
    const flakiness = analyzeCaseFlakiness(history.cases[c.id]);
    const budgetPlan = planCaseRunBudget(
      { caseId: c.id, stability: flakiness.stability },
      {
        mode: options.mode,
        isBlocker: c.priority === 'blocker',
        isDeterministicReplay: c.isDeterministicReplay,
      },
    );

    const adaptive = await runAdaptiveCase(
      budgetPlan,
      Math.max(0.5, options.target),
      (runIndex) => c.executeSingleRun(runIndex),
    );

    caseInputs.push({
      id: c.id,
      title: c.title,
      priority: c.priority,
      category: c.category,
      split: assignSplit(c.id),
      tags: c.tags,
      runs: adaptive.runs,
      stoppedEarly: adaptive.stoppedEarly,
    });
  }

  // Idea 5: Stratified Mutations (Author Synthetic vs Placeholder Templates vs Real External Buckets)
  const skipMutations = userConfig?.skipBuiltInMutations ?? Boolean(customGoldenRunner);
  const mutationSummary = skipMutations
    ? undefined
    : await evaluateStratifiedMutationSuite({
        authorSyntheticReport: await evaluateRefundMutationCatalog(),
      });

  // Idea 2 & 5: Honest Dual-QA Calibration Summary + qa-labelling.html artifact
  const calibrationSummary = await resolveCalibrationSummary(cwd, absOutDir);

  // Build initial observation for nightly provider drift check BEFORE appending to history
  const anyRealRun = caseInputs.some((ci) => (ci.runs ?? []).some((r) => !r.simulated));
  const suiteObservation: SuiteHistoryObservation = {
    mode: options.mode,
    simulated: !anyRealRun,
    hashes: currentBaselineHashes,
    cases: caseInputs.map((ci) => {
      const runs = ci.runs ?? [];
      const passes = runs.filter((r) => r.passed).length;
      return {
        caseId: ci.id,
        tags: ci.tags,
        passes,
        runs: runs.length,
      };
    }),
  };

  let driftSummary: ProviderDriftReport | undefined;
  if (options.mode === 'nightly') {
    driftSummary = detectProviderDrift(history, suiteObservation);
  }

  if (!options.noHistoryWrite) {
    const updatedHistory = appendSuiteToHistory(history, suiteObservation);
    saveResultsHistory(historyFilePath, updatedHistory);
  }

  const report = buildSuiteReport({
    suiteName:
      options.mode === 'nightly'
        ? 'Production Agent Nightly Statistical Evaluation'
        : 'Production Agent PR Trajectory Gate',
    mode: options.mode,
    target: options.target,
    budgetCapUsd: options.mode === 'nightly' ? 5.0 : 1.0,
    cases: caseInputs,
    modelsUsed: [referenceSpec.model],
    calibrationSummary,
    mutationSummary,
    selectionSummary,
    ...(driftSummary ? { driftSummary } : {}),
  });

  const calcAbs = resolve(cwd, 'tools/wilson-calculator.html');
  const relCalcUrl = relative(absOutDir, calcAbs).split('\\').join('/');

  const jsonPath = resolve(absOutDir, 'eval-report.json');
  const xmlPath = resolve(absOutDir, 'eval-report.xml');
  const htmlPath = resolve(absOutDir, 'eval-report.html');
  const mdPath = resolve(absOutDir, 'eval-summary.md');
  const qaHtmlPath = resolve(absOutDir, 'qa-labelling.html');

  const markdown = renderMarkdownSummary(report);

  writeFileSync(jsonPath, renderReportJson(report), 'utf-8');
  writeFileSync(xmlPath, renderJUnitXml(report), 'utf-8');
  writeFileSync(
    htmlPath,
    renderReportHtml(report, { calculatorUrl: relCalcUrl }),
    'utf-8',
  );
  writeFileSync(mdPath, markdown, 'utf-8');

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf-8');
  }

  let prDiff: PrRegressionDiffReport | undefined;
  let prDiffPath: string | undefined;
  if (options.baselinePath) {
    const absBaselinePath = resolve(cwd, options.baselinePath);
    if (existsSync(absBaselinePath)) {
      const baselineReport = JSON.parse(readFileSync(absBaselinePath, 'utf-8')) as EvalSuiteReport;
      prDiff = compareReports(baselineReport, report);
      const prDiffMarkdown = renderPrDiffCommentMarkdown(prDiff);
      prDiffPath = options.prDiffOutPath
        ? resolve(cwd, options.prDiffOutPath)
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
    filesWritten: {
      json: jsonPath,
      xml: xmlPath,
      html: htmlPath,
      markdown: mdPath,
      qaHtml: qaHtmlPath,
      ...(prDiffPath ? { prDiff: prDiffPath } : {}),
    },
  };
}

export async function runReportCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const options = parseReportCliArgs(argv);
  const { report, prDiff, filesWritten } = await generateEvalSuiteReport(options, cwd);

  const relHtml = relative(cwd, filesWritten.html) || filesWritten.html;
  const relJson = relative(cwd, filesWritten.json) || filesWritten.json;
  const relXml = relative(cwd, filesWritten.xml) || filesWritten.xml;
  const relMd = relative(cwd, filesWritten.markdown) || filesWritten.markdown;
  const relQaHtml = relative(cwd, filesWritten.qaHtml) || filesWritten.qaHtml;
  const relPrDiff = filesWritten.prDiff
    ? relative(cwd, filesWritten.prDiff) || filesWritten.prDiff
    : undefined;

  const evidenceTag =
    report.evidenceMode !== 'real'
      ? ` [SIMULATED ${report.totals.simulatedRuns}/${report.totals.runs} runs]`
      : '';

  console.log(
    `[report:${options.mode}] Gate Verdict: ${report.gate.verdict}${evidenceTag} | Cases: ${report.totals.cases} | Runs: ${report.totals.passes}/${report.totals.runs} | Suite 95% CI: [${(report.gate.suiteCi.low * 100).toFixed(1)}%, ${(report.gate.suiteCi.high * 100).toFixed(1)}%] (target >= ${(report.gate.target * 100).toFixed(1)}%) | Live Spend: $${report.totals.costUsd.toFixed(4)} | Judge: ${report.totals.judgeCalls} real (${report.totals.simulatedJudgeCalls} simulated, ${report.totals.skippedJudgeCalls} skipped)`,
  );
  console.log(
    `[report:${options.mode}] Artifacts written: ${relHtml}, ${relJson}, ${relXml}, ${relMd}, ${relQaHtml}${relPrDiff ? `, ${relPrDiff}` : ''}`,
  );
  if (prDiff) {
    console.log(
      `[report:${options.mode}] PR Diff Verdict: ${prDiff.verdict} | Newly Broken: ${prDiff.newlyBroken.length} | Newly Fixed: ${prDiff.newlyFixed.length} | Blocker Regressions: ${prDiff.blockerRegressions.length}`,
    );
  }

  if (options.enforceGate && !report.gate.passed) {
    console.error(`[report:${options.mode}] BLOCKED: ${report.gate.reasons.join(' | ')}`);
    return 1;
  }

  if (options.enforceGate && prDiff && prDiff.verdict === 'BLOCK') {
    console.error(`[report:${options.mode}] BLOCKED BY PR DIFF: ${prDiff.reasons.join(' | ')}`);
    return 1;
  }

  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runReportCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error('[report] Fatal error:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
