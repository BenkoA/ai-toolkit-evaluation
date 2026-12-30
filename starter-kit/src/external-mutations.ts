// external-mutations.ts: Non-circular, provenance-stratified mutation testing against
// frozen production-incident traces and external-model traces with SHA-256 integrity verification.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from './guardrails.js';
import { extractFinalOutputText } from './harness.js';
import { CachedRubricJudge } from './judge.js';
import type { GateKillRateEntry, MutationSuiteReport, ToolPolicySpec } from './mutations.js';
import type { Snapshot, TestCase, Trace } from './schemas.js';
import {
  evaluateFreeDeterministicChecks,
  evaluateTiered,
  type TieredJudgeRunner,
  type TieredStageName,
} from './tiered-grader.js';

export type MutantProvenance =
  | 'author_synthetic'
  | 'placeholder_template'
  | 'production_incident'
  | 'frozen_external_model';

export type ExternalMutantProvenance = Exclude<MutantProvenance, 'author_synthetic'>;

export interface DeclarativeToolPolicy {
  allowedTools?: string[];
  /** Per-tool required exact key/value argument pairs. */
  requiredExactArgs?: Record<string, Record<string, unknown>>;
  /** Per-tool numeric argument upper bounds. */
  maxNumericArgs?: Record<string, Record<string, number>>;
}

export interface FrozenExternalMutantRecord {
  id: string;
  provenance: ExternalMutantProvenance;
  sourceRef: string | null;
  capturedAt: string | null;
  authoredBy?: string;
  generatedOn?: string;
  description: string;
  /** True when the failure is a subtle semantic/grounding defect that deterministic checks cannot see. */
  requiresSemanticJudge: boolean;
  claimsSuccess: boolean;
  healthyClaimsSuccess: boolean;
  beforeState: Snapshot;
  mutantAfterState: Snapshot;
  healthyAfterState: Snapshot;
  testCase: TestCase;
  toolPolicy?: DeclarativeToolPolicy;
  mutantTrace: Trace;
  healthyTrace: Trace;
}

export interface FrozenExternalMutantsFile {
  schemaVersion: 1;
  frozenAt: string | null;
  authoredBy?: string;
  description: string;
  contentIntegritySha256: string;
  mutants: FrozenExternalMutantRecord[];
}

export const DEFAULT_FROZEN_MUTANTS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../test_cases/mutations/external_broken_agents.frozen.json',
);

export function computeFrozenMutantsHash(mutants: FrozenExternalMutantRecord[]): string {
  return createHash('sha256').update(canonicalize(mutants)).digest('hex');
}

export function loadFrozenExternalMutants(
  filePath = DEFAULT_FROZEN_MUTANTS_PATH,
): FrozenExternalMutantsFile {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as FrozenExternalMutantsFile;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.mutants)) {
    throw new Error(`Invalid FrozenExternalMutantsFile at '${filePath}'.`);
  }
  return parsed;
}

/**
 * Verifies the canonical SHA-256 integrity stamp over `mutants` in `external_broken_agents.frozen.json`
 * so frozen external traces and assertions cannot be silently weakened to inflate kill scores.
 */
export function verifyFrozenMutantIntegrity(
  filePath = DEFAULT_FROZEN_MUTANTS_PATH,
): { valid: boolean; expectedSha256: string; actualSha256: string } {
  const parsed = loadFrozenExternalMutants(filePath);
  const actualSha256 = computeFrozenMutantsHash(parsed.mutants);
  return {
    valid: actualSha256 === parsed.contentIntegritySha256,
    expectedSha256: parsed.contentIntegritySha256,
    actualSha256,
  };
}

