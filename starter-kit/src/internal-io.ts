// internal-io.ts: Internal atomic file write and resilient fetch helpers.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temp file + `renameSync`
 * so concurrent workers or interrupted processes never leave truncated JSON.
 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

export interface ResilientFetchOptions {
  /** Request timeout in milliseconds. Set `<= 0` to disable timeout. Default: `60_000`. */
  timeoutMs?: number;
  /** Number of retries on transient 429/5xx/network errors. Defaults to `0` when custom fetchImpl is provided, else `2`. */
  maxRetries?: number;
  /** Base exponential backoff delay in milliseconds when no `Retry-After` header is present. Default: `250`. */
  retryBaseDelayMs?: number;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(0, dateMs - Date.now()));
  }
  return undefined;
}

function buildTimeoutSignal(timeoutMs: number, existing?: AbortSignal | null): AbortSignal | undefined {
  if (timeoutMs <= 0 || typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") {
    return existing ?? undefined;
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!existing) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([existing, timeoutSignal]);
  }
  return existing;
}

/**
 * Wraps `fetch` with per-request `AbortSignal.timeout` and exponential backoff retry
 * on transient HTTP statuses (`429`, `500`, `502`, `503`, `504`), honoring `Retry-After`.
 */
export async function fetchWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options: ResilientFetchOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 0));
  const baseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 250);

  let attempt = 0;
  while (true) {
    const signal = buildTimeoutSignal(timeoutMs, init.signal);
    try {
      const response = await fetchImpl(url, signal ? { ...init, signal } : init);
      if (!RETRYABLE_STATUSES.has(response.status) || attempt >= maxRetries) {
        return response;
      }
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
      const delayMs = retryAfterMs ?? baseDelayMs * 2 ** attempt;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      attempt++;
    } catch (err) {
      if (attempt >= maxRetries || (init.signal?.aborted ?? false)) {
        throw err;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      attempt++;
    }
  }
}

/** Reads a truncated snippet of an HTTP error response body for diagnostics. */
export async function readErrorBodySnippet(response: Response, maxChars = 400): Promise<string> {
  try {
    const raw = await response.text();
    const cleaned = raw.trim().replace(/\s+/g, " ");
    if (!cleaned) return "";
    return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
  } catch {
    return "";
  }
}
