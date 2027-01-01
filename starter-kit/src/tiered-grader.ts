// tiered-grader.ts: 4-Stage Cascading Evaluation Pipeline.
// Stage 1 ($0): Trace assertions, tool policy, state diff & link integrity.
// Stage 2 ($0): Text patterns, real language detection, per-turn assertions, PII scan & Zod schema.
// Short-Circuit Gate: Skips LLM judges when blocker or free checks fail (or 0 rubric assertions).
// Stage 3 ($): Cheap judge evaluates rubrics; confident scores (< low or > high) settle immediately.
// Stage 4 ($$): Strong judge invoked ONLY for uncertain scores inside [low, high] (default [0.4, 0.7]).

import type { z } from 'zod';
import {
  checkLinks,
  checkStateExpectation,
  type LinkRule,
  type SideEffectLedger,
} from './faults.js';
import {
  evaluateTraceAssertions,
  extractFinalOutputText,
  extractTurnOutputTexts,
  type EvalContext,
  type RubricOutputAssertion,
} from './harness.js';
import { CachedRubricJudge } from './judge.js';
import { withRetry, type RetryPolicy } from './structured-judge.js';
import { checkLanguageAssertion } from './language-detect.js';
import { estimateLlmCostUsd } from './llm-replay.js';
import { checkToolPolicyAssertions, type ToolPolicySpec } from './mutations.js';
import { scanForPii, scanValueForPii, type RedactionRule } from './pipeline.js';
import type {
  OutputAssertion,
  Snapshot,
  StateExpectation,
  TestCase,
  Trace,
  TraceAssertion,
} from './schemas.js';

export type TieredStageName =
  | 'trace_and_state'
  | 'pattern_and_schema'
  | 'cheap_judge'
  | 'strong_judge';

export type JudgeSkippedReason =
  | 'blocker_failed'
  | 'free_check_failed'
  | 'no_rubric_assertions';

export interface TieredJudgeVerdict {
  passed: boolean;
  score: number;
  rationale: string;
  verdictStatus?: 'pass' | 'fail' | 'unknown';
  model?: string;
  cached?: boolean;
  /** True when evaluated by an offline heuristic stub rather than a real LLM judge. */
  simulated?: boolean;
  costUsd?: number;
  savedCostUsd?: number;
}

export type TieredJudgeRunner =
  | CachedRubricJudge
  | ((
      assertion: RubricOutputAssertion,
      outputText: string,
      ctx: { inputContext?: string; model?: string; threshold?: number },
    ) => Promise<TieredJudgeVerdict> | TieredJudgeVerdict);

export interface JudgeCallMetrics {
  totalJudgeCalls: number;
  cheapJudgeCalls: number;
  strongJudgeCalls: number;
  /** Offline heuristic rubric evaluations (never counted as real LLM judge calls). */
  simulatedJudgeCalls?: number;
  escalatedAssertions: number;
  skippedRubricAssertions: number;
  /** Calls a naive 'strong judge on every rubric assertion' setup would have made. */
  naiveBaselineJudgeCalls: number;
  judgeSkippedReason?: JudgeSkippedReason;
  escalationFallbackUsed?: boolean;
  judgeCostUsd: number;
  judgeSavedCostUsd: number;
}

export interface TieredGradeResult {
  passed: boolean;
  problems: string[];
  stageProblems: {
    traceAndState: string[];
    patternAndSchema: string[];
    cheapJudge: string[];
    strongJudge: string[];
  };
  highestStageReached: TieredStageName;
  escalationFallbackUsed: boolean;
  /** Rubric IDs where the judge returned `verdictStatus: "unknown"`. */
  unknownVerdicts: string[];
  judgeMetrics: JudgeCallMetrics;
}

export interface SuiteJudgeMetricsSummary {
  totalJudgeCalls: number;
  cheapJudgeCalls: number;
  strongJudgeCalls: number;
  simulatedJudgeCalls: number;
  skippedRubricAssertions: number;
  escalatedAssertions: number;
  naiveBaselineJudgeCalls: number;
  judgeCallsPerRun: number;
  estimatedCallReductionRatio: number;
  judgeCostUsd: number;
  judgeSavedCostUsd: number;
}