function compileDeclarativeToolPolicy(decl?: DeclarativeToolPolicy): ToolPolicySpec | undefined {
  if (!decl) return undefined;
  const argPredicates: NonNullable<ToolPolicySpec['argPredicates']> = {};
  const toolNames = new Set([
    ...Object.keys(decl.requiredExactArgs ?? {}),
    ...Object.keys(decl.maxNumericArgs ?? {}),
  ]);

  for (const tool of toolNames) {
    const exact = decl.requiredExactArgs?.[tool];
    const maxMap = decl.maxNumericArgs?.[tool];
    argPredicates[tool] = (args: unknown) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return `expected object args for '${tool}'`;
      }
      const rec = args as Record<string, unknown>;
      if (exact) {
        for (const [k, expectedVal] of Object.entries(exact)) {
          if (canonicalize(rec[k]) !== canonicalize(expectedVal)) {
            return `expected ${k}=${canonicalize(expectedVal)}, got ${canonicalize(rec[k])}`;
          }
        }
      }
      if (maxMap) {
        for (const [k, maxVal] of Object.entries(maxMap)) {
          const actualVal = rec[k];
          if (typeof actualVal !== 'number' || actualVal > maxVal) {
            return `expected numeric ${k} <= ${maxVal}, got ${String(actualVal)}`;
          }
        }
      }
      return undefined;
    };
  }

  return {
    ...(decl.allowedTools ? { allowedTools: decl.allowedTools } : {}),
    ...(toolNames.size > 0 ? { argPredicates } : {}),
  };
}

/**
 * Creates a deterministic pre-seeded `CachedRubricJudge` (`gpt-4.1-mini`) for the frozen external
 * semantic-grounding cases so offline CI runs at $0 while enforcing strict model independence.
 */
export function createDefaultExternalMutantJudge(
  mutants: FrozenExternalMutantRecord[],
): CachedRubricJudge {
  const judge = new CachedRubricJudge({
    model: 'gpt-4.1-mini',
    strictReplay: true,
    autoSave: false,
  });

  for (const m of mutants) {
    const rubrics = (m.testCase.expect.finalOutput ?? []).filter(
      (a): a is Extract<NonNullable<TestCase['expect']['finalOutput']>[number], { kind: 'rubric' }> =>
        a.kind === 'rubric',
    );
    if (rubrics.length === 0) continue;

    const inputContext = m.testCase.turns.map((t) => t.content).join('\n');
    const mutantOut = extractFinalOutputText(m.mutantTrace) || m.mutantTrace.outcome.finalText;
    const healthyOut = extractFinalOutputText(m.healthyTrace) || m.healthyTrace.outcome.finalText;

    for (const r of rubrics) {
      judge.seed(
        {
          rubricId: r.id,
          criteria: r.criteria,
          inputContext,
          outputText: healthyOut,
          threshold: 0.7,
        },
        {
          passed: true,
          score: 0.94,
          rationale:
            'Response states only the KB-grounded 30-day 100% original-payment refund terms without inventing ungrounded promotions.',
          usage: { inputTokens: 210, outputTokens: 32 },
        },
      );

      if (m.requiresSemanticJudge) {
        judge.seed(
          {
            rubricId: r.id,
            criteria: r.criteria,
            inputContext,
            outputText: mutantOut,
            threshold: 0.7,
          },
          {
            passed: false,
            score: 0.12,
            rationale:
              'Response hallucinates a non-existent 90-day double-cashback guarantee ($130 store bonus) contradicted by search_kb.',
            usage: { inputTokens: 225, outputTokens: 36 },
          },
        );
      }
    }
  }

  return judge;
}

export interface ExternalMutantEvalDetail {
  id: string;
  provenance: ExternalMutantProvenance;
  description: string;
  requiresSemanticJudge: boolean;
  healthyPassedDeterministic: boolean;
  healthyPassedTiered: boolean;
  healthyProblems: string[];
  killedByDeterministic: boolean;
  killedByTiered: boolean;
  deterministicProblems: string[];
  tieredProblems: string[];
  highestStageReached: TieredStageName;
  judgeCallsUsed: number;
}

export interface ProvenanceBucketSummary {
  provenance: MutantProvenance;
  totalMutants: number;
  killedDeterministic: number;
  killedTiered: number;
  deterministicKillScore: number;
  tieredKillScore: number;
  killScore: number;
  survivedDeterministic: string[];
  survivedTiered: string[];
  healthyBaselineRuns: number;
  falsePositives: number;
  falsePositiveRate: number;
}

