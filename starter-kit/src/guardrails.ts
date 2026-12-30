// guardrails.ts: runtime limits for agent runs. No dependencies.
// Written as erasable TypeScript (no enums, no parameter properties) so it runs
// under Node 22.18+ type stripping as well as under tsc, vitest and tsx.

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type RequiredLimitKey =
  | "maxCostUsd"
  | "maxSteps"
  | "maxMs"
  | "maxRetriesPerTool"
  | "maxIdenticalCalls";

export interface Limits {
  /** Hard dollar cap for one run, checked BEFORE each model call (worst case). */
  maxCostUsd: number;
  /** Cap on model turns + tool-call attempts combined. */
  maxSteps: number;
  /** Wall-clock cap for the whole run, enforced by a real timer. */
  maxMs: number;
  /** Retries allowed per tool, counted apart from maxSteps. */
  maxRetriesPerTool: number;
  /** Max calls to one tool with the same (canonicalised) arguments. */
  maxIdenticalCalls: number;
  /** Optional stall breaker: max consecutive observations without progress-metric improvement. */
  maxStepsWithoutProgress?: number;
}

export type LimitName =
  | keyof Limits
  | "maxWindowCostUsd" // shared ledger: spend per window and key
  | "maxRunsPerWindow"; // shared ledger: run starts per window and key

export type SideEffect = "read" | "write" | "destructive";

export class BudgetExceeded extends Error {
  readonly limit: LimitName;
  constructor(limit: LimitName) {
    super(`run budget exceeded: ${limit}`);
    this.name = "BudgetExceeded";
    this.limit = limit;
  }
}

export interface BudgetReport {
  status: "ok" | "stopped";
  stoppedBy?: LimitName;
  usage: {
    costUsd: number;
    steps: number;
    modelTurns: number;
    toolCalls: number;
    elapsedMs: number;
    retries: Record<string, number>;
    maxIdenticalCalls: number;
    stepsWithoutProgress?: number;
    maxStepsWithoutProgressSeen?: number;
  };
  /** Fraction of each limit used (1.0 = at the limit). */
  utilisation: Record<RequiredLimitKey, number> & { maxStepsWithoutProgress?: number };
  /** Limits at or above the near-miss threshold, worth alerting on. */
  nearMisses: Array<keyof Limits>;
}

export interface BudgetOptions {
  /** Shared spend ledger (account / agent / day). Optional but recommended. */
  ledger?: SpendLedger;
  /** Ledger key, for example `acct:42` or `agent:refunds`. */
  ledgerKey?: string;
  /** Injected clock for tests. */
  now?: () => number;
  /** Injected sleep for tests. Must resolve after `ms`. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected RNG in [0, 1) for backoff jitter. */
  random?: () => number;
  /** Backoff settings for retries. */
  backoff?: { baseMs: number; capMs: number };
  /** Called on every trip, so it can be logged or turned into a regression test. */
  onTrip?: (limit: LimitName, report: BudgetReport) => void;
  /** Utilisation at or above this counts as a near-miss. Default 0.8. */
  nearMissThreshold?: number;
  /** Direction of improvement for progress-delta stall detection. Default `"increase"`. */
  progressDirection?: "increase" | "decrease";
  /** Minimum delta required to count as real progress. Default `0`. */
  progressMinDelta?: number;
  /** Optional callback sampled after each completed `modelCall` / `toolCall`. */
  progressMetric?: () => number;
}

/* ------------------------------------------------------------------ */
/* Canonical argument keys                                             */
/* ------------------------------------------------------------------ */

/**
 * JSON with object keys sorted recursively, so {a:1,b:2} and {b:2,a:1} give the
 * same string. `undefined` object members are dropped, as JSON.stringify does;
 * top-level `undefined` (or unserialisable top-level values) returns `"undefined"`.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortKeys(value, new WeakSet())) ?? "undefined";
}

function sortKeys(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return `${value}n`;
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => sortKeys(v, seen));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key], seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/* ------------------------------------------------------------------ */
/* Worst-case cost                                                     */
/* ------------------------------------------------------------------ */

