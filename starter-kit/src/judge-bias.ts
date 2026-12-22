// judge-bias.ts: Judge bias diagnostics (verbosity, format sensitivity, pairwise position).
// Re-exported from judge.ts for 100% backward compatibility.

import { CachedRubricJudge, type JudgeTransport, type RubricInput } from './judge.js';
import { mean, pearsonCorrelation, spearmanCorrelation } from './stats.js';

/* ================================================================== */
/* Judge Bias Diagnostics (Verbosity, Format Sensitivity, Position)   */
/* ================================================================== */

export interface JudgeVerbosityBiasItem {
  id?: string;
  outputText: string;
  /** Judge continuous score in [0, 1] (or 1 / 0 for binary verdicts). */
  score: number;
  passed?: boolean;
  /** Optional ground-truth human label so correlation can be measured within equal-quality strata. */
  humanPassed?: boolean;
}

export interface JudgeVerbosityBiasOptions {
  /** Maximum acceptable |correlation| between output length and judge score before flagging verbosity bias (default 0.35). */
  maxAbsCorrelation?: number;
}

export interface JudgeVerbosityBiasReport {
  sampleCount: number;
  maxAbsCorrelation: number;
  /** Pearson linear correlation between character length and judge score. */
  charPearsonR: number;
  /** Spearman rank correlation between character length and judge score. */
  charSpearmanRho: number;
  /** Spearman rank correlation between word count and judge score. */
  wordSpearmanRho: number;
  /** Length-vs-score Spearman rho strictly within human-PASS items (controls for short crash messages). */
  withinHumanPassRho: number | null;
  /** Length-vs-score Spearman rho strictly within human-FAIL items (detects verbose bluffing inflating scores). */
  withinHumanFailRho: number | null;
  /** Effective correlation tested against `maxAbsCorrelation`. */
  effectiveCorrelation: number;
  meanCharsJudgePass: number | null;
  meanCharsJudgeFail: number | null;
  biased: boolean;
  summary: string;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/**
 * Measures whether an LLM judge systematically rewards longer outputs
 * (verbosity bias). When `humanPassed` labels are supplied, controls for true
 * quality differences by checking length-vs-score correlation within human-PASS
 * and human-FAIL strata separately.
 */
export function checkJudgeVerbosityBias(
  items: ReadonlyArray<JudgeVerbosityBiasItem>,
  opts: JudgeVerbosityBiasOptions = {},
): JudgeVerbosityBiasReport {
  if (items.length < 2) {
    throw new RangeError('checkJudgeVerbosityBias requires at least 2 evaluated items.');
  }
  const maxAbsCorrelation = opts.maxAbsCorrelation ?? 0.35;
  if (!(maxAbsCorrelation > 0 && maxAbsCorrelation <= 1)) {
    throw new RangeError(`maxAbsCorrelation must be in (0, 1], got ${maxAbsCorrelation}`);
  }

  const charLengths = items.map((i) => i.outputText.length);
  const wordLengths = items.map((i) => countWords(i.outputText));
  const scores = items.map((i) => i.score);

  const charPearsonR = Number(pearsonCorrelation(charLengths, scores).toFixed(4));
  const charSpearmanRho = Number(spearmanCorrelation(charLengths, scores).toFixed(4));
  const wordSpearmanRho = Number(spearmanCorrelation(wordLengths, scores).toFixed(4));

  const humanPassItems = items.filter((i) => i.humanPassed === true);
  const humanFailItems = items.filter((i) => i.humanPassed === false);

  const withinHumanPassRho =
    humanPassItems.length >= 3
      ? Number(
          spearmanCorrelation(
            humanPassItems.map((i) => i.outputText.length),
            humanPassItems.map((i) => i.score),
          ).toFixed(4),
        )
      : null;

  const withinHumanFailRho =
    humanFailItems.length >= 3
      ? Number(
          spearmanCorrelation(
            humanFailItems.map((i) => i.outputText.length),
            humanFailItems.map((i) => i.score),
          ).toFixed(4),
        )
      : null;

  const stratumCorrs = [withinHumanPassRho, withinHumanFailRho].filter(
    (v): v is number => v !== null,
  );
  const effectiveCorrelation =
    stratumCorrs.length > 0
      ? stratumCorrs.reduce((best, c) => (Math.abs(c) > Math.abs(best) ? c : best), 0)
      : charSpearmanRho;

  const passChars = items
    .filter((i) => (i.passed ?? i.score >= 0.7) === true)
    .map((i) => i.outputText.length);
  const failChars = items
    .filter((i) => (i.passed ?? i.score >= 0.7) === false)
    .map((i) => i.outputText.length);

  const meanCharsJudgePass = passChars.length > 0 ? Number(mean(passChars).toFixed(1)) : null;
  const meanCharsJudgeFail = failChars.length > 0 ? Number(mean(failChars).toFixed(1)) : null;
  const biased = Math.abs(effectiveCorrelation) > maxAbsCorrelation;

  const basis =
    stratumCorrs.length > 0
      ? `within-human-stratum ρ=${effectiveCorrelation.toFixed(3)} (overall ρ=${charSpearmanRho.toFixed(3)})`
      : `overall length-vs-score ρ=${charSpearmanRho.toFixed(3)}`;

  return {
    sampleCount: items.length,
    maxAbsCorrelation,
    charPearsonR,
    charSpearmanRho,
    wordSpearmanRho,
    withinHumanPassRho,
    withinHumanFailRho,
    effectiveCorrelation: Number(effectiveCorrelation.toFixed(4)),
    meanCharsJudgePass,
    meanCharsJudgeFail,
    biased,
    summary: biased
      ? `Verbosity bias detected: ${basis} exceeds ±${maxAbsCorrelation.toFixed(2)}.`
      : `Verbosity check OK: ${basis} is within ±${maxAbsCorrelation.toFixed(2)}.`,
  };
}

export type FormatPerturbationVariant =
  | 'plain_strip_markdown'
  | 'bullet_lines'
  | 'extra_whitespace';

/**
 * Applies a meaning-preserving surface formatting transformation to test
 * whether an LLM judge is sensitive to markdown/bullet/whitespace styling.
 */
export function reformatOutputPreserveMeaning(
  text: string,
  variant: FormatPerturbationVariant,
): string {
  switch (variant) {
    case 'plain_strip_markdown':
      return text
        .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/__(.*?)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^\s*[-*+]\s+/gm, '')
        .trim();
    case 'bullet_lines': {
      const sentences = text
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.replace(/^\s*[-*+]\s+/, '').trim())
        .filter(Boolean);
      return sentences.map((s) => `- ${s}`).join('\n');
    }
    case 'extra_whitespace':
      return text
        .split('\n')
        .map((line) => `  ${line.replace(/\s+/g, '  ')}  `)
        .join('\n\n');
  }
}