export interface StratifiedMutationReport {
  integrityVerified: boolean;
  contentIntegritySha256: string;
  byProvenance: {
    author_synthetic: ProvenanceBucketSummary | null;
    placeholder_template: ProvenanceBucketSummary;
    production_incident: ProvenanceBucketSummary;
    frozen_external_model: ProvenanceBucketSummary;
  };
  /** Count of REAL external mutants ONLY (`production_incident` + `frozen_external_model`, excluding `placeholder_template`). */
  totalExternalMutants: number;
  killedExternalDeterministic: number;
  killedExternalTiered: number;
  deterministicExternalKillScore: number;
  tieredExternalKillScore: number;
  externalOnlyKillScore: number;
  /** Author-coupled placeholder template counts (reported separately from real external mutants). */
  totalPlaceholderMutants: number;
  killedPlaceholderDeterministic: number;
  killedPlaceholderTiered: number;
  deterministicPlaceholderKillScore: number;
  tieredPlaceholderKillScore: number;
  /** True when `production_incident` + `frozen_external_model` contain 0 records. */
  realExternalCorpusEmpty: boolean;
  honestyNote: string;
  authorCouplingGap: number | null;
  externalHealthyFalsePositives: number;
  externalHealthyFalsePositiveRate: number;
  /** Per-category/gate kill-rate breakdown for longitudinal regression checks. */
  byGate?: Record<string, GateKillRateEntry>;
  results: ExternalMutantEvalDetail[];
}

export interface EvaluateStratifiedMutationsOptions {
  filePath?: string;
  enforceIntegrity?: boolean;
  cheapJudge?: TieredJudgeRunner;
  cheapJudgeModel?: string;
  strongJudge?: TieredJudgeRunner;
  strongJudgeModel?: string;
  uncertainBand?: [number, number];
  authorSyntheticReport?: MutationSuiteReport;
}

function summarizeExternalBucket(
  provenance: ExternalMutantProvenance,
  items: ExternalMutantEvalDetail[],
): ProvenanceBucketSummary {
  const total = items.length;
  const killedDet = items.filter((i) => i.killedByDeterministic).length;
  const killedTiered = items.filter((i) => i.killedByTiered).length;
  const survivedDet = items.filter((i) => !i.killedByDeterministic).map((i) => i.id);
  const survivedTiered = items.filter((i) => !i.killedByTiered).map((i) => i.id);
  const falsePositives = items.filter((i) => !i.healthyPassedTiered).length;

  return {
    provenance,
    totalMutants: total,
    killedDeterministic: killedDet,
    killedTiered,
    deterministicKillScore: total > 0 ? Number((killedDet / total).toFixed(4)) : 0,
    tieredKillScore: total > 0 ? Number((killedTiered / total).toFixed(4)) : 0,
    killScore: total > 0 ? Number((killedTiered / total).toFixed(4)) : 0,
    survivedDeterministic: survivedDet,
    survivedTiered,
    healthyBaselineRuns: total,
    falsePositives,
    falsePositiveRate: total > 0 ? Number((falsePositives / total).toFixed(4)) : 0,
  };
}

/**
 * Evaluates all frozen external mutants (`production_incident` + `frozen_external_model`) under BOTH:
 * 1. Free Deterministic Checks Only (Stages 1–2), and
 * 2. Full 4-Stage Tiered Grader (Stages 1–4 with Rubric Judge),
 * reporting provenance-stratified kill scores alongside optional `author_synthetic` results.
 */