export interface ModelPrice {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

/**
 * Upper bound on one model call: every input token plus the full output
 * allowance. Hidden reasoning tokens bill as output and are bounded by the
 * output cap, so this covers them too, as long as you pass the real cap.
 */
export function worstCaseCostUsd(
  inputTokens: number,
  maxOutputTokens: number,
  price: ModelPrice,
): number {
  return (
    (inputTokens * price.inputUsdPerMTok + maxOutputTokens * price.outputUsdPerMTok) /
    1_000_000
  );
}

/* ------------------------------------------------------------------ */
/* Shared spend ledger (cross-run caps)                                */
/* ------------------------------------------------------------------ */

/**
 * A per-run cap does not stop an orchestrator that keeps re-invoking the
 * agent. The ledger caps spend and run starts across runs. Implement this
 * interface on Redis or a database for multi-process use; also set a hard
 * spend limit at the model provider as the last line of defence.
 */
export interface SpendLedger {
  /** Throws BudgetExceeded("maxRunsPerWindow") when the window is full. */
  admitRun(key: string): Promise<void>;
  /** Reserve spend before a call. Throws BudgetExceeded("maxWindowCostUsd"). */
  reserve(key: string, usd: number): Promise<void>;
  /** Replace a reservation with the actual cost (may be higher or lower). */
  settle(key: string, reservedUsd: number, actualUsd: number): Promise<void>;
}

export interface LedgerLimits {
  windowMs: number;
  maxCostUsd: number;
  maxRuns: number;
}

/** Single-process, fixed-window ledger. Fine for tests and one worker. */
export class InMemorySpendLedger implements SpendLedger {
  private readonly windows = new Map<
    string,
    { start: number; spent: number; runs: number }
  >();
  private readonly limits: LedgerLimits;
  private readonly now: () => number;

  constructor(limits: LedgerLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  private window(key: string) {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= this.limits.windowMs) {
      w = { start: t, spent: 0, runs: 0 };
      this.windows.set(key, w);
    }
    return w;
  }

  async admitRun(key: string): Promise<void> {
    const w = this.window(key);
    if (w.runs + 1 > this.limits.maxRuns) throw new BudgetExceeded("maxRunsPerWindow");
    w.runs += 1;
  }

  async reserve(key: string, usd: number): Promise<void> {
    const w = this.window(key);
    if (w.spent + usd > this.limits.maxCostUsd) throw new BudgetExceeded("maxWindowCostUsd");
    w.spent += usd;
  }

  async settle(key: string, reservedUsd: number, actualUsd: number): Promise<void> {
    const w = this.window(key);
    w.spent = Math.max(0, w.spent - reservedUsd + actualUsd);
  }

  spent(key: string): number {
    return this.window(key).spent;
  }
}

/* ------------------------------------------------------------------ */
/* RunBudget                                                           */
/* ------------------------------------------------------------------ */

export interface ToolCallOptions {
  /** "read" calls may be retried here. "write" and "destructive" never are. */
  sideEffect: SideEffect;
  /** Which errors are worth retrying (reads only). Default: all. */
  isRetryable?: (err: unknown) => boolean;
}

export interface ModelCallResult<T> {
  result: T;
  actualCostUsd: number;
}

const DEFAULT_BACKOFF = { baseMs: 200, capMs: 10_000 };

export class RunBudget {
  private readonly limits: Limits;
  private readonly opts: BudgetOptions;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly startedAt: number;
  private readonly controller = new AbortController();
  private readonly deadline: Promise<never>;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private costUsd = 0;
  private modelTurns = 0;
  private toolCalls = 0;
  private readonly retries = new Map<string, number>();
  private readonly identical = new Map<string, number>();
  private bestProgress: number | undefined;
  private stepsWithoutProgress = 0;
  private maxStepsWithoutProgressSeen = 0;
  private stopped: BudgetExceeded | undefined;