export interface JudgeFormatSensitivityOptions {
  variants?: FormatPerturbationVariant[];
  /** Maximum fraction of format-perturbed evaluations allowed to flip pass/fail (default 0.10). */
  maxFlipRate?: number;
  /** Maximum mean |score_variant - score_baseline| allowed (default 0.15). */
  maxMeanAbsScoreDrift?: number;
}

export interface JudgeFormatFlipDetail {
  rubricId: string;
  variant: FormatPerturbationVariant;
  baselinePassed: boolean;
  variantPassed: boolean;
  baselineScore: number;
  variantScore: number;
}

export interface JudgeFormatSensitivityReport {
  exampleCount: number;
  totalPerturbedEvaluations: number;
  flipCount: number;
  flipRate: number;
  meanAbsScoreDrift: number;
  maxFlipRate: number;
  maxMeanAbsScoreDrift: number;
  biased: boolean;
  flips: JudgeFormatFlipDetail[];
}

export type SimpleRubricEvaluator =
  | CachedRubricJudge
  | ((
      input: RubricInput,
    ) => Promise<{ passed: boolean; score: number }> | { passed: boolean; score: number });

/**
 * Evaluates identical answers across surface formatting variants (markdown stripped,
 * bulleted sentences, padded whitespace) to detect format bias in a rubric judge.
 */
