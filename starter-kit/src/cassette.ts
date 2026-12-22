import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { z } from 'zod';
import type { ToolCallStatus } from './types.js';

const DEFAULT_SENSITIVE_KEY_PATTERNS = [
  'token',
  'authorization',
  'auth',
  'apikey',
  'api_key',
  'secret',
  'password',
  'cookie',
  'credential',
];

function isSensitiveKey(key: string, patterns: string[]): boolean {
  const lower = key.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern.toLowerCase()));
}

/**
 * Recursively scrubs tokens, auth headers, and secrets on write so
 * recorded cassettes never persist credentials to Git.
 *
 * Note: Matches substring key patterns (e.g. `'token'`) and replaces values with `"[REDACTED]"`.
 * For v2 `Trace` objects where counters like `inputTokens` and fields like `customerEmail`
 * must keep structural semantics or consistent PII pseudonyms, prefer {@link redactTrace} or {@link redactValue}.
 *
 * @deprecated Use v2 `redactTrace` or `redactValue` from `production-agent-testing-kit/pipeline`.
 * @see redactTrace — Recommended v2 trace redactor with consistent PII pseudonyms (`production-agent-testing-kit/pipeline`).
 * @see redactValue — Recommended v2 value redactor using `SENSITIVE_KEYS` + `DEFAULT_RULES`.
 */
export function scrubSecrets<T>(
  value: T,
  sensitiveKeyPatterns: string[] = DEFAULT_SENSITIVE_KEY_PATTERNS
): T {
  if (typeof value === 'string') {
    if (/^bearer\s+\S+/i.test(value)) {
      return 'Bearer [REDACTED]' as T;
    }
    return value;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecrets(item, sensitiveKeyPatterns)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k, sensitiveKeyPatterns)
      ? '[REDACTED]'
      : scrubSecrets(v, sensitiveKeyPatterns);
  }
  return out as T;
}

export interface CassetteEntry {
  toolName: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  result?: unknown;
  error?: string;
  durationMs?: number;
}

export interface ToolCassette {
  id: string;
  recordedAt: string;
  entries: CassetteEntry[];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    '{' +
    keys
      .map((k) => JSON.stringify(k) + ':' + stableStringify((value as Record<string, unknown>)[k]))
      .join(',') +
    '}'
  );
}

export interface RecorderOptions {
  /** Key substrings to redact on write (defaults to common token/auth/secret keys). */
  sensitiveKeyPatterns?: string[];
  /** Disable automatic secret scrubbing if explicitly needed. Default: true. */
  scrubOnWrite?: boolean;
}

/**
 * Records live tool invocations once into a portable JSON cassette so multi-run
 * capability tests (N = 3..20) isolate model sampling variance from staging flakiness.
 * Scrubs tokens and auth headers on write by default.
 *
 * @deprecated Use v2 `TraceRecorder` (`production-agent-testing-kit/harness`) and `LlmCassette` (`production-agent-testing-kit/judge`).
 */
export function createToolRecorder(
  cassetteId: string,
  options: RecorderOptions = {}
) {
  const {
    sensitiveKeyPatterns = DEFAULT_SENSITIVE_KEY_PATTERNS,
    scrubOnWrite = true,
  } = options;
  const entries: CassetteEntry[] = [];
  const maybeScrub = <T>(val: T): T =>
    scrubOnWrite ? scrubSecrets(val, sensitiveKeyPatterns) : val;

  return {
    wrap<TArgs extends Record<string, unknown>, TResult>(
      toolName: string,
      fn: (args: TArgs) => Promise<TResult>,
      classifyStatus?: (result: TResult) => ToolCallStatus
    ): (args: TArgs) => Promise<TResult> {
      return async (args: TArgs) => {
        const start = Date.now();
        try {
          const result = await fn(args);
          const status: ToolCallStatus = classifyStatus
            ? classifyStatus(result)
            : Array.isArray(result) && result.length === 0
              ? 'empty'
              : 'ok';
          entries.push({
            toolName,
            args: maybeScrub(args),
            status,
            result: maybeScrub(result),
            durationMs: Date.now() - start,
          });
          return result;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          entries.push({
            toolName,
            args: maybeScrub(args),
            status: 'error',
            error: message,
            durationMs: Date.now() - start,
          });
          throw err;
        }
      };
    },

    toCassette(): ToolCassette {
      return {
        id: cassetteId,
        recordedAt: new Date().toISOString(),
        entries: [...entries],
      };
    },

    save(filePath: string): ToolCassette {
      const cassette = this.toCassette();
      saveCassette(cassette, filePath);
      return cassette;
    },
  };
}

export interface ReplayOptions {
  /** If true, throws when arguments differ from the recorded entry. Default: false. */
  strictArgs?: boolean;
  /** Optional Zod schemas to validate recorded responses against current contracts (catches stale cassettes). */
  responseSchemas?: Record<string, z.ZodTypeAny>;
}

/**
 * Replays recorded tool responses deterministically without touching live APIs or DBs.
 *
 * @deprecated Use v2 `LlmCassette` (`production-agent-testing-kit/judge`) or `TestCase.environment.toolStubs`.
 */
export function createToolReplayer(
  cassette: ToolCassette,
  options: ReplayOptions = {}
) {
  const { strictArgs = false, responseSchemas } = options;
  const cursors = new Map<string, number>();

  return {
    replay<TArgs extends Record<string, unknown>, TResult = unknown>(
      toolName: string
    ): (args: TArgs) => Promise<TResult> {
      const toolEntries = cassette.entries.filter((e) => e.toolName === toolName);

      return async (args: TArgs) => {
        const idx = cursors.get(toolName) ?? 0;
        if (idx >= toolEntries.length) {
          throw new Error(
            `Cassette "${cassette.id}" exhausted for tool "${toolName}" (call #${idx + 1}, recorded ${toolEntries.length}).`
          );
        }

        const entry = toolEntries[idx];
        cursors.set(toolName, idx + 1);

        if (strictArgs && stableStringify(entry.args) !== stableStringify(args)) {
          throw new Error(
            `Cassette "${cassette.id}" arg mismatch for "${toolName}" at call #${idx + 1}.\nExpected: ${stableStringify(entry.args)}\nActual:   ${stableStringify(args)}`
          );
        }

        if (entry.status === 'error') {
          throw new Error(entry.error ?? `Recorded error in "${toolName}"`);
        }

        const schema = responseSchemas?.[toolName];
        if (schema) {
          const parsed = schema.safeParse(entry.result);
          if (!parsed.success) {
            const issues = parsed.error.issues
              .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
              .join('; ');
            throw new Error(
              `Stale cassette "${cassette.id}" for "${toolName}" at call #${idx + 1}: recorded response failed schema validation (${issues}).`
            );
          }
        }

        return entry.result as TResult;
      };
    },

    reset(): void {
      cursors.clear();
    },
  };
}

export function saveCassette(cassette: ToolCassette, filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(cassette, null, 2), 'utf-8');
}

export function loadCassette(filePath: string): ToolCassette {
  return JSON.parse(readFileSync(filePath, 'utf-8')) as ToolCassette;
}