  private constructor(limits: Limits, opts: BudgetOptions) {
    validateLimits(limits);
    this.limits = limits;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.startedAt = this.now();

    // A real timer, so a hung tool or model call cannot outlive the deadline.
    this.deadline = new Promise<never>((_, reject) => {
      this.timer = setTimeout(() => {
        reject(this.latch("maxMs"));
      }, limits.maxMs);
      // Deliberately NOT unref'd: if the only pending work is a hung call, this
      // timer is what ends the run. dispose() clears it when the run is over.
    });
    this.deadline.catch(() => {}); // avoid an unhandled rejection if nobody awaits it
  }

  /** Create a budget and register the run with the ledger, if there is one. */
  static async start(limits: Limits, opts: BudgetOptions = {}): Promise<RunBudget> {
    const budget = new RunBudget(limits, opts);
    try {
      if (opts.ledger) await opts.ledger.admitRun(budget.ledgerKey());
    } catch (err) {
      budget.dispose();
      throw err;
    }
    return budget;
  }

  /** Pass this to tools and model clients so they can cancel in-flight work. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** The limit that stopped the run, if any. Once set, it never clears. */
  get stoppedBy(): LimitName | undefined {
    return this.stopped?.limit;
  }

  /** Clear the timer. Call in a finally block when the run ends. */
  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /* ---------------- model calls ---------------- */

  /**
   * Run one model call under the budget.
   * 1. Counts a step and checks every limit.
   * 2. Checks the WORST-CASE cost against the run cap and reserves it on the
   *    ledger, so the call cannot overshoot the cap.
   * 3. Races the call against the deadline.
   * 4. Replaces the reservation with the actual cost, then re-checks the cap
   *    on actual spend. If the call fails or times out, the reservation is kept
   *    at worst case, because the provider may still bill an abandoned call.
   */
  async modelCall<T>(
    worstCaseUsd: number,
    fn: (signal: AbortSignal) => Promise<ModelCallResult<T>>,
  ): Promise<T> {
    this.assertOpen();
    this.modelTurns += 1;
    this.checkSteps();
    this.checkTime();
    if (this.costUsd + worstCaseUsd > this.limits.maxCostUsd) throw this.latch("maxCostUsd");

    const key = this.ledgerKey();
    if (this.opts.ledger) {
      try {
        await this.opts.ledger.reserve(key, worstCaseUsd);
      } catch (err) {
        if (err instanceof BudgetExceeded) throw this.latch(err.limit);
        throw err;
      }
    }

    let actual = worstCaseUsd; // pessimistic until the call reports back
    let out: ModelCallResult<T>;
    try {
      out = await this.guard(fn(this.controller.signal));
      actual = out.actualCostUsd;
    } finally {
      this.costUsd += actual;
      if (this.opts.ledger) await this.opts.ledger.settle(key, worstCaseUsd, actual);
    }
    // Catches a bad estimate: the projection passed but the real cost did not.
    if (this.costUsd > this.limits.maxCostUsd) throw this.latch("maxCostUsd");
    if (this.opts.progressMetric) this.recordProgress(this.opts.progressMetric());
    return out.result;
  }

