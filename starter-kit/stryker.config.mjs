/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  testRunner: 'vitest',
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.typecheck.json',
  mutate: [
    'src/stats.ts',
    'src/compare.ts',
    'src/harness.ts',
    'src/faults.ts',
    'src/tiered-grader.ts',
  ],
  reporters: ['clear-text', 'progress', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation-report.json',
  },
  thresholds: {
    high: 80,
    low: 65,
    break: 60,
  },
  coverageAnalysis: 'perTest',
};
