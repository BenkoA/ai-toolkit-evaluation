// Subpath barrel: "production-agent-testing-kit/stats"
// Wilson intervals, sequential & multi-run evaluation, paired A/B comparison, release gates, and triage.
export * from '../stats.js';
export * from '../compare.js';
export {
  computeConfusionMatrix,
  computePrecisionRecallCurve,
  computeRocAuc,
  computeCalibrationError,
  type ConfusionMatrix,
  type PrPoint,
  type RocPoint,
  type CalibrationBinStat,
} from '../score-configs.js';