  /**
   * Record an external goal-progress metric to detect "activity without progress"
   * loops where tool arguments drift slightly each turn.
   */
  recordProgress(metric: number): void {
    if (!Number.isFinite(metric)) return;
    if (this.bestProgress === undefined) {
      this.bestProgress = metric;
      this.stepsWithoutProgress = 0;
      return;
    }
    const direction = this.opts.progressDirection ?? "increase";
    const minDelta = this.opts.progressMinDelta ?? 0;
    const improved =
      direction === "increase"
        ? metric > this.bestProgress + minDelta
        : metric < this.bestProgress - minDelta;
    if (improved) {
      this.bestProgress = metric;
      this.stepsWithoutProgress = 0;
    } else {
      this.stepsWithoutProgress += 1;
      if (this.stepsWithoutProgress > this.maxStepsWithoutProgressSeen) {
        this.maxStepsWithoutProgressSeen = this.stepsWithoutProgress;
      }
      if (
        this.limits.maxStepsWithoutProgress !== undefined &&
        this.stepsWithoutProgress >= this.limits.maxStepsWithoutProgress
      ) {
        throw this.latch("maxStepsWithoutProgress");
      }
    }
  }

  /* ---------------- tool calls ---------------- */

  /**
   * Run one tool call under the budget. Reads are retried with backoff and
   * jitter inside the retry budget. Writes and destructive calls are never
   * retried here: after a failure or timeout their outcome is unknown, so the
   * caller must read state back first and then call retryBackoff(). If the
   * wall-clock deadline fires during a write, treat that write as "unknown"
   * too: the abandoned call may still have committed.
   */
  async toolCall<T>(
    tool: string,
    args: unknown,
    fn: (signal: AbortSignal) => Promise<T>,
    options: ToolCallOptions,
  ): Promise<T> {
    const isRetryable = options.isRetryable ?? (() => true);
    for (;;) {
      this.beforeToolAttempt(tool, args);
      try {
        const result = await this.guard(fn(this.controller.signal));
        if (this.opts.progressMetric) this.recordProgress(this.opts.progressMetric());
        return result;
      } catch (err) {
        if (err instanceof BudgetExceeded) throw err;
        if (options.sideEffect !== "read" || !isRetryable(err)) throw err;
        await this.retryBackoff(tool); // throws when the retry budget is spent
      }
    }
  }

  /**
   * Count one retry for `tool` and wait before the next attempt. Use directly
   * when you retry a write after reading state back.
   */
  async retryBackoff(tool: string): Promise<void> {
    this.assertOpen();
    const n = (this.retries.get(tool) ?? 0) + 1;
    this.retries.set(tool, n);
    if (n > this.limits.maxRetriesPerTool) throw this.latch("maxRetriesPerTool");
    const cfg = this.opts.backoff ?? DEFAULT_BACKOFF;
    const ceiling = Math.min(cfg.capMs, cfg.baseMs * 2 ** (n - 1));
    await this.guard(this.sleepFn(Math.floor(this.random() * ceiling))); // full jitter
  }

  /* ---------------- reporting ---------------- */

  report(): BudgetReport {
    const retries = Object.fromEntries(this.retries);
    const maxIdentical = Math.max(0, ...this.identical.values());
    const steps = this.modelTurns + this.toolCalls;
    const elapsedMs = this.now() - this.startedAt;
    const worstRetries = Math.max(0, ...this.retries.values());
    const utilisation: Record<RequiredLimitKey, number> & { maxStepsWithoutProgress?: number } = {
      maxCostUsd: this.costUsd / this.limits.maxCostUsd,
      maxSteps: steps / this.limits.maxSteps,
      maxMs: elapsedMs / this.limits.maxMs,
      maxRetriesPerTool: this.limits.maxRetriesPerTool
        ? worstRetries / this.limits.maxRetriesPerTool
        : worstRetries > 0 ? 1 : 0,
      maxIdenticalCalls: maxIdentical / this.limits.maxIdenticalCalls,
      ...(this.limits.maxStepsWithoutProgress !== undefined
        ? { maxStepsWithoutProgress: this.maxStepsWithoutProgressSeen / this.limits.maxStepsWithoutProgress }
        : {}),
    };
    const threshold = this.opts.nearMissThreshold ?? 0.8;
    const nearMisses = (Object.keys(utilisation) as Array<keyof Limits>).filter(
      (k) => (utilisation[k] ?? 0) >= threshold,
    );
    return {
      status: this.stopped ? "stopped" : "ok",
      stoppedBy: this.stopped?.limit,
      usage: {
        costUsd: this.costUsd,
        steps,
        modelTurns: this.modelTurns,
        toolCalls: this.toolCalls,
        elapsedMs,
        retries,
        maxIdenticalCalls: maxIdentical,
        ...(this.bestProgress !== undefined || this.limits.maxStepsWithoutProgress !== undefined
          ? {
              stepsWithoutProgress: this.stepsWithoutProgress,
              maxStepsWithoutProgressSeen: this.maxStepsWithoutProgressSeen,
            }
          : {}),
      },
      utilisation,
      nearMisses,
    };
  }

