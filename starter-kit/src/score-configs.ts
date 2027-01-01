// score-configs.ts: Langfuse-style typed ScoreConfig registry (numeric, categorical, boolean)
// and Pydantic Evals-style suite-level ReportEvaluators (confusion matrix, PR-AUC, ROC-AUC, ECE).
// Zero runtime dependencies beyond `zod`.

import { z } from "zod";

const numericScoreConfigZod = z.object({
  name: z.string().min(1),
  dataType: z.literal("numeric"),
  min: z.number(),
  max: z.number(),
  passThreshold: z.number().optional(),
  description: z.string().optional(),
});

const categoricalScoreConfigZod = z.object({
  name: z.string().min(1),
  dataType: z.literal("categorical"),
  categories: z.array(z.string().min(1)).min(1),
  passingCategories: z.array(z.string().min(1)).min(1),
  description: z.string().optional(),
});

const booleanScoreConfigZod = z.object({
  name: z.string().min(1),
  dataType: z.literal("boolean"),
  description: z.string().optional(),
});

export const scoreConfigZod = z.discriminatedUnion("dataType", [
  numericScoreConfigZod,
  categoricalScoreConfigZod,
  booleanScoreConfigZod,
]);

export type ScoreConfig = z.infer<typeof scoreConfigZod>;

export function defineScoreConfig(config: ScoreConfig): ScoreConfig {
  const parsed = scoreConfigZod.parse(config);
  if (parsed.dataType === "numeric") {
    if (parsed.min > parsed.max) {
      throw new RangeError(`ScoreConfig '${parsed.name}': min (${parsed.min}) > max (${parsed.max})`);
    }
    if (
      parsed.passThreshold !== undefined &&
      (parsed.passThreshold < parsed.min || parsed.passThreshold > parsed.max)
    ) {
      throw new RangeError(
        `ScoreConfig '${parsed.name}': passThreshold (${parsed.passThreshold}) out of [${parsed.min}, ${parsed.max}]`,
      );
    }
  } else if (parsed.dataType === "categorical") {
    const allowed = new Set(parsed.categories);
    for (const c of parsed.passingCategories) {
      if (!allowed.has(c)) {
        throw new Error(
          `ScoreConfig '${parsed.name}': passingCategory '${c}' is not in categories`,
        );
      }
    }
  }
  return parsed;
}

export interface ScoreValidationResult {
  valid: boolean;
  passed: boolean;
  errors: string[];
}

export class ScoreConfigRegistry {
  private readonly configs = new Map<string, ScoreConfig>();

  register(config: ScoreConfig): this {
    const validated = defineScoreConfig(config);
    this.configs.set(validated.name, validated);
    return this;
  }

  get(name: string): ScoreConfig | undefined {
    return this.configs.get(name);
  }

  list(): ScoreConfig[] {
    return [...this.configs.values()];
  }

  validateScore(name: string, value: unknown): ScoreValidationResult {
    const cfg = this.configs.get(name);
    if (!cfg) {
      return { valid: false, passed: false, errors: [`Unknown ScoreConfig '${name}'`] };
    }
    if (cfg.dataType === "numeric") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { valid: false, passed: false, errors: [`'${name}' expects a finite number`] };
      }
      if (value < cfg.min || value > cfg.max) {
        return {
          valid: false,
          passed: false,
          errors: [`'${name}' value ${value} outside [${cfg.min}, ${cfg.max}]`],
        };
      }
      const threshold = cfg.passThreshold ?? cfg.max;
      return { valid: true, passed: value >= threshold, errors: [] };
    }
    if (cfg.dataType === "categorical") {
      if (typeof value !== "string" || !cfg.categories.includes(value)) {
        return {
          valid: false,
          passed: false,
          errors: [`'${name}' value '${String(value)}' not in [${cfg.categories.join(", ")}]`],
        };
      }
      return { valid: true, passed: cfg.passingCategories.includes(value), errors: [] };
    }
    if (typeof value !== "boolean") {
      return { valid: false, passed: false, errors: [`'${name}' expects a boolean`] };
    }
    return { valid: true, passed: value, errors: [] };
  }
}

/* ================================================================== */
/* Suite-Level Report Evaluators                                       */
/* ================================================================== */

export interface ConfusionMatrix {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  specificity: number;
  accuracy: number;
}

