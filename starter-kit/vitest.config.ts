import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'examples/tutorial/**/*.test.ts', 'examples/rag-support-agent/**/*.test.ts'],
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/entries/**', 'src/qa-labelling-html.ts'],
      reporter: ['text-summary', 'json-summary'],
      thresholds: {
        lines: 87,
        functions: 91,
        statements: 86,
        branches: 72,
      },
    },
  },
});
