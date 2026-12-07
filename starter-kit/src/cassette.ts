import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ToolCallStatus } from './types.js';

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

/**
 * Records live tool invocations once into a portable JSON cassette so multi-run
 * capability tests (N = 3..20) isolate model sampling variance from staging flakiness.
 */
export function createToolRecorder(cassetteId: string) {
  const entries: CassetteEntry[] = [];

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
            args,
            status,
            result,
            durationMs: Date.now() - start,
          });
          return result;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          entries.push({
            toolName,
            args,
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
}

/**
 * Replays recorded tool responses deterministically without touching live APIs or DBs.
 */
export function createToolReplayer(
  cassette: ToolCassette,
  options: ReplayOptions = {}
) {
  const { strictArgs = false } = options;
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
