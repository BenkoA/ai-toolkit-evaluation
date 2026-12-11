import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrubSecrets } from './cassette.js';
import { DEFAULT_RULES, redactValue, type RedactionRule } from './pipeline.js';
import type { AgentTrace, RegressionTestCase } from './types.js';

export interface CaptureFailureOptions {
  /** Scrub secrets and PII before persisting to disk. Default: true. */
  redact?: boolean;
  /** Optional custom redaction ruleset (defaults to DEFAULT_RULES from pipeline.ts). */
  rules?: RedactionRule[];
}

function redactAgentTrace(
  trace: AgentTrace,
  reason: string,
  rules: RedactionRule[]
): { safeTrace: AgentTrace; safeReason: string } {
  const scrubbedCalls = trace.toolCalls.map((tc) => ({
    ...tc,
    args: scrubSecrets(tc.args),
    ...(tc.result !== undefined ? { result: scrubSecrets(tc.result) } : {}),
  }));
  const scrubbedMetadata =
    trace.metadata !== undefined ? scrubSecrets(trace.metadata) : undefined;

  // Redact all content-bearing fields in one pass so repeated PII values get consistent pseudonyms.
  const bundle = redactValue(
    {
      reason,
      input: trace.input,
      finalReply: trace.finalReply,
      toolCalls: scrubbedCalls.map((tc) => ({
        args: tc.args,
        result: tc.result,
        error: tc.error,
      })),
      modelOutputs: trace.modelTurns.map((mt) => mt.outputText),
      metadata: scrubbedMetadata,
    },
    rules
  );

  const safeTrace: AgentTrace = {
    ...trace,
    input: bundle.input,
    finalReply: bundle.finalReply,
    toolCalls: scrubbedCalls.map((tc, idx) => ({
      ...tc,
      args: bundle.toolCalls[idx].args,
      ...(tc.result !== undefined ? { result: bundle.toolCalls[idx].result } : {}),
      ...(tc.error !== undefined ? { error: bundle.toolCalls[idx].error } : {}),
    })),
    modelTurns: trace.modelTurns.map((mt, idx) => ({
      ...mt,
      outputText: bundle.modelOutputs[idx],
    })),
    ...(trace.metadata !== undefined ? { metadata: bundle.metadata } : {}),
  };

  return { safeTrace, safeReason: bundle.reason };
}

/**
 * 1-Click "Failure-to-Test" Middleware:
 * Serializes a broken production agent trace into a deterministic JSON test case
 * ready to be committed into your CI regression suite. Scrubs secrets and PII by default.
 */
export function captureAgentFailure(
  trace: AgentTrace,
  reason: string,
  outputDir = 'test_cases',
  options: CaptureFailureOptions = {}
): { filePath: string; testCase: RegressionTestCase } {
  mkdirSync(outputDir, { recursive: true });

  const shouldRedact = options.redact ?? true;
  const { safeTrace, safeReason } = shouldRedact
    ? redactAgentTrace(trace, reason, options.rules ?? DEFAULT_RULES)
    : { safeTrace: structuredClone(trace), safeReason: reason };

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeId = safeTrace.traceId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const id = `regression_${timestamp}_${safeId}`;

  const testCase: RegressionTestCase = {
    id,
    capturedAt: new Date().toISOString(),
    reason: safeReason,
    input: safeTrace.input,
    expectedTrajectory: safeTrace.toolCalls.map((tc) => tc.name),
    trace: safeTrace,
  };

  const filePath = join(outputDir, `${id}.json`);
  writeFileSync(filePath, JSON.stringify(testCase, null, 2), 'utf-8');

  return { filePath, testCase };
}