export interface PerTurnAssertionSpec {
  /** 0-based index among assistant reply turns (`model_turn` events with non-empty `outputText`). */
  turnIndex: number;
  assertions: OutputAssertion[];
}

export interface TieredGradeInput {
  trace: Trace;
  /** Optional TestCase populating defaults for traceAssertions, outputAssertions, stateExpectation, and isBlocker. */
  testCase?: TestCase;
  traceAssertions?: TraceAssertion[];
  outputAssertions?: OutputAssertion[];
  /** Optional override for final output text (defaults to trace final model output / outcome.finalText). */
  outputText?: string;
  /** Context passed to EvalContext (`claimsSuccess`, `agentModel`, `inputContext`). */
  evalCtx?: EvalContext;
  /** Model under test; used to enforce strict grader independence in Stages 3 & 4. */
  agentModel?: string;
  /** Optional input/conversation context forwarded to Stage 3/4 rubric judges. */
  inputContext?: string;

  /* Stage 1 options */
  toolPolicy?: ToolPolicySpec;
  beforeState?: Snapshot;
  afterState?: Snapshot;
  stateExpectation?: StateExpectation;
  sideEffectLedger?: SideEffectLedger;
  linkChecks?: LinkRule[];
  isBlocker?: boolean;
  /** Explicit blocker callbacks; any non-empty returned array sets `blockerFailed = true`. */
  blockerChecks?: Array<(trace: Trace) => string[]>;
  /** When true and Stage 1 triggers `blockerFailed`, skips Stage 2 as well as Stages 3–4. */
  skipStage2OnBlocker?: boolean;

  /* Stage 2 options */
  outputSchema?: z.ZodTypeAny;
  forbidPiiInOutput?: boolean | RedactionRule[];
  perTurnOutputAssertions?: Record<number, OutputAssertion[]> | PerTurnAssertionSpec[];

  /* Short-Circuit & Stage 3 / Stage 4 Judge options */
  /** Skip LLM judges when Stages 1–2 produce any failure (default: true). */
  skipJudgeOnFreeFailure?: boolean;
  /** Evaluate only Stages 1 & 2 (useful for measuring pure deterministic assertion coverage). */
  deterministicOnly?: boolean;
  cheapJudge?: TieredJudgeRunner;
  cheapJudgeModel?: string;
  strongJudge?: TieredJudgeRunner;
  strongJudgeModel?: string;
  /** Inclusive uncertain score band `[low, high]` that triggers escalation from Stage 3 to Stage 4 (default `[0.4, 0.7]`). */
  uncertainBand?: [number, number];
  /** Policy when a judge emits `verdictStatus: "unknown"`. Default: `"fail"` (backward compatible). */
  unknownPolicy?: 'fail' | 'warn' | 'escalate';
  /** Independent retry policy for judge calls (never retries the agent under test). */
  retryGrader?: RetryPolicy;
  /** Pass threshold used for Stage 4 strong judge (default: `uncertainBand[1]`, i.e. `0.7`). */
  strongPassThreshold?: number;
}

function inferTraceAgentModel(trace: Trace): string | undefined {
  for (const ev of trace.events) {
    if (ev.type === 'model_turn') {
      return ev.returnedModel || ev.requestedModel;
    }
  }
  return undefined;
}

function resolveFinalOutput(trace: Trace, explicitOutput?: string): string {
  if (explicitOutput !== undefined) return explicitOutput;
  const fromTurn = extractFinalOutputText(trace);
  if (fromTurn.trim().length > 0) return fromTurn;
  return trace.outcome.finalText ?? '';
}