export function computeConfusionMatrix(
  samples: ReadonlyArray<{ predicted: boolean; actual: boolean }>,
): ConfusionMatrix {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const s of samples) {
    if (s.predicted && s.actual) tp += 1;
    else if (s.predicted && !s.actual) fp += 1;
    else if (!s.predicted && !s.actual) tn += 1;
    else fn += 1;
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const specificity = tn + fp === 0 ? 0 : tn / (tn + fp);
  const accuracy = samples.length === 0 ? 0 : (tp + tn) / samples.length;
  return { tp, fp, tn, fn, precision, recall, f1, specificity, accuracy };
}

export interface PrPoint {
  threshold: number;
  precision: number;
  recall: number;
}

export function computePrecisionRecallCurve(
  samples: ReadonlyArray<{ score: number; actual: boolean }>,
): { points: PrPoint[]; prAuc: number } {
  if (samples.length === 0) return { points: [], prAuc: 0 };
  const sorted = [...samples].sort((a, b) => b.score - a.score);
  const totalPos = sorted.filter((s) => s.actual).length;
  if (totalPos === 0) return { points: [], prAuc: 0 };

  let tp = 0;
  let fp = 0;
  const points: PrPoint[] = [{ threshold: Infinity, precision: 1, recall: 0 }];
  for (const s of sorted) {
    if (s.actual) tp += 1;
    else fp += 1;
    points.push({
      threshold: s.score,
      precision: tp / (tp + fp),
      recall: tp / totalPos,
    });
  }

  let prAuc = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    prAuc += (cur.recall - prev.recall) * ((cur.precision + prev.precision) / 2);
  }
  return { points, prAuc: Math.min(1, Math.max(0, prAuc)) };
}

export interface RocPoint {
  threshold: number;
  fpr: number;
  tpr: number;
}

export function computeRocAuc(
  samples: ReadonlyArray<{ score: number; actual: boolean }>,
): { points: RocPoint[]; rocAuc: number } {
  if (samples.length === 0) return { points: [], rocAuc: 0 };
  const sorted = [...samples].sort((a, b) => b.score - a.score);
  const totalPos = sorted.filter((s) => s.actual).length;
  const totalNeg = sorted.length - totalPos;
  if (totalPos === 0 || totalNeg === 0) return { points: [], rocAuc: 0.5 };

  let tp = 0;
  let fp = 0;
  const points: RocPoint[] = [{ threshold: Infinity, fpr: 0, tpr: 0 }];
  for (const s of sorted) {
    if (s.actual) tp += 1;
    else fp += 1;
    points.push({
      threshold: s.score,
      fpr: fp / totalNeg,
      tpr: tp / totalPos,
    });
  }

  let rocAuc = 0;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const cur = points[i]!;
    rocAuc += (cur.fpr - prev.fpr) * ((cur.tpr + prev.tpr) / 2);
  }
  return { points, rocAuc: Math.min(1, Math.max(0, rocAuc)) };
}

export interface CalibrationBinStat {
  lower: number;
  upper: number;
  count: number;
  meanConfidence: number;
  accuracy: number;
  gap: number;
}

export function computeCalibrationError(
  samples: ReadonlyArray<{ probability: number; actual: boolean }>,
  bins = 10,
): { ece: number; mce: number; binStats: CalibrationBinStat[] } {
  const nBins = Math.max(1, Math.floor(bins));
  if (samples.length === 0) return { ece: 0, mce: 0, binStats: [] };

  const buckets: Array<Array<{ probability: number; actual: boolean }>> = Array.from(
    { length: nBins },
    () => [],
  );
  for (const s of samples) {
    const p = Math.min(1, Math.max(0, s.probability));
    const idx = Math.min(nBins - 1, Math.floor(p * nBins));
    buckets[idx]!.push(s);
  }

  const binStats: CalibrationBinStat[] = [];
  let ece = 0;
  let mce = 0;
  for (let i = 0; i < nBins; i++) {
    const b = buckets[i]!;
    if (b.length === 0) continue;
    const meanConf = b.reduce((sum, x) => sum + Math.min(1, Math.max(0, x.probability)), 0) / b.length;
    const acc = b.reduce((sum, x) => sum + (x.actual ? 1 : 0), 0) / b.length;
    const gap = Math.abs(acc - meanConf);
    ece += (b.length / samples.length) * gap;
    if (gap > mce) mce = gap;
    binStats.push({
      lower: i / nBins,
      upper: (i + 1) / nBins,
      count: b.length,
      meanConfidence: meanConf,
      accuracy: acc,
      gap,
    });
  }
  return { ece, mce, binStats };
}