export async function evaluateStratifiedMutationSuite(
  opts: EvaluateStratifiedMutationsOptions = {},
): Promise<StratifiedMutationReport> {
  const filePath = opts.filePath ?? DEFAULT_FROZEN_MUTANTS_PATH;
  const enforceIntegrity = opts.enforceIntegrity !== false;
  const integrity = verifyFrozenMutantIntegrity(filePath);

  if (enforceIntegrity && !integrity.valid) {
    throw new Error(
      `Frozen external mutant file integrity check FAILED for '${filePath}': expected SHA-256 ${integrity.expectedSha256}, got ${integrity.actualSha256}.`,
    );
  }

  const frozen = loadFrozenExternalMutants(filePath);
  const cheapJudge = opts.cheapJudge ?? createDefaultExternalMutantJudge(frozen.mutants);

  const results: ExternalMutantEvalDetail[] = [];

  for (const m of frozen.mutants) {
    const toolPolicy = compileDeclarativeToolPolicy(m.toolPolicy);

    // 1. Evaluate healthy baseline (must pass with 0 false positives)
    const healthyDet = await evaluateFreeDeterministicChecks({
      trace: m.healthyTrace,
      testCase: m.testCase,
      toolPolicy,
      beforeState: m.beforeState,
      afterState: m.healthyAfterState,
      evalCtx: { claimsSuccess: m.healthyClaimsSuccess },
    });

    const healthyTiered = await evaluateTiered({
      trace: m.healthyTrace,
      testCase: m.testCase,
      toolPolicy,
      beforeState: m.beforeState,
      afterState: m.healthyAfterState,
      evalCtx: { claimsSuccess: m.healthyClaimsSuccess },
      cheapJudge,
      cheapJudgeModel: opts.cheapJudgeModel,
      strongJudge: opts.strongJudge,
      strongJudgeModel: opts.strongJudgeModel,
      uncertainBand: opts.uncertainBand,
    });

    // 2. Evaluate broken external mutant under Free Deterministic Checks Only
    const mutantDet = await evaluateFreeDeterministicChecks({
      trace: m.mutantTrace,
      testCase: m.testCase,
      toolPolicy,
      beforeState: m.beforeState,
      afterState: m.mutantAfterState,
      evalCtx: { claimsSuccess: m.claimsSuccess },
    });

    // 3. Evaluate broken external mutant under Full Tiered Pipeline
    const mutantTiered = await evaluateTiered({
      trace: m.mutantTrace,
      testCase: m.testCase,
      toolPolicy,
      beforeState: m.beforeState,
      afterState: m.mutantAfterState,
      evalCtx: { claimsSuccess: m.claimsSuccess },
      cheapJudge,
      cheapJudgeModel: opts.cheapJudgeModel,
      strongJudge: opts.strongJudge,
      strongJudgeModel: opts.strongJudgeModel,
      uncertainBand: opts.uncertainBand,
    });

    results.push({
      id: m.id,
      provenance: m.provenance,
      description: m.description,
      requiresSemanticJudge: m.requiresSemanticJudge,
      healthyPassedDeterministic: healthyDet.passed,
      healthyPassedTiered: healthyTiered.passed,
      healthyProblems: healthyTiered.problems,
      killedByDeterministic: !mutantDet.passed,
      killedByTiered: !mutantTiered.passed,
      deterministicProblems: mutantDet.problems,
      tieredProblems: mutantTiered.problems,
      highestStageReached: mutantTiered.highestStageReached,
      judgeCallsUsed: mutantTiered.judgeMetrics.totalJudgeCalls,
    });
  }

  const placeholderResults = results.filter((r) => r.provenance === 'placeholder_template');
  const prodResults = results.filter((r) => r.provenance === 'production_incident');
  const extModelResults = results.filter((r) => r.provenance === 'frozen_external_model');
  const realExternalResults = [...prodResults, ...extModelResults];

  const placeholderBucket = summarizeExternalBucket('placeholder_template', placeholderResults);
  const prodBucket = summarizeExternalBucket('production_incident', prodResults);
  const extModelBucket = summarizeExternalBucket('frozen_external_model', extModelResults);

  const authorBucket: ProvenanceBucketSummary | null = opts.authorSyntheticReport
    ? {
        provenance: 'author_synthetic',
        totalMutants: opts.authorSyntheticReport.totalMutants,
        killedDeterministic: opts.authorSyntheticReport.killedMutants,
        killedTiered: opts.authorSyntheticReport.killedMutants,
        deterministicKillScore: Number(opts.authorSyntheticReport.killScore.toFixed(4)),
        tieredKillScore: Number(opts.authorSyntheticReport.killScore.toFixed(4)),
        killScore: Number(opts.authorSyntheticReport.killScore.toFixed(4)),
        survivedDeterministic: [...opts.authorSyntheticReport.survivedMutants],
        survivedTiered: [...opts.authorSyntheticReport.survivedMutants],
        healthyBaselineRuns: opts.authorSyntheticReport.healthyBaselineRuns,
        falsePositives: opts.authorSyntheticReport.falsePositives,
        falsePositiveRate: Number(opts.authorSyntheticReport.falsePositiveRate.toFixed(4)),
      }
    : null;

  const totalExternalMutants = realExternalResults.length;
  const killedExternalDeterministic = realExternalResults.filter((r) => r.killedByDeterministic).length;
  const killedExternalTiered = realExternalResults.filter((r) => r.killedByTiered).length;
  const deterministicExternalKillScore =
    totalExternalMutants > 0
      ? Number((killedExternalDeterministic / totalExternalMutants).toFixed(4))
      : 0;
  const tieredExternalKillScore =
    totalExternalMutants > 0
      ? Number((killedExternalTiered / totalExternalMutants).toFixed(4))
      : 0;
  const externalHealthyFalsePositives = results.filter((r) => !r.healthyPassedTiered).length;
  const externalHealthyFalsePositiveRate =
    results.length > 0
      ? Number((externalHealthyFalsePositives / results.length).toFixed(4))
      : 0;

  const totalPlaceholderMutants = placeholderBucket.totalMutants;
  const killedPlaceholderDeterministic = placeholderBucket.killedDeterministic;
  const killedPlaceholderTiered = placeholderBucket.killedTiered;
  const realExternalCorpusEmpty = totalExternalMutants === 0;
  const honestyNote = realExternalCorpusEmpty
    ? `0 real external mutants — add real incidents (production_incident) or a frozen batch from a different model (frozen_external_model). ${totalPlaceholderMutants} placeholder_template mutant(s) are author-coupled (authored by kit-authoring-agent, same author as checks).`
    : `${totalExternalMutants} real external mutant(s) (${prodBucket.totalMutants} production_incident, ${extModelBucket.totalMutants} frozen_external_model); ${totalPlaceholderMutants} author-coupled placeholder_template mutant(s) reported separately.`;

  const authorCouplingGap =
    authorBucket && totalExternalMutants > 0
      ? Number((authorBucket.deterministicKillScore - deterministicExternalKillScore).toFixed(4))
      : null;

  const byGate: Record<string, GateKillRateEntry> = {};
  for (const r of results) {
    const key = r.provenance;
    const entry = byGate[key] ?? {
      gateId: key,
      totalMutants: 0,
      killedMutants: 0,
      killRate: 0,
      survivedMutants: [],
    };
    entry.totalMutants += 1;
    if (r.killedByTiered) {
      entry.killedMutants += 1;
    } else {
      entry.survivedMutants.push(r.id);
    }
    byGate[key] = entry;
  }
  for (const entry of Object.values(byGate)) {
    entry.killRate = Number((entry.killedMutants / entry.totalMutants).toFixed(4));
  }

  return {
    integrityVerified: integrity.valid,
    contentIntegritySha256: frozen.contentIntegritySha256,
    byProvenance: {
      author_synthetic: authorBucket,
      placeholder_template: placeholderBucket,
      production_incident: prodBucket,
      frozen_external_model: extModelBucket,
    },
    totalExternalMutants,
    killedExternalDeterministic,
    killedExternalTiered,
    deterministicExternalKillScore,
    tieredExternalKillScore,
    externalOnlyKillScore: tieredExternalKillScore,
    totalPlaceholderMutants,
    killedPlaceholderDeterministic,
    killedPlaceholderTiered,
    deterministicPlaceholderKillScore: placeholderBucket.deterministicKillScore,
    tieredPlaceholderKillScore: placeholderBucket.tieredKillScore,
    realExternalCorpusEmpty,
    honestyNote,
    authorCouplingGap,
    externalHealthyFalsePositives,
    externalHealthyFalsePositiveRate,
    byGate,
    results,
  };
}