  /* ---------------- internals ---------------- */

  private ledgerKey(): string {
    return this.opts.ledgerKey ?? "default";
  }

  private beforeToolAttempt(tool: string, args: unknown): void {
    this.assertOpen();
    this.toolCalls += 1;
    this.checkSteps();
    this.checkTime();
    const key = `${tool}:${canonicalize(args)}`;
    const n = (this.identical.get(key) ?? 0) + 1;
    this.identical.set(key, n);
    if (n > this.limits.maxIdenticalCalls) throw this.latch("maxIdenticalCalls");
  }

  private checkSteps(): void {
    if (this.modelTurns + this.toolCalls > this.limits.maxSteps) throw this.latch("maxSteps");
  }

  private checkTime(): void {
    if (this.now() - this.startedAt > this.limits.maxMs) throw this.latch("maxMs");
  }

  /** Throw the stored error if the run has already been stopped. */
  private assertOpen(): void {
    if (this.stopped) throw this.stopped;
  }

  private guard<T>(p: Promise<T>): Promise<T> {
    if (this.stopped) {
      p.catch(() => {}); // the work was started; do not leak its rejection
      return Promise.reject(this.stopped);
    }
    return Promise.race([p, this.deadline]);
  }

  /**
   * Record the first trip and make it permanent. If the agent loop catches
   * the error and carries on, every later budget call throws the same error.
   */
  private latch(limit: LimitName): BudgetExceeded {
    if (!this.stopped) {
      this.stopped = new BudgetExceeded(limit);
      this.controller.abort(this.stopped);
      this.dispose();
      this.opts.onTrip?.(limit, this.report());
    }
    return this.stopped;
  }
}

function validateLimits(l: Limits): void {
  const positive: RequiredLimitKey[] = [
    "maxCostUsd",
    "maxSteps",
    "maxMs",
    "maxIdenticalCalls",
  ];
  for (const k of positive) {
    if (!(l[k] > 0) || !Number.isFinite(l[k])) {
      throw new RangeError(`${k} must be a positive finite number, got ${l[k]}`);
    }
  }
  if (!Number.isInteger(l.maxRetriesPerTool) || l.maxRetriesPerTool < 0) {
    throw new RangeError(`maxRetriesPerTool must be an integer >= 0, got ${l[kOrRetries(l)]}`);
  }
  // A retry repeats the same call, so it also counts toward maxIdenticalCalls.
  if (l.maxIdenticalCalls < l.maxRetriesPerTool + 1) {
    throw new RangeError(
      "maxIdenticalCalls must be at least maxRetriesPerTool + 1, " +
        "or the identical-call limit trips before the retry budget is used",
    );
  }
  if (
    l.maxStepsWithoutProgress !== undefined &&
    (!Number.isInteger(l.maxStepsWithoutProgress) || l.maxStepsWithoutProgress < 1)
  ) {
    throw new RangeError(
      `maxStepsWithoutProgress must be an integer >= 1, got ${l.maxStepsWithoutProgress}`,
    );
  }
}

function kOrRetries(_l: Limits): "maxRetriesPerTool" {
  return "maxRetriesPerTool";
}
