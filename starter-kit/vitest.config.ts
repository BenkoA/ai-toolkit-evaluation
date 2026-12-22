import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'examples/tutorial/**/*.test.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/entries/**', 'src/types.ts', 'src/qa-labelling-html.ts'],
      reporter: ['text-summary', 'json-summary'],
      thresholds: {
        lines: 63,
        functions: 72,
        statements: 62,
        branches: 50,
      },
    },
  },
});
