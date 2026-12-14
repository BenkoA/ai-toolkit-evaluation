import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { agentTraceToTrace } from './adapters.js';
import { scrubSecrets } from './cassette.js';
import {
  DEFAULT_RULES,
  redactValue,
  scanForPii,
  scanValueForPii,
  type PiiFinding,
  type RedactionRule,
} from './pipeline.js';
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
 *
 * @see redactTrace — Recommended v2 `Trace` redactor (`production-agent-testing-kit/pipeline`).
 * @see draftCaseFromTrace — Recommended v2 flywheel helper that drafts a quarantined `TestCase` from a v2 `Trace`.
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

export interface FilePiiScanResult {
  filePath: string;
  findings: PiiFinding[];
}

export interface DirectoryPiiScanSummary {
  scannedFiles: number;
  cleanFiles: number;
  filesWithFindings: FilePiiScanResult[];
  totalFindings: number;
}

const SCANNABLE_EXTENSIONS = new Set(['.json', '.csv', '.md', '.txt']);

function isAgentTraceLike(v: unknown): v is AgentTrace {
  if (!v || typeof v !== 'object') return false;
  const obj = v as Partial<AgentTrace>;
  return (
    typeof obj.traceId === 'string' &&
    typeof obj.finalReply === 'string' &&
    Array.isArray(obj.toolCalls) &&
    Array.isArray(obj.modelTurns)
  );
}

/**
 * Scans a single JSON, CSV, Markdown, or text fixture/cassette file for unredacted PII or secrets
 * using `scanForPii` / `scanValueForPii` from `pipeline.ts`.
 */
export function scanFixtureFileForPii(
  filePath: string,
  rules: RedactionRule[] = DEFAULT_RULES
): PiiFinding[] {
  const raw = readFileSync(filePath, 'utf-8');
  const ext = extname(filePath).toLowerCase();

  if (ext !== '.json') {
    return scanValueForPii(raw, rules);
  }

  const parsed: unknown = JSON.parse(raw);

  if (isAgentTraceLike(parsed)) {
    const traceFindings = scanForPii(agentTraceToTrace(parsed), rules);
    const metaFindings =
      parsed.metadata !== undefined
        ? scanValueForPii(parsed.metadata, rules).map((f) => ({
            ...f,
            path: f.path.replace(/^\$/, '$.metadata'),
          }))
        : [];
    return [...traceFindings, ...metaFindings];
  }

  if (
    parsed &&
    typeof parsed === 'object' &&
    'trace' in parsed &&
    isAgentTraceLike((parsed as { trace: unknown }).trace)
  ) {
    const reg = parsed as RegressionTestCase;
    const inner = scanForPii(agentTraceToTrace(reg.trace), rules).map((f) => ({
      ...f,
      path: `trace.${f.path}`,
    }));
    const outer = scanValueForPii(
      { reason: reg.reason, input: reg.input, metadata: reg.trace.metadata },
      rules
    );
    return [...outer, ...inner];
  }

  return scanValueForPii(parsed, rules);
}

function collectFixtureFiles(dirPath: string, acc: string[]): void {
  if (!existsSync(dirPath)) return;
  const st = statSync(dirPath);
  if (st.isFile()) {
    if (SCANNABLE_EXTENSIONS.has(extname(dirPath).toLowerCase())) {
      acc.push(dirPath);
    }
    return;
  }
  if (!st.isDirectory()) return;

  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFixtureFiles(full, acc);
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      acc.push(full);
    }
  }
}

/**
 * Recursively scans fixture/cassette directories (`test_cases/`, `cassettes/`, etc.)
 * for unredacted PII and secrets using `scanForPii`.
 */
export function scanFixtureDirectoriesForPii(
  dirs: string[],
  rules: RedactionRule[] = DEFAULT_RULES
): DirectoryPiiScanSummary {
  const files: string[] = [];
  for (const dir of dirs) {
    collectFixtureFiles(dir, files);
  }

  const filesWithFindings: FilePiiScanResult[] = [];
  let totalFindings = 0;

  for (const filePath of files) {
    const findings = scanFixtureFileForPii(filePath, rules);
    if (findings.length > 0) {
      filesWithFindings.push({ filePath, findings });
      totalFindings += findings.length;
    }
  }

  return {
    scannedFiles: files.length,
    cleanFiles: files.length - filesWithFindings.length,
    filesWithFindings,
    totalFindings,
  };
}