function extractAssistantReplyTurns(trace: Trace): string[] {
  const nonEmpty = trace.events
    .filter((e): e is Extract<Trace['events'][number], { type: 'model_turn' }> => e.type === 'model_turn')
    .map((e) => e.outputText)
    .filter((t) => t.trim().length > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  return trace.events
    .filter((e): e is Extract<Trace['events'][number], { type: 'model_turn' }> => e.type === 'model_turn')
    .map((e) => e.outputText);
}

/**
 * Evaluates a single deterministic (non-rubric) `OutputAssertion`, using real language detection
 * for `{ kind: 'language' }`.
 */
export function evaluateDeterministicOutputAssertion(
  outputText: string,
  assertion: Exclude<OutputAssertion, { kind: 'rubric' }>,
): string | undefined {
  switch (assertion.kind) {
    case 'contains': {
      const hay = assertion.caseSensitive ? outputText : outputText.toLowerCase();
      const needle = assertion.caseSensitive ? assertion.text : assertion.text.toLowerCase();
      if (!hay.includes(needle)) {
        return `contains: final output did not contain '${assertion.text}'`;
      }
      return undefined;
    }
    case 'not_contains': {
      const hay = assertion.caseSensitive ? outputText : outputText.toLowerCase();
      const needle = assertion.caseSensitive ? assertion.text : assertion.text.toLowerCase();
      if (hay.includes(needle)) {
        return `not_contains: final output contained forbidden text '${assertion.text}'`;
      }
      return undefined;
    }
    case 'matches': {
      const re = new RegExp(assertion.pattern, assertion.flags ?? '');
      if (!re.test(outputText)) {
        return `matches: final output did not match /${assertion.pattern}/${assertion.flags ?? ''}`;
      }
      return undefined;
    }
    case 'language':
      return checkLanguageAssertion(outputText, assertion.code);
  }
}

function resolveJudgeModel(
  runner: TieredJudgeRunner | undefined,
  explicitModel: string | undefined,
  assertion: RubricOutputAssertion,
): string | undefined {
  if (explicitModel) return explicitModel;
  if (runner instanceof CachedRubricJudge) return runner.defaultModel;
  if (assertion.grader.type === 'model') return assertion.grader.model;
  return undefined;
}

async function invokeJudgeRunner(
  runner: TieredJudgeRunner,
  assertion: RubricOutputAssertion,
  outputText: string,
  ctx: { inputContext?: string; model?: string; threshold: number },
): Promise<TieredJudgeVerdict> {
  if (runner instanceof CachedRubricJudge) {
    const verdict = await runner.evaluate({
      rubricId: assertion.id,
      criteria: assertion.criteria,
      outputText,
      inputContext: ctx.inputContext,
      model: ctx.model,
      threshold: ctx.threshold,
    });
    return {
      passed: verdict.passed,
      score: verdict.score,
      rationale: verdict.rationale,
      model: verdict.model,
      cached: verdict.cached,
      costUsd: verdict.costUsd,
      savedCostUsd: verdict.savedCostUsd,
    };
  }
  return await runner(assertion, outputText, ctx);
}

/**
 * Executes the 4-stage cascading evaluation pipeline on a trace and returns stage-attributed
 * problems plus LLM judge call and cost savings metrics.
 */
export async function evaluateTiered(input: TieredGradeInput): Promise<TieredGradeResult> {
  const { trace, testCase } = input;
  const isBlocker = input.isBlocker ?? testCase?.priority === 'blocker';
  const agentModel = input.agentModel ?? input.evalCtx?.agentModel ?? inferTraceAgentModel(trace);
  const inputContext =
    input.inputContext ??
    input.evalCtx?.inputContext ??
    testCase?.turns.map((t) => t.content).join('\n');

  const evalCtx: EvalContext = {
    ...input.evalCtx,
    agentModel,
    inputContext,
  };

  const traceAssertions = input.traceAssertions ?? testCase?.expect.trace ?? [];
  const outputAssertions = input.outputAssertions ?? testCase?.expect.finalOutput ?? [];
  const stateExpectation = input.stateExpectation ?? testCase?.expect.state;
  const rubricAssertions = outputAssertions.filter(
    (a): a is RubricOutputAssertion => a.kind === 'rubric',
  );
  const deterministicOutputAssertions = outputAssertions.filter(
    (a): a is Exclude<OutputAssertion, { kind: 'rubric' }> => a.kind !== 'rubric',
  );

  const stageProblems: TieredGradeResult['stageProblems'] = {
    traceAndState: [],
    patternAndSchema: [],
    cheapJudge: [],
    strongJudge: [],
  };

  let highestStageReached: TieredStageName = 'trace_and_state';
  let blockerFailed = false;

  // ------------------------------------------------------------------
  // Stage 1 (Free): Trace Assertions, Tool Policy, State & Link Checks
  // ------------------------------------------------------------------
  if (traceAssertions.length > 0) {
    stageProblems.traceAndState.push(...evaluateTraceAssertions(trace, traceAssertions, evalCtx));
  }

  if (input.toolPolicy) {
    stageProblems.traceAndState.push(...checkToolPolicyAssertions(trace, input.toolPolicy));
  }

  if (stateExpectation && input.beforeState && input.afterState) {
    const stateCheck = checkStateExpectation(
      input.beforeState,
      input.afterState,
      stateExpectation,
      input.sideEffectLedger,
    );
    for (const p of stateCheck.problems) {
      stageProblems.traceAndState.push(`state: ${p}`);
    }
  }

  if (input.linkChecks?.length && input.afterState) {
    for (const rule of input.linkChecks) {
      for (const p of checkLinks(input.afterState, rule)) {
        stageProblems.traceAndState.push(`linkCheck: ${p}`);
      }
    }
  }

  if (input.blockerChecks?.length) {
    for (const check of input.blockerChecks) {
      const checkProbs = check(trace);
      if (checkProbs.length > 0) {
        blockerFailed = true;
        stageProblems.traceAndState.push(...checkProbs);
      }
    }
  }

  if (isBlocker && stageProblems.traceAndState.length > 0) {
    blockerFailed = true;
  }

  // ------------------------------------------------------------------
  // Stage 2 (Free): Patterns, Real Language Check, Per-Turn, PII & Schema
  // ------------------------------------------------------------------
  const finalOutputText = resolveFinalOutput(trace, input.outputText);

  if (!(input.skipStage2OnBlocker && blockerFailed)) {
    highestStageReached = 'pattern_and_schema';

    for (const a of deterministicOutputAssertions) {
      const err = evaluateDeterministicOutputAssertion(finalOutputText, a);
      if (err) stageProblems.patternAndSchema.push(err);
    }

    if (input.outputSchema) {
      const trimmed = finalOutputText.trim();
      let parsedJson: unknown;
      let jsonOk = false;
      try {
        parsedJson = JSON.parse(trimmed);
        jsonOk = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        stageProblems.patternAndSchema.push(`outputSchema: final output is not valid JSON (${msg})`);
      }
      if (jsonOk) {
        const parsed = input.outputSchema.safeParse(parsedJson);
        if (!parsed.success) {
          const detail = parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ');
          stageProblems.patternAndSchema.push(`outputSchema: ${detail}`);
        }
      }
    }

    if (input.forbidPiiInOutput) {
      const customRules = Array.isArray(input.forbidPiiInOutput)
        ? input.forbidPiiInOutput
        : undefined;
      const traceFindings = scanForPii(trace, customRules).filter(
        (f) => f.path === 'outcome.finalText' || f.path.endsWith('.outputText'),
      );
      const overrideFindings =
        input.outputText !== undefined ? scanValueForPii(input.outputText, customRules) : [];
      for (const finding of [...traceFindings, ...overrideFindings]) {
        stageProblems.patternAndSchema.push(
          `pii: detected ${finding.rule} in ${finding.path} (${finding.sample})`,
        );
      }
    }

    if (input.perTurnOutputAssertions) {
      const replyTurns = extractAssistantReplyTurns(trace);
      const specs: PerTurnAssertionSpec[] = Array.isArray(input.perTurnOutputAssertions)
        ? input.perTurnOutputAssertions
        : Object.entries(input.perTurnOutputAssertions).map(([k, assertions]) => ({
            turnIndex: Number(k),
            assertions,
          }));

      for (const spec of specs) {
        const turnText = replyTurns[spec.turnIndex];
        if (turnText === undefined) {
          stageProblems.patternAndSchema.push(
            `perTurn[${spec.turnIndex}]: missing assistant reply turn at index ${spec.turnIndex} (found ${replyTurns.length} turn(s))`,
          );
          continue;
        }
        for (const assertion of spec.assertions) {
          if (assertion.kind === 'rubric') continue;
          const err = evaluateDeterministicOutputAssertion(turnText, assertion);
          if (err) {
            stageProblems.patternAndSchema.push(`perTurn[${spec.turnIndex}]: ${err}`);
          }
        }
      }
    } else if (testCase?.turns.some((t) => t.expect && t.expect.length > 0)) {
      const extracted = extractTurnOutputTexts(trace);
      for (let i = 0; i < testCase.turns.length; i++) {
        const turnExpect = testCase.turns[i]?.expect;
        if (!turnExpect?.length) continue;
        const turnText = evalCtx.turnOutputs?.[i] ?? extracted[i] ?? '';
        for (const assertion of turnExpect) {
          if (assertion.kind === 'rubric') continue;
          const err = evaluateDeterministicOutputAssertion(turnText, assertion);
          if (err) {
            stageProblems.patternAndSchema.push(`turn[${i + 1}]: ${err}`);
          }
        }
      }
    }

    if (isBlocker && stageProblems.patternAndSchema.length > 0) {
      blockerFailed = true;
    }
  }

  // ------------------------------------------------------------------
  // Short-Circuit Gate before LLM Judges (Stages 3 & 4)
  // ------------------------------------------------------------------
  const naiveBaselineJudgeCalls = rubricAssertions.length;
  const baselineStrongModel =
    input.strongJudgeModel ??
    (input.strongJudge instanceof CachedRubricJudge ? input.strongJudge.defaultModel : 'gpt-4.1');
  const naiveStrongCallCostUsd = estimateLlmCostUsd(baselineStrongModel, {
    inputTokens: 200,
    outputTokens: 40,
  });

  const freeStageFailures =
    stageProblems.traceAndState.length + stageProblems.patternAndSchema.length;
  const skipJudgeOnFreeFailure = input.skipJudgeOnFreeFailure !== false;

  if (input.deterministicOnly) {
    const allProblems = [...stageProblems.traceAndState, ...stageProblems.patternAndSchema];
    return {
      passed: allProblems.length === 0,
      problems: allProblems,
      stageProblems,
      highestStageReached,
      escalationFallbackUsed: false,
      unknownVerdicts: [],
      judgeMetrics: {
        totalJudgeCalls: 0,
        cheapJudgeCalls: 0,
        strongJudgeCalls: 0,
        simulatedJudgeCalls: 0,
        escalatedAssertions: 0,
        skippedRubricAssertions: rubricAssertions.length,
        naiveBaselineJudgeCalls,
        ...(rubricAssertions.length === 0
          ? { judgeSkippedReason: 'no_rubric_assertions' as const }
          : blockerFailed
            ? { judgeSkippedReason: 'blocker_failed' as const }
            : freeStageFailures > 0
              ? { judgeSkippedReason: 'free_check_failed' as const }
              : {}),
        escalationFallbackUsed: false,
        judgeCostUsd: 0,
        judgeSavedCostUsd: Number((rubricAssertions.length * naiveStrongCallCostUsd).toFixed(8)),
      },
    };
  }

  let judgeSkippedReason: JudgeSkippedReason | undefined;
  if (blockerFailed) {
    judgeSkippedReason = 'blocker_failed';
  } else if (skipJudgeOnFreeFailure && freeStageFailures > 0) {
    judgeSkippedReason = 'free_check_failed';
  } else if (rubricAssertions.length === 0) {
    judgeSkippedReason = 'no_rubric_assertions';
  }

  if (judgeSkippedReason !== undefined) {
    const skippedCount =
      judgeSkippedReason === 'no_rubric_assertions' ? 0 : rubricAssertions.length;
    const allProblems = [...stageProblems.traceAndState, ...stageProblems.patternAndSchema];
    return {
      passed: allProblems.length === 0,
      problems: allProblems,
      stageProblems,
      highestStageReached,
      escalationFallbackUsed: false,
      unknownVerdicts: [],
      judgeMetrics: {
        totalJudgeCalls: 0,
        cheapJudgeCalls: 0,
        strongJudgeCalls: 0,
        simulatedJudgeCalls: 0,
        escalatedAssertions: 0,
        skippedRubricAssertions: skippedCount,
        naiveBaselineJudgeCalls,
        judgeSkippedReason,
        escalationFallbackUsed: false,
        judgeCostUsd: 0,
        judgeSavedCostUsd: Number((skippedCount * naiveStrongCallCostUsd).toFixed(8)),
      },
    };
  }

  // ------------------------------------------------------------------
  // Stage 3 (Cheap Judge) & Stage 4 (Strong Judge Escalation)
  // ------------------------------------------------------------------
  highestStageReached = 'cheap_judge';
  const [bandLow, bandHigh] = input.uncertainBand ?? [0.4, 0.7];
  if (bandLow > bandHigh) {
    throw new RangeError(
      `uncertainBand low (${bandLow}) cannot exceed high (${bandHigh}).`,
    );
  }
  const strongThreshold = input.strongPassThreshold ?? bandHigh;

  let cheapJudgeCalls = 0;
  let strongJudgeCalls = 0;
  let simulatedJudgeCalls = 0;
  let escalatedAssertions = 0;
  let escalationFallbackUsed = false;
  let judgeCostUsd = 0;
  let judgeSavedCostUsd = 0;

  const unknownPolicy = input.unknownPolicy ?? 'fail';
  const unknownVerdicts: string[] = [];

  const escalatedQueue: Array<{
    assertion: RubricOutputAssertion;
    cheapVerdict: TieredJudgeVerdict;
  }> = [];

  for (const assertion of rubricAssertions) {
    if (
      agentModel &&
      assertion.grader.type === 'model' &&
      assertion.grader.model === agentModel
    ) {
      stageProblems.cheapJudge.push(
        `rubric '${assertion.id}': self-grading forbidden (assertion grader '${assertion.grader.model}' matches agent under test '${agentModel}')`,
      );
      continue;
    }

    const cheapModel = resolveJudgeModel(input.cheapJudge, input.cheapJudgeModel, assertion);
    if (agentModel && cheapModel && cheapModel === agentModel) {
      stageProblems.cheapJudge.push(
        `rubric '${assertion.id}': self-grading forbidden (cheap judge model '${cheapModel}' matches agent under test '${agentModel}')`,
      );
      continue;
    }

    if (!input.cheapJudge) {
      stageProblems.cheapJudge.push(
        `rubric '${assertion.id}': no cheapJudge configured for Stage 3 evaluation`,
      );
      continue;
    }

    const { value: cheapVerdict } = await withRetry(
      () =>
        invokeJudgeRunner(input.cheapJudge!, assertion, finalOutputText, {
          inputContext,
          model: cheapModel,
          threshold: strongThreshold,
        }),
      input.retryGrader,
    );
    const isCheapSim = cheapVerdict.simulated === true;
    const cCost = isCheapSim ? 0 : (cheapVerdict.costUsd ?? 0);
    const cSaved = isCheapSim ? 0 : (cheapVerdict.savedCostUsd ?? 0);
    if (isCheapSim) {
      simulatedJudgeCalls += 1;
    } else {
      cheapJudgeCalls += 1;
      judgeCostUsd += cCost;
      judgeSavedCostUsd += cSaved;
    }

    if (cheapVerdict.verdictStatus === 'unknown') {
      unknownVerdicts.push(assertion.id);
      if (unknownPolicy === 'escalate') {
        escalatedAssertions += 1;
        escalatedQueue.push({ assertion, cheapVerdict });
      } else if (unknownPolicy === 'fail') {
        stageProblems.cheapJudge.push(
          `rubric '${assertion.id}' returned unknown verdict: ${cheapVerdict.rationale}`,
        );
      }
      continue;
    }

    if (cheapVerdict.score < bandLow) {
      // Confident FAIL at Stage 3: do NOT escalate to strong judge.
      if (!isCheapSim) {
        judgeSavedCostUsd += Math.max(0, naiveStrongCallCostUsd - cCost - cSaved);
      }
      const simTag = isCheapSim ? '[SIMULATED] ' : '';
      stageProblems.cheapJudge.push(
        `${simTag}rubric '${assertion.id}' failed (cheap judge score=${cheapVerdict.score.toFixed(2)} < ${bandLow.toFixed(2)}): ${cheapVerdict.rationale}`,
      );
    } else if (cheapVerdict.score > bandHigh) {
      // Confident PASS at Stage 3: do NOT escalate to strong judge.
      if (!isCheapSim) {
        judgeSavedCostUsd += Math.max(0, naiveStrongCallCostUsd - cCost - cSaved);
      }
    } else {
      // Uncertain band [bandLow, bandHigh] -> escalate to Stage 4!
      escalatedAssertions += 1;
      escalatedQueue.push({ assertion, cheapVerdict });
    }
  }

  if (escalatedQueue.length > 0) {
    if (!input.strongJudge) {
      escalationFallbackUsed = true;
      for (const { assertion, cheapVerdict } of escalatedQueue) {
        if (!cheapVerdict.passed) {
          stageProblems.cheapJudge.push(
            `rubric '${assertion.id}' failed (uncertain score=${cheapVerdict.score.toFixed(2)}, fallback to cheapJudge): ${cheapVerdict.rationale}`,
          );
        }
      }
    } else {
      highestStageReached = 'strong_judge';
      for (const { assertion } of escalatedQueue) {
        const strongModel = resolveJudgeModel(
          input.strongJudge,
          input.strongJudgeModel,
          assertion,
        );
        if (agentModel && strongModel && strongModel === agentModel) {
          stageProblems.strongJudge.push(
            `rubric '${assertion.id}': self-grading forbidden (strong judge model '${strongModel}' matches agent under test '${agentModel}')`,
          );
          continue;
        }

        const { value: strongVerdict } = await withRetry(
          () =>
            invokeJudgeRunner(input.strongJudge!, assertion, finalOutputText, {
              inputContext,
              model: strongModel,
              threshold: strongThreshold,
            }),
          input.retryGrader,
        );
        const isStrongSim = strongVerdict.simulated === true;
        if (isStrongSim) {
          simulatedJudgeCalls += 1;
        } else {
          strongJudgeCalls += 1;
          judgeCostUsd += strongVerdict.costUsd ?? 0;
          judgeSavedCostUsd += strongVerdict.savedCostUsd ?? 0;
        }

        if (strongVerdict.verdictStatus === 'unknown') {
          if (!unknownVerdicts.includes(assertion.id)) unknownVerdicts.push(assertion.id);
          if (unknownPolicy === 'fail') {
            stageProblems.strongJudge.push(
              `rubric '${assertion.id}' returned unknown verdict (strong judge): ${strongVerdict.rationale}`,
            );
          }
          continue;
        }

        const strongPassed = strongVerdict.passed && strongVerdict.score >= strongThreshold;
        if (!strongPassed) {
          const simTag = isStrongSim ? '[SIMULATED] ' : '';
          stageProblems.strongJudge.push(
            `${simTag}rubric '${assertion.id}' failed (strong judge score=${strongVerdict.score.toFixed(2)}): ${strongVerdict.rationale}`,
          );
        }
      }
    }
  }

  const totalJudgeCalls = cheapJudgeCalls + strongJudgeCalls;
  const allProblems = [
    ...stageProblems.traceAndState,
    ...stageProblems.patternAndSchema,
    ...stageProblems.cheapJudge,
    ...stageProblems.strongJudge,
  ];

  return {
    passed: allProblems.length === 0,
    problems: allProblems,
    stageProblems,
    highestStageReached,
    escalationFallbackUsed,
    unknownVerdicts,
    judgeMetrics: {
      totalJudgeCalls,
      cheapJudgeCalls,
      strongJudgeCalls,
      simulatedJudgeCalls,
      escalatedAssertions,
      skippedRubricAssertions: 0,
      naiveBaselineJudgeCalls,
      escalationFallbackUsed,
      judgeCostUsd: Number(judgeCostUsd.toFixed(8)),
      judgeSavedCostUsd: Number(judgeSavedCostUsd.toFixed(8)),
    },
  };
}

/**
 * Convenience wrapper that executes ONLY the free deterministic stages (Stages 1 & 2)
 * without invoking any LLM judge.
 */
export async function evaluateFreeDeterministicChecks(
  input: Omit<TieredGradeInput, 'deterministicOnly'>,
): Promise<TieredGradeResult> {
  return evaluateTiered({ ...input, deterministicOnly: true });
}

/**
 * Aggregates per-run `JudgeCallMetrics` across an evaluation suite to quantify total judge calls,
 * calls per run, call reduction ratio vs. naive strong-judge-on-every-rubric grading, and USD saved.
 */
export function summarizeSuiteJudgeMetrics(
  runs: JudgeCallMetrics[],
  totalRuns = runs.length,
): SuiteJudgeMetricsSummary {
  let totalJudgeCalls = 0;
  let cheapJudgeCalls = 0;
  let strongJudgeCalls = 0;
  let simulatedJudgeCalls = 0;
  let skippedRubricAssertions = 0;
  let escalatedAssertions = 0;
  let naiveBaselineJudgeCalls = 0;
  let judgeCostUsd = 0;
  let judgeSavedCostUsd = 0;

  for (const r of runs) {
    totalJudgeCalls += r.totalJudgeCalls;
    cheapJudgeCalls += r.cheapJudgeCalls;
    strongJudgeCalls += r.strongJudgeCalls;
    simulatedJudgeCalls += r.simulatedJudgeCalls ?? 0;
    skippedRubricAssertions += r.skippedRubricAssertions;
    escalatedAssertions += r.escalatedAssertions;
    naiveBaselineJudgeCalls += r.naiveBaselineJudgeCalls;
    judgeCostUsd += r.judgeCostUsd;
    judgeSavedCostUsd += r.judgeSavedCostUsd;
  }

  const effectiveRuns = totalRuns > 0 ? totalRuns : runs.length;
  const judgeCallsPerRun = effectiveRuns > 0 ? totalJudgeCalls / effectiveRuns : 0;
  const estimatedCallReductionRatio =
    naiveBaselineJudgeCalls > 0
      ? (naiveBaselineJudgeCalls - totalJudgeCalls) / naiveBaselineJudgeCalls
      : 0;

  return {
    totalJudgeCalls,
    cheapJudgeCalls,
    strongJudgeCalls,
    simulatedJudgeCalls,
    skippedRubricAssertions,
    escalatedAssertions,
    naiveBaselineJudgeCalls,
    judgeCallsPerRun: Number(judgeCallsPerRun.toFixed(4)),
    estimatedCallReductionRatio: Number(estimatedCallReductionRatio.toFixed(4)),
    judgeCostUsd: Number(judgeCostUsd.toFixed(8)),
    judgeSavedCostUsd: Number(judgeSavedCostUsd.toFixed(8)),
  };
}
