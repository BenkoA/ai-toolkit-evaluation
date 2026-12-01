import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTrace, RegressionTestCase } from './types.js';

/**
 * 1-Click "Failure-to-Test" Middleware:
 * Serializes a broken production agent trace into a deterministic JSON test case
 * ready to be committed into your CI regression suite.
 */
export function captureAgentFailure(
  trace: AgentTrace,
  reason: string,
  outputDir = 'test_cases'
): { filePath: string; testCase: RegressionTestCase } {
  mkdirSync(outputDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeId = trace.traceId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const id = `regression_${timestamp}_${safeId}`;

  const testCase: RegressionTestCase = {
    id,
    capturedAt: new Date().toISOString(),
    reason,
    input: trace.input,
    expectedTrajectory: trace.toolCalls.map((tc) => tc.name),
    trace,
  };

  const filePath = join(outputDir, `${id}.json`);
  writeFileSync(filePath, JSON.stringify(testCase, null, 2), 'utf-8');

  return { filePath, testCase };
}