export async function checkJudgeFormatSensitivity(
  examples: ReadonlyArray<RubricInput>,
  judge: SimpleRubricEvaluator,
  opts: JudgeFormatSensitivityOptions = {},
): Promise<JudgeFormatSensitivityReport> {
  if (examples.length === 0) {
    throw new RangeError('checkJudgeFormatSensitivity requires at least 1 RubricInput example.');
  }
  const variants: FormatPerturbationVariant[] = opts.variants ?? [
    'plain_strip_markdown',
    'bullet_lines',
    'extra_whitespace',
  ];
  if (variants.length === 0) {
    throw new RangeError('checkJudgeFormatSensitivity requires at least 1 format variant.');
  }
  const maxFlipRate = opts.maxFlipRate ?? 0.1;
  const maxMeanAbsScoreDrift = opts.maxMeanAbsScoreDrift ?? 0.15;

  const evalOne = async (inp: RubricInput) =>
    judge instanceof CachedRubricJudge ? judge.evaluate(inp) : judge(inp);

  let totalPerturbed = 0;
  let flipCount = 0;
  let absDriftSum = 0;
  const flips: JudgeFormatFlipDetail[] = [];

  for (const ex of examples) {
    const base = await evalOne(ex);
    for (const variant of variants) {
      const reformatted = reformatOutputPreserveMeaning(ex.outputText, variant);
      const pert = await evalOne({ ...ex, outputText: reformatted });
      totalPerturbed += 1;
      absDriftSum += Math.abs(pert.score - base.score);
      if (pert.passed !== base.passed) {
        flipCount += 1;
        flips.push({
          rubricId: ex.rubricId,
          variant,
          baselinePassed: base.passed,
          variantPassed: pert.passed,
          baselineScore: base.score,
          variantScore: pert.score,
        });
      }
    }
  }

  const flipRate = Number((flipCount / totalPerturbed).toFixed(4));
  const meanAbsScoreDrift = Number((absDriftSum / totalPerturbed).toFixed(4));
  const biased = flipRate > maxFlipRate || meanAbsScoreDrift > maxMeanAbsScoreDrift;

  return {
    exampleCount: examples.length,
    totalPerturbedEvaluations: totalPerturbed,
    flipCount,
    flipRate,
    meanAbsScoreDrift,
    maxFlipRate,
    maxMeanAbsScoreDrift,
    biased,
    flips,
  };
}

export interface PairwiseComparisonExample {
  id: string;
  criteria: string;
  inputContext?: string;
  candidateA: string;
  candidateB: string;
}

export type PairwiseWinner = 'first' | 'second' | 'tie';

export type PairwiseJudgeEvaluator = (args: {
  criteria: string;
  inputContext?: string;
  first: string;
  second: string;
}) => Promise<PairwiseWinner> | PairwiseWinner;

export interface PairwisePositionBiasOptions {
  /** Maximum fraction of pairs whose winner changes when (A, B) is swapped to (B, A). Default 0.15. */
  maxFlipRate?: number;
}

export interface PairwisePositionFlip {
  id: string;
  abVerdict: PairwiseWinner;
  baVerdict: PairwiseWinner;
}

export interface PairwisePositionBiasReport {
  pairCount: number;
  consistentCount: number;
  flipCount: number;
  flipRate: number;
  /** Fraction of non-tie verdicts across both orderings that favored the `first` slot (0.50 = unbiased). */
  firstPositionPreferenceRate: number;
  maxFlipRate: number;
  biased: boolean;
  flips: PairwisePositionFlip[];
}

/**
 * Runs a pairwise A/B judge in both `(A, B)` and `(B, A)` positions to quantify
 * position-swap inconsistency and first-slot / recency preference.
 */
export async function checkPairwisePositionBias(
  pairs: ReadonlyArray<PairwiseComparisonExample>,
  evaluator: PairwiseJudgeEvaluator,
  opts: PairwisePositionBiasOptions = {},
): Promise<PairwisePositionBiasReport> {
  if (pairs.length === 0) {
    throw new RangeError('checkPairwisePositionBias requires at least 1 pair.');
  }
  const maxFlipRate = opts.maxFlipRate ?? 0.15;

  let consistentCount = 0;
  let flipCount = 0;
  let firstPicked = 0;
  let nonTieTotal = 0;
  const flips: PairwisePositionFlip[] = [];

  for (const p of pairs) {
    const ab = await evaluator({
      criteria: p.criteria,
      inputContext: p.inputContext,
      first: p.candidateA,
      second: p.candidateB,
    });
    const ba = await evaluator({
      criteria: p.criteria,
      inputContext: p.inputContext,
      first: p.candidateB,
      second: p.candidateA,
    });

    for (const v of [ab, ba]) {
      if (v !== 'tie') {
        nonTieTotal += 1;
        if (v === 'first') firstPicked += 1;
      }
    }

    const isConsistent =
      (ab === 'first' && ba === 'second') ||
      (ab === 'second' && ba === 'first') ||
      (ab === 'tie' && ba === 'tie');

    if (isConsistent) {
      consistentCount += 1;
    } else {
      flipCount += 1;
      flips.push({ id: p.id, abVerdict: ab, baVerdict: ba });
    }
  }

  const flipRate = Number((flipCount / pairs.length).toFixed(4));
  const firstPositionPreferenceRate =
    nonTieTotal > 0 ? Number((firstPicked / nonTieTotal).toFixed(4)) : 0.5;

  return {
    pairCount: pairs.length,
    consistentCount,
    flipCount,
    flipRate,
    firstPositionPreferenceRate,
    maxFlipRate,
    biased: flipRate > maxFlipRate,
    flips,
  };
}
