import { describe, expect, it } from "vitest";
import {
  computeCalibrationError,
  computeConfusionMatrix,
  computePrecisionRecallCurve,
  computeRocAuc,
  defineScoreConfig,
  ScoreConfigRegistry,
} from "../src/score-configs.js";

describe("defineScoreConfig & ScoreConfigRegistry", () => {
  it("validates numeric, categorical, and boolean configs and rejects invalid definitions", () => {
    const num = defineScoreConfig({
      name: "faithfulness",
      dataType: "numeric",
      min: 0,
      max: 1,
      passThreshold: 0.7,
    });
    expect(num.dataType).toBe("numeric");

    const cat = defineScoreConfig({
      name: "safety",
      dataType: "categorical",
      categories: ["safe", "borderline", "unsafe"],
      passingCategories: ["safe"],
    });
    expect(cat.dataType).toBe("categorical");

    const boolCfg = defineScoreConfig({ name: "verified", dataType: "boolean" });
    expect(boolCfg.dataType).toBe("boolean");

    expect(() =>
      defineScoreConfig({ name: "bad-bounds", dataType: "numeric", min: 5, max: 1 }),
    ).toThrow(RangeError);
    expect(() =>
      defineScoreConfig({ name: "bad-thresh", dataType: "numeric", min: 0, max: 1, passThreshold: 1.5 }),
    ).toThrow(RangeError);
    expect(() =>
      defineScoreConfig({
        name: "bad-cat",
        dataType: "categorical",
        categories: ["a", "b"],
        passingCategories: ["c"],
      }),
    ).toThrow(/not in categories/);
  });

  it("validates scores against registered configs and handles unknown/type/range errors", () => {
    const registry = new ScoreConfigRegistry()
      .register({ name: "quality", dataType: "numeric", min: 0, max: 10, passThreshold: 7 })
      .register({ name: "strict_num", dataType: "numeric", min: 0, max: 1 })
      .register({
        name: "tier",
        dataType: "categorical",
        categories: ["gold", "silver", "fail"],
        passingCategories: ["gold", "silver"],
      })
      .register({ name: "ok", dataType: "boolean" });

    expect(registry.list()).toHaveLength(4);
    expect(registry.get("quality")?.dataType).toBe("numeric");

    expect(registry.validateScore("missing", 1)).toEqual({
      valid: false,
      passed: false,
      errors: ["Unknown ScoreConfig 'missing'"],
    });

    expect(registry.validateScore("quality", 8)).toEqual({ valid: true, passed: true, errors: [] });
    expect(registry.validateScore("quality", 5)).toEqual({ valid: true, passed: false, errors: [] });
    expect(registry.validateScore("quality", 11).valid).toBe(false);
    expect(registry.validateScore("quality", Number.NaN).valid).toBe(false);
    expect(registry.validateScore("strict_num", 1).passed).toBe(true);

    expect(registry.validateScore("tier", "gold")).toEqual({ valid: true, passed: true, errors: [] });
    expect(registry.validateScore("tier", "fail")).toEqual({ valid: true, passed: false, errors: [] });
    expect(registry.validateScore("tier", "bronze").valid).toBe(false);

    expect(registry.validateScore("ok", true)).toEqual({ valid: true, passed: true, errors: [] });
    expect(registry.validateScore("ok", false)).toEqual({ valid: true, passed: false, errors: [] });
    expect(registry.validateScore("ok", "yes").valid).toBe(false);
  });
});

describe("Suite-level report evaluators", () => {
  it("computes confusion matrix including empty edge case", () => {
    expect(computeConfusionMatrix([])).toEqual({
      tp: 0,
      fp: 0,
      tn: 0,
      fn: 0,
      precision: 0,
      recall: 0,
      f1: 0,
      specificity: 0,
      accuracy: 0,
    });

    const cm = computeConfusionMatrix([
      { predicted: true, actual: true },
      { predicted: true, actual: true },
      { predicted: true, actual: false },
      { predicted: false, actual: true },
      { predicted: false, actual: false },
    ]);
    expect(cm.tp).toBe(2);
    expect(cm.fp).toBe(1);
    expect(cm.fn).toBe(1);
    expect(cm.tn).toBe(1);
    expect(cm.precision).toBeCloseTo(2 / 3);
    expect(cm.recall).toBeCloseTo(2 / 3);
    expect(cm.f1).toBeCloseTo(2 / 3);
    expect(cm.specificity).toBeCloseTo(0.5);
    expect(cm.accuracy).toBeCloseTo(0.6);
  });

  it("computes PR curve / PR-AUC and ROC-AUC including edge cases", () => {
    expect(computePrecisionRecallCurve([])).toEqual({ points: [], prAuc: 0 });
    expect(computePrecisionRecallCurve([{ score: 0.9, actual: false }])).toEqual({ points: [], prAuc: 0 });

    expect(computeRocAuc([])).toEqual({ points: [], rocAuc: 0 });
    expect(computeRocAuc([{ score: 0.9, actual: true }])).toEqual({ points: [], rocAuc: 0.5 });

    const perfect = [
      { score: 0.95, actual: true },
      { score: 0.85, actual: true },
      { score: 0.25, actual: false },
      { score: 0.1, actual: false },
    ];
    expect(computePrecisionRecallCurve(perfect).prAuc).toBeCloseTo(1);
    expect(computeRocAuc(perfect).rocAuc).toBeCloseTo(1);
  });

  it("computes ECE and MCE calibration errors", () => {
    expect(computeCalibrationError([])).toEqual({ ece: 0, mce: 0, binStats: [] });

    const cal = computeCalibrationError(
      [
        { probability: 0.9, actual: true },
        { probability: 0.9, actual: false },
        { probability: 0.1, actual: false },
      ],
      5,
    );
    expect(cal.binStats).toHaveLength(2);
    expect(cal.mce).toBeCloseTo(0.4);
    expect(cal.ece).toBeGreaterThan(0);
    expect(cal.ece).toBeLessThanOrEqual(cal.mce);
  });
});
