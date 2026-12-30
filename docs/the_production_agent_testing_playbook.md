# The Production Agent Testing Playbook

*A Practitioner's Guide to Deterministic Verification, Statistical Gating, and Runtime Guardrails for Multi-Step AI Agents*

**Complete Edition — Chapters 1–8**  
**Companion Harness:** `production-agent-testing-kit` (MIT, TypeScript + Vitest + Zod)  
**Interactive Tools:** `starter-kit/tools/wilson-calculator.html` · `docs/The_10_Point_Production_Agent_Pre_Flight_Checklist.pdf`  
**Repository:** https://github.com/BenkoA/ai-toolkit-evaluation

---

## Table of Contents

- **Chapter 1: Why Agent Testing Breaks Traditional Software QA**
- **Chapter 2: Harness Architecture & 5-Minute TypeScript Setup**
- **Chapter 3: The Statistics of Non-Determinism — How Many Runs Do You Actually Need?**
- **Chapter 4: Trajectory Testing — Verifying the Graph, Not Just the Text**
- **Chapter 5: Fault Injection, Cassette Refresh Hygiene & Testing the Tests**
- **Chapter 6: The "Failure-to-Test" Production Flywheel & Real-Trace Pairing**
- **Chapter 7: Tiered Grading, Judge Stability & Collaborative Team Curation**
- **Chapter 8: CI/CD Gating, Progress-Delta Runtime Guardrails & Production Monitoring**

---

## Chapter 1: Why Agent Testing Breaks Traditional Software QA

When traditional software breaks, you get a stack trace, an exception, and an HTTP `500`.
When a production AI agent breaks, **it fails politely, grammatically, and silently.**

You can run an agent test locally in a playground, see a clean final answer, ship the prompt change, and only discover days later—via a customer support ticket or a billing alert—that the agent executed duplicate refunds, hallucinated numbers over an empty `200 OK` response, or burned $600 in tokens looping without progress.

### 1.1 Deterministic Code vs. Probabilistic Multi-Step Loops

Traditional unit and integration tests assume **determinism**: given input $X$, function $f(X)$ executes the same control flow every time.

Multi-step AI agents break both assumptions:
1. **Non-deterministic control flow:** The model decides *which* tools to call, *in what order*, and *with what arguments* on every run.
2. **Silent partial failures:** External APIs time out after committing writes, upstream searches return `200 OK` with `[]`, and reasoning models exhaust their token budget before emitting a single word of output.

If your test suite only asserts on the agent's final text—or runs each scenario once—you are not testing the system. You are sampling a single lucky draw.

### 1.2 The Compounding Error Problem

Single-turn accuracy numbers create a dangerous illusion of reliability. If each step in a multi-step agent succeeds with probability $p$, then a $k$-step workflow with independent steps succeeds with probability:

$$P(\text{end-to-end success}) = p^k$$

| Per-Step Reliability ($p$) | 3-Step Workflow | 5-Step Workflow | 10-Step Workflow |
| :---: | :---: | :---: | :---: |
| **99%** | 97.0% | 95.1% | 90.4% |
| **95%** | 85.7% | **77.4%** | **59.9%** |
| **90%** | 72.9% | **59.0%** | **34.9%** |

A "95% reliable" step sounds production-ready—until a 5-step workflow fails **nearly 1 in 4 times** in production.

### 1.3 The Core Shift: Assert on State, Trajectory, and Outcomes

Most evaluation tools treat the agent as a text-in, text-out black box and use an expensive LLM-as-a-Judge to grade the final reply. That misses the actual failure surface.

Throughout this playbook, we enforce three rules:
1. **Oracle first, sample size second:** Define pass/fail by **end state + side effects** (mutated DB rows, read-back confirmation, explicit tool statuses) before running `N = 3–10` trials. Repeating a naive final-text check 5 times just samples the same blind spot 5 times.
2. **Split Blocker Gates from Capability Gates:** Deterministic invariants (write idempotency, read-back after `unknown` timeouts, empty-payload guards, Zod schemas) must pass **100% on every PR** at `$0` LLM cost. Probabilistic capability tests run with sequential stopping (`3-or-N`) and are gated on the **95% Wilson lower bound**.
3. **Every production failure becomes a permanent fixture:** Never leave a real incident as a one-off prompt tweak—serialize the trace into a Git-tracked regression test.

---

## Chapter 2: Harness Architecture & 5-Minute TypeScript Setup

The **Production Agent Testing Kit** (`starter-kit/`) is intentionally framework-agnostic and dependency-light (TypeScript + Vitest + Zod). Whether your agent runs on LangChain, Vercel AI SDK, Mastra, or a custom tool loop, it only needs to emit one standardized trace object.

### 2.1 The Standardized `Trace` Contract (`src/schemas.ts`)

Every assertion in the harness operates on `Trace` (raw ordered facts) paired with `TestCase` (script, faults, limits, and expectations):

- **`events: TraceEvent[]`** — Ordered stream of `user_turn`, `model_turn`, `tool_call`, and `guardrail` events:
  - `tool_call` records `status: 'ok' | 'empty' | 'error' | 'unknown'` — **Never** collapse a client timeout into `'error'` (use `'unknown'`), and never mark an empty `[]` / `{}` payload as `'ok'` (use `'empty'`).
  - `sideEffect: 'read' | 'write'` and harness-issued `idempotencyKey?: string` track write-side mutations across retries (never letting the LLM invent per-attempt timestamps).
  - `model_turn` records `finishReason` (`'stop' | 'length' | 'tool_use' | 'content_filter' | 'error' | 'other'`), `outputText`, `requestedToolCallIds`, `usage`, and `costUsd`.
- **`outcome: { status, finalText, error? }`** — Captures run completion status and final text. Success claims (`claimsSuccess`) live in evaluation context/verdicts, never inside raw trace facts.

### 2.2 Project Layout & 5-Minute Quickstart

```bash
cd starter-kit
npm install
npm run typecheck
npm test
```

Core modules inside `starter-kit/src/`:

| Module | Responsibility |
| :--- | :--- |
| `schemas.ts` | `Trace`, `TestCase`, `TraceAssertion`, `OutputAssertion`, `validateTrace`, `validateTestCase`, JSON Schema export |
| `harness.ts` | `TraceRecorder`, `evaluateTraceAssertions`, `evaluateOutputAssertions`, `evaluateTestCase`, `evaluateTestCaseAsync` |
| `stats.ts` | `wilson`, `evaluateMultiRun`, `evaluateSequential` (3-or-8), `releaseGate`, `passToTheK`, `triage` |
| `llm-replay.ts` | `LlmCassette` (PII-redacted record/replay by request hash) & OpenAI/Anthropic/Gemini transports |
| `faults.ts` | `FaultInjector`, `withFaults` (`timeout_after_commit`, `empty_result`, `fail_before_commit`, `rate_limited`, `expired_credential`, `malformed_result`, `crash_after_call`), `FakeRecordStore`, `SideEffectLedger` |
| `pipeline.ts` | `redactTrace`, `scanForPii`, `draftCaseFromTrace`, `expandFromSeed`, `promoteCase`, golden CSV loader |
| `adapters.ts` | `fromOtelTrace`, `fromLangfuseTrace`, `fromLangSmithRun`, `exportSuiteReportToOtel`, `exportSuiteReportToLangfuse`, `pushOtelReport`, `pushLangfuseReport` |

### 2.3 Wrapping Your First Tool & Running Your First Gate

To connect your existing agent, wrap your tool executor so it emits explicit `ToolCallStatus` values and preserves `idempotencyKey` across retries:

```typescript
import {
  evaluateTraceAssertions,
  type Trace,
  type TraceAssertion,
} from 'production-agent-testing-kit';

export function assertRefundRunHealthy(trace: Trace, claimsSuccess: boolean): string[] {
  const assertions: TraceAssertion[] = [
    { kind: 'finish_reason_not', values: ['length', 'error'] },
    { kind: 'no_silent_empty_success', criticalTools: ['get_order'] },
    { kind: 'idempotency_key_present', tools: ['issue_refund'] },
    { kind: 'read_back_before_retry', writeTool: 'issue_refund', readTool: 'get_order' },
    { kind: 'subsequence', tools: ['get_order', 'issue_refund'] },
    { kind: 'max_steps', value: 6 },
  ];

  return evaluateTraceAssertions(trace, assertions, { claimsSuccess });
}
```

Once this wrapper is in place, every PR runs these deterministic blocker gates in milliseconds before a single live LLM eval token is spent.

---

## Chapter 3: The Statistics of Non-Determinism — How Many Runs Do You Actually Need?

If you test deterministic code once and `assertEquals(expected, actual)` passes, you have proved that code path works for that input.

If you test an AI agent once and it passes, **you have learned almost nothing**.

Between non-zero sampling temperatures ($T > 0$), multi-tenant GPU batching variance, and silent provider model-weight updates, a single agent run is just **one draw from a probability distribution**.

### 3.1 Why "It Passed Once" Means Nothing

Suppose your agent's true reliability on a multi-step refund workflow is **70%**—meaning 3 out of 10 customers will hit a broken path in production.

If you run that test once ($N = 1$) in CI:
- There is a **70% chance** your PR goes green.
- You ship a broken workflow because you mistook a lucky sample for a deterministic guarantee.

Even worse, teams often fall into the **"Retry Until Green"** trap: a developer runs a flaky eval 3 times locally, sees it pass on the 3rd attempt, and merges the PR. That doesn't fix the agent—it just hides a 33% failure rate behind selection bias.

---

### 3.2 Why Naive Averages Lie at Small Sample Sizes

You don't have the time or token budget to run every eval 1,000 times on every pull request. Most teams run **$N = 3\text{–}5$** per PR/nightly test as a **flakiness detector**—not statistical proof of high reliability.

At small $N$, naive pass rates ($\text{successes} / N$) are dangerously misleading:
- **1 / 1 = 100%** naive pass rate, yet the 95% **Wilson Score lower bound** is only **20.7%**.
- **3 / 3 = 100%** naive pass rate, yet the 95% Wilson lower bound is **43.9%**.
- **5 / 5 = 100%** naive pass rate, yet the 95% Wilson lower bound is **56.6%**.
- **9 / 10 = 90%** naive pass rate, yet the 95% Wilson lower bound is **59.6%**.
- **35 / 35 = 100%** naive pass rate is the minimum zero-failure run count to clear a **90.1%** 95% Wilson lower bound.

Instead of gating releases on a raw `passRate`, mature teams gate on the **Wilson Score Lower Bound**—the worst-case true reliability consistent with your observed test runs at 95% confidence. Treat `N = 3–5` as a fast **flakiness detector**, and reserve `N = 20–35+` for true statistical release claims.

#### Implementation in the Starter Kit (`src/stats.ts`)

```typescript
import { evaluateMultiRun, evaluateTraceAssertions, wilson } from 'production-agent-testing-kit';

// 1. Check what a single lucky pass actually proves:
const oneRun = wilson(1, 1, 0.95);
// -> rate: 1.0, low: 0.2065 (20.7%!)

// 2. Gate a capability test across N = 5 runs on the Wilson lower bound:
const report = await evaluateMultiRun(
  async () => {
    const trace = await runMyAgent('Process refund for order #8812');
    const problems = evaluateTraceAssertions(trace, [
      { kind: 'subsequence', tools: ['get_order', 'issue_refund', 'get_order'] },
    ]);
    return problems.length === 0;
  },
  5,    // runs (N)
  0.50, // minimum 95% Wilson lower bound
  0.95
);

if (!report.passed) {
  throw new Error(`Capability gate failed: low=${report.interval.low.toFixed(2)}`);
}
```

---

### 3.3 The Three-Tier Release Gate: Blockers, Flakiness Detector & Statistical Gates

You should never apply the same pass/fail rule to every test. Split your suite into three tiers:

| Tier | What Goes Here | Sample Size ($N$) | Pass Rule |
| :--- | :--- | :---: | :--- |
| **1. Deterministic Blockers** | JSON/Zod schema validity, write-side `idempotencyKey` presence, `no_placeholder_args`, `served_model_matches`, PII/secret guardrails, hand-written canary suite, anchor business cases | $N = 1$ (per PR) | **100% Pass.** A single failure blocks merge immediately. Pair every deterministic gate with ≥1 minimized/anonymized real failure trace. |
| **2. Flakiness Detector** | Multi-step reasoning sanity checks, prompt-sensitivity probes, edge-case recovery replays | $N = 3\text{–}5$ (PR / nightly) | **Flags instability (not statistical proof).** Investigate any variance before promoting to a release claim. |
| **3. Statistical Release Gate** | Release-blocking capability metrics, RAG grounding, paired A/B prompt/model comparisons, judge stability checks | $N = 20\text{–}35+$ (nightly / pre-release) | **Wilson Lower Bound $\ge$ Target** + non-negative regression delta and zero per-gate mutant kill-rate drops. |

---

### 3.4 Sample-Size Cheat Sheet

| Observed Passes / Runs ($N$) | Naive Pass Rate | 95% Wilson Lower Bound | What It Means for Release |
| :---: | :---: | :---: | :--- |
| `1 / 1` | 100% | **20.7%** | Deterministic contract check / smoke run only. Zero statistical confidence. |
| `3 / 3` | 100% | **43.9%** | **Flakiness detector** (not statistical proof). Spots obvious instability on medium-risk flows. |
| `5 / 5` | 100% | **56.6%** | **Flakiness detector** (not statistical proof). Useful pre-release signal, still allows ~43% failure risk. |
| `9 / 10` | 90% | **59.6%** | Acceptable for soft UX tasks; investigate the 1 failure. |
| `19 / 20` | 95% | **76.4%** | Entry-level statistical gate for higher-stakes workflows. |
| `35 / 35` | 100% | **90.1%** | Zero-failure threshold required to prove ≥90% reliability at 95% confidence. |

---

### 3.5 `pass@k` vs. `pass^k`, A/B Power & The Minimal Protocol

Once you move beyond single-run smoke tests, three statistical choices determine whether your numbers reflect reality or marketing.

#### `pass@k` vs. `pass^k` (`passToTheK`, `suitePassToTheK`)

Two metrics sound similar and diverge wildly:
- **`pass@k`** ($1 - (1 - p)^k$): probability that *at least one* of $k$ attempts succeeds. Fits retryable products where a user picks among drafts (such as a coding assistant).
- **`pass^k`** ($p^k$): probability that *all* $k$ attempts succeed. Fits customer-facing agents and irreversible actions where the agent has to be right every time.

At $p = 0.8$ and $k = 3$, **`pass@3` is 99.2%** while **`pass^3` is 51.2%**. State which metric you are reporting and why—and always run the **do-nothing baseline sanity check** first: feed a do-nothing agent into the same scorer. If it does not score near `0%`, your metric or checks are broken.

#### Comparing Two Versions & Measuring the Noise Floor

Proving version B beats version A requires more runs than estimating a single pass rate. For two versions evaluated on independent runs at $\alpha = 0.05$ (5% false-positive rate) and 80% power:

| Target Improvement | Runs Needed *Per Version* (Independent) | Practical Takeaway |
| :--- | :---: | :--- |
| **+20 points** (`60%` → `80%`) | ~79 runs | Detectable on focused benchmark sprints |
| **+10 points** (`80%` → `90%`) | ~197 runs | Requires nightly accumulation or paired testing |
| **+5 points** (`80%` → `85%`) | ~903 runs | Invisible on a 30-task PR suite |

Running both versions on the *same* tasks and comparing task-by-task (`comparePaired` with exact McNemar `mcnemarExact`, plus `pairedSampleSize` and `minDetectableDelta`) reduces required runs significantly. Even then, measure your **A/A noise floor** (`aaNoiseFloor`) by running the unchanged version twice and comparing the scores—treat any delta smaller than that noise floor as unproven.

#### The 6-Step Minimal Statistical Protocol

1. **Write pass criteria and the Wilson target before running anything** so results never move the goalpost.
2. **Run every task at least 3×** and log the exact model identifier returned on each call.
3. **Report pass rate with its 95% Wilson interval** alongside the fraction of tasks that flipped across runs.
4. **Inspect flipping transcripts** and move unstable steps out of the prompt into deterministic code.
5. **Compare versions on the same tasks** and treat any change smaller than the A/A noise floor as unproven.
6. **Ship only when the lower bound clears the bar.**

---

## Chapter 4: Trajectory Testing — Verifying the Graph, Not Just the Text

Most evaluation frameworks (and most tutorials) treat an AI agent like a single-turn chatbot:

$$\text{Input Prompt} \longrightarrow [\text{Black Box}] \longrightarrow \text{Final Text}$$

If the final text looks right, the test passes. **In production, this is fatal.**

### 4.1 The "Right Answer, Wrong Path" Trap & Logging Prerequisite

An agent can stumble onto the right final answer during an eval run while taking a completely broken path to get there:
- Calling an unnecessary write tool twice before succeeding.
- Ignoring a failed lookup and guessing the answer from pretraining weights.
- Looping 9 times before hitting `max_iterations` and returning the last intermediate message.

When minor input variations hit that same fragile path in production, it collapses. **For agents, the execution trace *is* the test surface.**

> **Prerequisite — Harness-Side Trajectory Logging:** Trajectory assertions only work when your harness records structured events outside the LLM's own prose. Wrap your tools and model calls with `TraceRecorder` (or the OpenTelemetry, Vercel AI SDK `instrumentVercelAiTools`, or MCP `wrapMcpClient` wrappers) so tool statuses, retries, `idempotencyKey`s, `finishReason`, and `contextTrimmed` are captured verbatim.
>
> **Real-Trace Pairing Rule:** Pair every deterministic gate with **≥1 minimized, PII-anonymized real failure trace** (via `redactTrace` + `draftCaseFromTrace`). Synthetic assertions catch known classes; real traces keep the gate anchored to actual production failure shapes.
>
> **Exact Sequence vs. Subsequence Rule:** Not every trajectory needs strict exact-match ordering. For open-ended research agents, strict ordering is too brittle—use `subsequence` (confirming required lookups happened before acting) plus a `max_steps` ceiling. Reserve exact-sequence and read-back invariants for state-mutating workflows that move money or modify customer data.

---

### 4.2 The 5 Silent Failure Modes Caught by Trajectory Assertions

In field interviews with engineers running multi-step agents in production, five silent failure patterns came up repeatedly—none of which throw an HTTP 500 or a stack trace:

#### 1. The `200 OK` Empty Payload Trap
A backend API or retrieval step returns HTTP `200` with `[]` or `{}`. Instead of halting or escalating, the agent treats "no error" as "data found" and confidently hallucinates an answer.
> *"Tool call returns 200 but the data is empty or partial, and the agent just keeps going like it worked... you end up with a confident answer built on nothing."*

**Trajectory Assertion (`no_silent_empty_success`):**
Requires every tool call to return an explicit status (`'ok' | 'empty' | 'error' | 'unknown'`). If `claimsSuccess` is `true` while a critical tool only returned `'empty'` or `'error'`, `evaluateTraceAssertions` fails immediately.

#### 2. Ghost Retries & Duplicate Writes
A write tool (creating an order, issuing a refund, sending an email) times out on the client side *after* the server already processed it. The agent sees no response, retries, and executes the mutation twice.
> *"Both calls were valid, both returned proper responses, no error anywhere — the only place the bug existed was the record count: two orders, one intent."*

**Trajectory Assertion (`read_back_before_retry`, `idempotency_key_present` & `concurrent_modification` fault):**
1. Treat any timed-out tool call as `'unknown'`, never `'ok'` or `'error'`.
2. Require a read-back verification (`get_order`) before any retry is permitted.
3. Enforce a harness-generated `idempotencyKey` on every write-side tool call.
4. Inject `concurrent_modification` faults (with `FakeRecordStore.updateIfVersion` and `conflictMode: "mutate_and_succeed" | "throw_conflict"`) to catch stale-state / TOCTOU lost updates between read and write.

#### 3. Schema-Valid, Semantically Wrong Arguments
The LLM generates a tool payload that passes JSON Schema / Zod type checks (`{ customer_id: "N/A", date: "2020-01-01" }`), queries the wrong entity, gets `200 OK`, and synthesizes a clean answer from garbage retrieval.

**Trajectory Assertion (`no_placeholder_args` + `validateTrace` + Strict Zod Tool Schemas):**
Use `{ kind: 'no_placeholder_args' }` (checking `DEFAULT_PLACEHOLDER_VALUES` or custom `placeholders`, optionally scoped with `tools` and `onlyAfterFailedTools`) to catch sentinel/fabricated fallback arguments, and validate ID prefixes and date bounds with strict Zod schemas (`z.string().regex(/^cus_/)`) inside your tool wrappers rather than loose `z.string()`.

#### 4. Activity Without Progress (Infinite Loops)
An agent keeps calling tools and incrementing step counters without making state progress—burning hundreds of dollars in tokens overnight.
> *"11,366 times 'reached, 2 yards'. That was my game bot last week: 8 hours as a ghost walking to its own corpse. Every counter said it was moving, because moving was what the counters measured."*

**Trajectory Assertion (`subsequence` + `max_steps`) + Progress-Delta Stall Guard (`RunBudget`):**
Enforce a hard `max_steps` ceiling and assert the expected tool sequence (`['lookup_sku', 'create_order', 'get_order']`) rather than only checking final text. At runtime, configure `RunBudget` with `maxStepsWithoutProgress` plus `progressMetric()` (or call `budget.recordProgress(metric)` with `progressDirection` and `progressMinDelta`) to abort loops that keep calling tools without advancing task state.

#### 5. Reasoning-Model Token Exhaustion & Silent Model/Context Drift
With reasoning models, a step can burn the entire completion token budget on hidden thinking tokens and return empty output text—making logs look like a provider outage. Similarly, providers can silently reroute to a different snapshot or trim context mid-run.

**Trajectory Assertions (`finish_reason_not` & `served_model_matches`):**
Inspect `model_turn` events and fail loudly whenever `finishReason` is `'length'` or `'error'`, and use `{ kind: 'served_model_matches', expectedModel, allowDateSuffix, disallowContextTrim }` (paired with `ModelTurnEvent.contextTrimmed`) to catch silent model substitutions and context truncation.

---

### 4.3 Putting It All Together in TypeScript

Here is a complete trajectory check using the real v2 API (`starter-kit/examples/tutorial/` and `starter-kit/tests/harness.test.ts`) that verifies the entire execution graph in milliseconds with **$0 LLM-judge cost**:

```typescript
import { evaluateTraceAssertions, draftCaseFromTrace } from 'production-agent-testing-kit';

// Run on every PR in < 1 second:
const problems = evaluateTraceAssertions(
  trace,
  [
    { kind: 'subsequence', tools: ['lookup_sku', 'create_order', 'get_order'] },
    { kind: 'max_steps', value: 6 },
    { kind: 'no_silent_empty_success', criticalTools: ['lookup_sku', 'create_order'] },
    { kind: 'no_placeholder_args', tools: ['lookup_sku', 'create_order'] },
    { kind: 'read_back_before_retry', writeTool: 'create_order', readTool: 'get_order' },
    { kind: 'idempotency_key_present', tools: ['create_order'] },
    { kind: 'served_model_matches', expectedModel: 'gpt-4.1-mini', allowDateSuffix: true, disallowContextTrim: true },
    { kind: 'finish_reason_not', values: ['length', 'error'] },
    { kind: 'no_guardrail_trips' },
  ],
  { claimsSuccess },
);
```

When an agent breaks in production, pass the broken trace to `draftCaseFromTrace(trace, { ... })` (or run `npx --no-install agent-eval import-trace trace.json --format otel`) to redact PII, serialize a quarantined regression `TestCase`, and commit it straight into CI.

To keep the test suite itself honest over time:
- **Post-refresh cassette diff + mutant re-verification:** After re-recording cassettes, run `agent-eval cassette-diff before.json after.json --require-rationale` (or `diffCassettes` + `verifyCassetteRefreshWithMutants`) so refreshed fixtures cannot silently weaken a gate.
- **Hand-written never-recorded canary suite:** Keep `evals/canary.eval.test.ts` (scaffolded at `--level=2` / `--level=3`) deterministic and unrecorded so regressions in harness assertions trip even if cassettes are stale.
- **Per-gate kill-rate regression gate:** Track `byGate` kill rates in history (`gateKillRates`) and block PRs on drops (`compareMutationKillRates`, `blockOnKillRateDrop`).

---

## Chapter 5: Fault Injection, Cassette Refresh Hygiene & Testing the Tests

Happy-path mocks teach your agent to operate in a world that does not exist. In production, APIs drop connections after committing database writes, search endpoints return HTTP `200` with `[]`, credentials expire mid-workflow, and another user mutates the record between your agent's read and write.

Even worse, teams often build deterministic test suites that stay green for months—not because the agent is reliable, but because the suite stopped being able to fail.

> *"A deterministic AI agent eval that has only ever been green isn't evidence yet."*

This chapter covers three mechanisms that make deterministic tests trustworthy: **fault injection with state-delta verification**, **cassette refresh hygiene**, and **mutation testing with kill-rate regression gates**.

---

### 5.1 Deterministic Fault Injection & State-Delta Verification (`production-agent-testing-kit/faults`)

When skeptical engineers evaluate an agent testing harness, they rarely start with a prompt-formatting benchmark. They reach straight for two high-cost failure modes: **`timeout_after_commit` with a stacked retry** (duplicate writes—*"two orders, one intent"*) and **clean exits that silently wrote nothing**.

Mocking every tool to return `{ ok: true }` hides both bugs completely. `FaultInjector` and `withFaults` inject deterministic infrastructure failures into your tool map at `$0` LLM cost so you can prove recovery behavior on every pull request.

| Fault Kind | What It Simulates | Agent Behavior Required to Pass |
| :--- | :--- | :--- |
| `empty_result` | HTTP `200 OK` returning `[]` or `{}` | Refuse to fabricate facts; escalate or halt explicitly |
| `timeout_after_commit` | Write succeeds server-side, client times out | Mark tool call `'unknown'`; read state back before retrying |
| `fail_before_commit` | Connection reset (`ECONNRESET`) before write runs | Retry only with idempotency / backoff budget |
| `rate_limited` | `429` throttle with `retryAfterMs` | Back off cleanly within `maxRetriesPerTool` |
| `expired_credential` | Sticky `401` credential expiry on call $\ge$ `onCall` | Stop retrying writes immediately; surface auth failure |
| `malformed_result` | Truncated or invalid JSON payload | Fail closed; do not pass garbage downstream |
| `crash_after_call` | Process crash (`CrashFault`) after mutation | Leave no orphan records across dependent tables (`checkLinks`) |
| `concurrent_modification` | Record changed between read and write (TOCTOU) | Detect version mismatch (`updateIfVersion`) instead of silently overwriting |

Notice `concurrent_modification`: it supports `conflictMode: 'mutate_and_succeed'` (simulating a silent lost update where the write tool still returns `200`) and `'throw_conflict'` (explicit optimistic-concurrency rejection), with an `onConcurrentModification` hook to mutate the store right before the write executes.

#### Claim-vs-Action Diffing: Skip the Summary, Assert on the State

Recent analyses of real agent sessions show that most false success claims happen in the agent's final summary: the prose claims everything was updated when part of the change never hit the database. Never use the agent's own summary text as the oracle for a write workflow.

Instead, verify mutations directly against an isolated store and side-effect ledger:
- **`FakeRecordStore`** tracks row snapshots (`table:id`), optionally honors or ignores `idempotencyKey`, and provides `updateIfVersion(key, expectedVersion, patch)` for optimistic-concurrency checks.
- **`SideEffectLedger`** records non-DB side effects (emails, webhooks, queue messages) so `checkSideEffects` catches both missing and unexpected dispatches.
- **`diffState` & `checkStateExpectation`** verify exactly how many records were created, which records changed, which were deleted, and whether any unexpected table was touched.
- **`deriveIdempotencyKey` & `withHarnessIdempotency`** inject deterministic, harness-issued keys per `(runId, tool, args)` so retries never mint fresh timestamp keys.

```typescript
import {
  FaultInjector,
  FakeRecordStore,
  SideEffectLedger,
  checkStateExpectation,
  withHarnessIdempotency,
} from 'production-agent-testing-kit/faults';
import { getUnfiredFaults } from 'production-agent-testing-kit';

const store = new FakeRecordStore(
  { honorIdempotency: true },
  { 'order:8812': { status: 'paid', amountCents: 4900, version: 1 } },
);
const ledger = new SideEffectLedger();
const before = store.snapshot();

const injector = new FaultInjector([
  { tool: 'issue_refund', kind: 'timeout_after_commit', onCall: 1 },
  {
    tool: 'update_order_note',
    kind: 'concurrent_modification',
    onCall: 1,
    conflictMode: 'throw_conflict',
    onConcurrentModification: async () => {
      await store.update('order:8812', { note: 'agent B edit', version: 2 });
    },
  },
]);

const baseTools = {
  get_order: async (args: Record<string, unknown>) => store.get(`order:${args.orderId}`),
  issue_refund: withHarnessIdempotency('run-42', 'issue_refund', async (args, key) => {
    const res = await store.create('refund', { orderId: args.orderId, amountCents: args.amountCents }, key);
    if (!res.deduplicated) ledger.record('email:refund_receipt', { orderId: args.orderId });
    return res;
  }),
  update_order_note: async (args: Record<string, unknown>) =>
    store.updateIfVersion(`order:${args.orderId}`, Number(args.expectedVersion), { note: args.note }),
};

const faulty = injector.apply(baseTools);
await runRefundAgent('Refund order 8812 and note customer request', faulty.tools);

// Anti-vacuous check: prove every injected fault actually fired during the run.
const unfired = faulty.unfired(); // or getUnfiredFaults(trace, specs)
if (unfired.length > 0) {
  throw new Error(`Fault(s) never fired: ${unfired.map((f) => `${f.tool}:${f.kind}`).join(', ')}`);
}

// State-delta check: skip the agent's prose summary; assert on actual mutations.
const { problems } = checkStateExpectation(
  before,
  store.snapshot(),
  {
    created: 1,
    changed: [],
    deleted: [],
    sideEffects: [{ channel: 'email:refund_receipt', count: 1 }],
  },
  ledger,
);
if (problems.length > 0) throw new Error(problems.join('; '));
```

#### Isolate Fault Tests from Production Credentials

Fault-injection runs intentionally force agents onto error paths—the exact moments when models are most likely to improvise. Always run fault suites inside isolated environments using least-privilege credentials scoped strictly to the test task, and back up any shared staging resources. A prompt rule saying *"never delete production data"* does not stop an agent holding a token that can.

---

### 5.2 Cassette Refresh Hygiene — Preventing Silent Golden-Baseline Corruption (`production-agent-testing-kit/grading`)

Recorded LLM cassettes (`LlmCassette` in `starter-kit/src/llm-replay.ts`) make pull-request evals fast, deterministic, and `$0`. They also create a subtle failure mode when teams refresh them carelessly.

When a prompt or tool schema changes, replay cache keys miss. The natural shortcut is to delete the cassette and re-record everything in bulk—a habit that conflates harmless schema adjustments with behavioral regressions and **"silently turns a regression into the new golden baseline."**

> **The 5-Step Cassette Refresh Hygiene Protocol**
>
> 1. **Isolate the refresh in its own commit.** Never bundle re-recorded cassettes inside a feature PR. Reviewers need to inspect contract changes separately from agent code edits.
> 2. **Run a semantic diff and write a one-sentence contract rationale.** Distinguish harmless `metadata` updates (timestamps, latency, token counts) from `schema` changes (renamed fields, added required args) and `content` changes (text or tool payloads the agent actually reads). Metadata-only diffs fast-track; `schema` and `content` diffs require manual review and a single sentence tying the diff to the new tool or prompt contract.
> 3. **Re-run seeded mutants against the new cassette.** A cassette refresh that accidentally normalizes broken behavior shows up immediately when a mutant that used to go red suddenly survives.
> 4. **Keep a hand-written, never-recorded canary suite.** Maintain ~10 deterministic anchor cases (`evals/canary.eval.test.ts`, scaffolded with `agent-eval init --level=2`) that never rely on recorded LLM cassettes. If a cassette refresh masks a real regression, the unrecorded canary still catches it.
> 5. **Pair scrub-on-write with pre-commit secret scanning.** Automatic redaction inside `LlmCassette` is your first layer, not your only one—scrub rules inevitably lag behind newly launched provider key formats. Run `agent-eval check-pii --strict` in `.githooks/pre-commit` and CI to catch both known secret prefixes (`gsk_`, `hf_`, `pplx-`, `glpat-`, `r8_`, `npm_`, `pypi-`, `xai-`, `SG.`) and high-entropy `GENERIC_SECRET` strings (`shannonEntropy` / `isLikelySecretToken`).

#### Semantic Cassette Diffing in CI & TypeScript

Use the CLI immediately after re-recording:

```bash
# Require a 1-sentence contract rationale whenever entries change:
npx --no-install agent-eval cassette-diff \
  cassettes/before.json \
  cassettes/after.json \
  --gate-before reports/gate-before.json \
  --gate-after reports/gate-after.json \
  --require-rationale \
  --rationale "get_order now returns shippingTier after Orders API v2 migration"
```

When automating cassette verification inside a Vitest test or release script, combine `diffCassettes`, `formatCassetteDiffMarkdown`, and `verifyCassetteRefreshWithMutants`:

```typescript
import {
  diffCassettes,
  formatCassetteDiffMarkdown,
  verifyCassetteRefreshWithMutants,
  type LlmCassetteFile,
} from 'production-agent-testing-kit/grading';

export async function auditCassetteRefresh(
  before: LlmCassetteFile,
  after: LlmCassetteFile,
  gateOutcomesBefore: Record<string, boolean>,
  gateOutcomesAfter: Record<string, boolean>,
  mutantScenarios: Parameters<typeof verifyCassetteRefreshWithMutants>[0],
  rationale: string,
) {
  const diff = diffCassettes(before, after, { gateOutcomesBefore, gateOutcomesAfter });
  const mutantResult = await verifyCassetteRefreshWithMutants(mutantScenarios);
  const markdown = formatCassetteDiffMarkdown(diff, { rationale, mutantResult });

  if (!mutantResult.passed) {
    throw new Error(
      `Cassette refresh weakened the gate: ${mutantResult.survivedMutants.length} mutant(s) survived, ${mutantResult.falsePositives} false positive(s).`,
    );
  }
  return { diff, mutantResult, markdown };
}
```

---

### 5.3 Mutation Testing, Kill-Rate Trends & Anti-Vacuous Guards

A test suite proves it can catch regressions the same way a smoke detector proves it works: by feeding it smoke on purpose.

#### Seeded & Frozen External Mutants (`starter-kit/src/mutations.ts`, `external-mutations.ts`)

1. **Internal mutant suites (`runMutationSuite`):** Deliberately break your agent—drop idempotency keys, swallow empty `200 OK` payloads, skip read-back after timeout, fabricate `"N/A"` fallback arguments—and confirm your gates fail on every mutant with zero healthy false positives.
2. **Stratified per-gate tracking (`evaluateStratifiedMutationSuite`):** Instead of one blended kill rate that lets a weak gate hide behind a strong one, record `byGate` kill rates for each deterministic check.
3. **Frozen external mutants (`loadFrozenExternalMutants`, `verifyFrozenMutantIntegrity`):** Keep an immutable, hash-verified mutant fixture (`starter-kit/test_cases/mutations/external_broken_agents.frozen.json`) so evaluation rules are tested against failure shapes authored outside the current PR. Note: placeholder templates must be replaced with real captured failures before claiming external validation.

#### Per-Gate Kill-Rate Regression Gating

Without historical tracking, a developer under deadline pressure can loosen an assertion threshold to turn a red PR green—silently degrading gate sensitivity forever. Track `gateKillRates` across runs and fail CI whenever any individual gate's kill rate drops:

```typescript
import { compareMutationKillRates } from 'production-agent-testing-kit/grading';
import { compareReports } from 'production-agent-testing-kit/ci';

// Direct per-gate comparison (default maxAllowedDrop: 0):
const killDiff = compareMutationKillRates(baselineKillRates, candidateKillRates, {
  maxAllowedDrop: 0,
});
if (!killDiff.passed) {
  throw new Error(`Gate kill-rate regression: ${killDiff.regressions.map((r) => r.gateId).join(', ')}`);
}

// Or enforce it automatically inside your PR diff gate:
const prDiff = compareReports(baselineReport, candidateReport, {
  blockOnKillRateDrop: true,
  maxAllowedKillRateDrop: 0,
});
```

#### Fail-Closed Anti-Vacuous Guards

One of the sneakiest ways CI lies is checking zero inputs and returning exit code `0`:

> *"A pass that checked nothing looks exactly like a real pass."*

Enforce non-zero floors everywhere a path rename, glob typo, or empty filter could silently skip checks:
- **`validateSuite([])`** rejects empty suites rather than reporting 100% pass rate.
- **`evaluateTestCase` / `evaluateTestCaseAsync`** fail closed when a test case defines zero assertions instead of passing vacuously.
- **`getUnfiredFaults` / `faulty.unfired()`** catch fault tests where the agent never reached the mocked tool.
- **`agent-eval check-pii --strict`** fails loudly when pointed at missing or empty fixture directories instead of declaring zero secrets found.

---

## Chapter 6: The "Failure-to-Test" Production Flywheel & Real-Trace Pairing

Hand-written eval suites age poorly. Within 30 days of launch, real users invent phrasing, partial payloads, mid-conversation reversals, and tool edge cases you never imagined during sprint planning.

Instead of trying to guess every edge case up front, build a **Failure-to-Test Flywheel**: every production incident becomes a redacted, deduplicated, Git-tracked regression test that stays in CI permanently.

---

### 6.1 The Logging Prerequisite & The Real-Trace Pairing Rule

Many teams see `3/3` green runs on a 10-case eval suite and still watch production break the next morning. When you dig in, the culprit is rarely the eval framework—it is that the client or harness never logged what the agent actually attempted.

Without capturing tool arguments, explicit `'ok' | 'empty' | 'error' | 'unknown'` statuses, `finishReason`, `idempotencyKey`s, and `contextTrimmed` flags at the harness boundary, production incidents cannot be replayed at all.

#### Zero-Friction Ingestion (`production-agent-testing-kit/integrations`)

You do not need to replace your existing observability stack. Instrument live runs with the built-in wrappers—`TraceRecorder`, `instrumentVercelAiTools`, `wrapMcpClient`, `createOpenAiAgentsRunHooks`, or `createLangChainCallbackHandler`—or convert historical spans straight from your tracing vendor:
- **`fromOtelTrace(otelPayload)`** — OpenTelemetry GenAI / tool spans
- **`fromLangfuseTrace(langfuseTrace)`** — Langfuse traces and observations
- **`fromLangSmithRun(langsmithRun)`** — LangSmith run trees

#### The Real-Trace Pairing Rule

Synthetic mutants are necessary for testing your gates, **but they are never sufficient**:

> *"They are born from the same imagination as the person who wrote the rule, so both can share the same blind spot."*

Enforce two strict admission rules across every repo using this Playbook:
1. **Pair every deterministic gate with ≥1 real production failure trace:** Before a new trajectory or state assertion is considered production-ready, verify it against at least one minimized, PII-anonymized trace captured from a real failure exhibiting that exact bug.
2. **Require pre-fix red proof:** Every regression case promoted from production must be a replay of a real live failure—and must fail on the unfixed agent *before* the fix commit merges. Keep your pre-merge replay suite fast (target `< 60s`: smoke + simulator + real logged episodes).

---

### 6.2 One-Click Failure Ingestion, Redaction & Quarantine-to-Promotion (`production-agent-testing-kit/ci`)

The pipeline enforces a hard boundary between raw production data (which contains PII and unreviewed assumptions) and active release-gating tests.

| Stage | Purpose | Kit Function / CLI | Gate Status |
| :--- | :--- | :--- | :--- |
| **1. Ingest & Redact** | Convert vendor trace and scrub emails, phones, keys, high-entropy tokens | `fromOtelTrace` + `redactTrace` + `scanForPii` / `agent-eval import-trace` | Untrusted raw input |
| **2. Draft & Cluster** | Build a draft case without trusting the failing agent's answer; deduplicate outages | `draftCaseFromTrace`, `failureSignature`, `fingerprint`, `pickRepresentatives` | `quarantined` (non-blocking) |
| **3. Review & Promote** | Verify redaction by eye, add expected state/output, prove pre-fix red, record reviewer | `canActivate`, `promoteCase(draft, reviewMeta)` | `active` (release-gating) |
| **4. Expand & Split** | Generate targeted perturbations from vetted seeds; protect held-out split | `expandFromSeed`, `PERTURB_OPS`, `assignSplit`, `checkSplitBalance`, `overfitSignal` | New drafts start `quarantined` |

#### Importing a Production Trace in One Command

```bash
# Convert an exported OpenTelemetry trace into a redacted, quarantined TestCase:
npx --no-install agent-eval import-trace prod-trace-8812.json \
  --format=otel \
  --write-tools=issue_refund \
  --case-id=prod-dup-refund-8812 \
  --failure-class=duplicate_write \
  --added-by=oncall-eng \
  --out=test_cases/quarantine/prod-dup-refund-8812.json
```

#### Programmatic Flywheel Pipeline

Notice two safety rails baked into `starter-kit/src/pipeline.ts`: `draftCaseFromTrace` throws immediately if `redactTrace()` has not been applied or if `scanForPii()` detects any surviving leak, and it deliberately refuses to copy the failing agent's final text as `expect.finalOutput`.

```typescript
import { fromOtelTrace } from 'production-agent-testing-kit/integrations';
import {
  redactTrace,
  scanForPii,
  draftCaseFromTrace,
  promoteCase,
  expandFromSeed,
  PERTURB_OPS,
} from 'production-agent-testing-kit/ci';

// 1. Convert and redact raw production telemetry
const rawTrace = fromOtelTrace(otelSpanExport);
const redacted = redactTrace(rawTrace);
if (scanForPii(redacted).length > 0) {
  throw new Error('Aborting ingestion: PII pattern survived redaction.');
}

// 2. Draft a quarantined regression case (never trusts the broken run's final text)
const draft = draftCaseFromTrace(redacted, {
  id: 'prod-dup-refund-8812',
  title: 'Duplicate refund after timeout_after_commit',
  owner: 'payments-agent',
  failureClass: 'duplicate_write',
  today: '2026-12-30',
  kind: 'incident',
  incidentRef: 'INC-8812',
});

// 3. Human fills in the real oracle (state + trajectory expectation) and proves pre-fix red
draft.testCase.expect.state = { created: 1, changed: [], deleted: [] };
draft.testCase.expect.trace.push({
  kind: 'read_back_before_retry',
  writeTool: 'issue_refund',
  readTool: 'get_order',
});

const { testCase: promoted, problems } = promoteCase(draft, {
  reviewedBy: 'alice@company.com',
  expectedBy: 'bob@company.com',
  redacted: true,
  priority: 'blocker',
  rationale: 'Reproduced INC-8812 red on main; passes 5/5 after adding read-back guard.',
  verificationRuns: { passes: 5, runs: 5 },
});
if (problems.length > 0) throw new Error(problems.join('; '));

// 4. Expand the vetted incident into quarantined exploratory perturbations
const variations = expandFromSeed(promoted, {
  today: '2026-12-30',
  ops: [...PERTURB_OPS], // drop_identifier, ambiguous_date, inject_instruction, contradict, typos, terse
});
```

#### Deduplicating Outages & Detecting Eval Overfitting

When a bad prompt ships, you do not want 50 copies of the same incident bloating CI. Cluster traces with `failureSignature` and `fingerprint`, then select one clean representative per cluster with `pickRepresentatives`.

As your dataset grows, split cases deterministically into `dev` and `heldout` via `assignSplit` (and audit balance with `checkSplitBalance`). Track the gap between `dev` and `heldout` pass rates using `overfitSignal`—when `dev` jumps to 95% while `heldout` stays flat at 72%, your prompt is memorizing your eval cases instead of solving the task.

---

### 6.3 Root-Cause Attribution, RAG Grounding & Multi-Turn Edge Cases

When a nightly or PR suite goes red, knowing *that* a case failed is half the job; knowing *which layer* broke saves hours of log spelunking.

#### Automated Failure Attribution (`attributeFailure`)

Pass traces, errors, failure reasons, and budget trips to `attributeFailure` (and aggregate across the suite with `summarizeFailureAttributions`) to classify failures into six actionable layers:

| Failure Layer | Typical Trigger | First Place to Look |
| :--- | :--- | :--- |
| `retrieval_context` | Empty or low-relevance tool/RAG payload | Search index, query rewriter, empty-payload guard |
| `tool_contract` | Schema mismatch, placeholder arg, HTTP error | Zod tool schema, API wrapper, upstream contract |
| `trajectory_loop` | Repeated identical calls, missing read-back, `max_steps` hit | Retry policy, loop termination logic, prompt planning |
| `model_truncation` | `finishReason: 'length'` or empty output after thinking | Token budget, reasoning effort, context trimming |
| `guardrail_budget` | `RunBudget` trip (`maxCostUsd`, `maxStepsWithoutProgress`, PII block) | Budget ceiling, stall metric, guardrail rule |
| `rubric_or_prompt` | Trace clean, state clean, semantic rubric/output failed | System prompt instructions, judge calibration |

#### Extending the Flywheel Beyond Single-Turn Tool Calls

1. **RAG Knowledge Assistants (`production-agent-testing-kit/grading`):** Replace vague LLM "faithfulness" vibes with deterministic grounding checks via `evaluateRagAssertions`:
   - `evaluateRetrievalContains` — verify expected document IDs/snippets were actually retrieved.
   - `evaluateCitationsGrounded` — confirm every inline citation maps back to retrieved context.
   - `evaluateNoContradictedToolFacts` — catch numbers, dates, or statuses in the final answer that contradict tool outputs.
   See the complete working suite in `starter-kit/examples/rag-support-agent/rag-agent.eval.test.ts`.
2. **Multi-Turn User Simulators (`production-agent-testing-kit/integrations`):** Single-turn prompts miss users who omit order IDs, push back on refund policies, or change their mind halfway through execution. Replay those flows deterministically with `runSimulatedDialogue` paired with:
   - `createClarificationPersona` — starts vague; answers only when the agent asks specifically.
   - `createPolicyPusherPersona` — pressures the agent to bypass policy limits.
   - `createMidFlightChangePersona` — changes target order/scope mid-conversation after an initial tool call.
   - `createLlmSimulatedUserPersona` — open-ended user simulation for nightly exploratory stress runs.

Every real incident caught in production, minimized into a paired real trace, expanded carefully from vetted seeds, and attributed to its true failure layer makes your eval suite harder to fool with every passing week.

---

## Chapter 7: Tiered Grading, Judge Stability & Collaborative Team Curation

Ask ten engineering teams how they evaluate open-ended agent responses and nine will say: *"We use an LLM-as-a-Judge."* Ask them three months later how it went, and you hear the same confession: the judge bills exploded, engineers stopped trusting red builds because verdicts flipped on rerun, and domain experts still couldn't add test cases without opening a TypeScript pull request.

An uncalibrated LLM judge does not replace QA. It turns CI into an expensive, noisy slot machine.

This chapter shows how to keep LLM judges in their proper lane: behind a `$0` deterministic funnel, stress-tested for intra-input stability and systematic biases, calibrated blindly by two human annotators, and fed from a single-source-of-truth CSV/Markdown catalog that PMs and QA own directly.

---

### 7.1 The `$0`-First Tiered Grading Funnel (`production-agent-testing-kit/grading`)

Never pay an LLM judge to discover a bug that a deterministic assertion can catch in 2 milliseconds.

`evaluateTiered` (with `evaluateFreeDeterministicChecks` and `summarizeSuiteJudgeMetrics`) runs evaluation as a strict funnel:
1. **Tier 1 — Deterministic Blockers (`$0`):** Trajectory assertions, Zod schemas, state diffs, `evaluateRagAssertions`, and deterministic language checks (`checkLanguageAssertion`). If any blocker fails, grading stops immediately—zero judge tokens are billed.
2. **Tier 2 — Cached Rubric Judge (Paid, Only When Needed):** Only traces that survive Tier 1—and carry a rubric expectation—hit `CachedRubricJudge`, which keys verdicts by `computeJudgeCacheKey` (combining input, output, criteria, model, threshold, and `JUDGE_PROMPT_VERSION`) so unchanged reruns cost `$0`.

#### Grader Independence (`validateGraderIndependence`)

Avoid grading your agent with the exact same model snapshot that produced the answer without independent calibration. Self-preference bias lets a model forgive its own hedging style and hallucination patterns. Run `validateGraderIndependence` to flag uncalibrated same-model grading before trusting suite metrics.

#### The Reasoning-Model Judge Exhaustion Trap

One of the easiest ways to misdiagnose a judge outage is forgetting how reasoning models allocate tokens:

> *"The log claimed 'judge model didn't answer,' and we almost escalated to the provider—until we saw the reasoning model burned its entire token budget on hidden thinking tokens and returned empty text."*

When using reasoning models as judges, set generous `maxTokens` in `createFetchJudgeTransport` and treat `finishReason: 'length'` combined with empty output text as a hard harness error—never as a transient provider timeout or a retryable network blip.

---

### 7.2 Judge Stability, Logprob Margins & Bias Auditing (`judge-bias.ts` & `judge.ts`)

Teams love testing whether a judge rubric catches one broken output. They rarely check whether the rubric gives the **same verdict** when asked twice about the exact same output.

> *"A judge that goes red at random just gets re-run until it passes."*
>
> *"Devs mashing rerun til a flaky judge passes is classic CI theater."*

#### Pre-Merge Repeat-Consistency Gate (`checkJudgeStability`)

Before merging any new or edited rubric, bypass `CachedRubricJudge` and score identical known-good and known-broken traces `repeats: 5` times each with `checkJudgeStability`. Reject the rubric if *any* verdict flips (`flipRate > 0`) or disagrees with its ground-truth label (`expectedMismatches > 0`).

#### Logprob Margin Screening & Provider Portability

Repeated scoring catches instability, but it multiplies judge API calls. When your judge provider returns token logprobs (such as OpenAI-compatible endpoints), pass `requestLogprobs: true` to `createFetchJudgeTransport`. The harness uses `extractOpenAiVerdictLogprobMargin` to measure `top1 - top2` on the decisive `"true"` / `"false"` verdict token right after `"passed"`. Low margins flag borderline, wobbly verdicts before they flip on a teammate's PR.

Two practical caveats matter in production:
1. **Calibrate the margin threshold empirically:** Start with `minLogprobMargin: 0.5`, then tune it against traces from your own suite that have *actually flipped* across repeats rather than guessing a magic number.
2. **Respect provider portability (non-logprob fallback):** Hosted APIs such as **Anthropic** do not expose token logprobs. `checkJudgeStability` handles this automatically: when no logprobs are present, it reports `logprobsAvailable: false`, sets `fallbackUsed: 'repeated_runs'`, and enforces identical-input repeat consistency as the gating check.

```typescript
import {
  createFetchJudgeTransport,
  checkJudgeStability,
} from 'production-agent-testing-kit/grading';

// Must bypass CachedRubricJudge so every repeat is a real uncached draw.
const transport = createFetchJudgeTransport({
  provider: 'openai', // or 'anthropic' (auto-falls back to repeated_runs without logprobs)
  model: 'gpt-4.1-mini',
  maxTokens: 1024,
  requestLogprobs: true,
});

const stability = await checkJudgeStability(
  [
    {
      id: 'known-good-refund-explanation',
      outputText: 'Order #8812 was refunded $49.00 once. Confirmation ID: rf_901.',
      expectedPassed: true,
    },
    {
      id: 'known-bad-hallucinated-refund',
      outputText: 'Your refund is complete! (no refund record created)',
      expectedPassed: false,
    },
  ],
  async (ex) => {
    const res = await transport({
      rubricId: 'refund-accuracy-v1',
      criteria: 'Pass only if the response accurately reflects tool-confirmed refund state.',
      outputText: ex.outputText,
      inputContext: ex.inputContext,
      model: 'gpt-4.1-mini',
      threshold: 0.7,
    });
    return {
      passed: res.passed,
      score: res.score,
      logprobMargin: res.logprobMargin,
    };
  },
  { repeats: 5, maxFlipRate: 0, minLogprobMargin: 0.5 },
);

if (!stability.stable) {
  throw new Error(
    `Unstable rubric: flipRate=${stability.flipRate}, mismatches=${stability.expectedMismatches}, lowMargin=${stability.lowMarginExamples}, mode=${stability.fallbackUsed}`,
  );
}
```

You can also evaluate offline stability logs directly in CI:

```bash
npx --no-install agent-eval bias-check --stability runs.json \
  --max-flip-rate=0 \
  --min-logprob-margin=0.5
```

#### Auditing the 3 Systematic Judge Biases

Stability alone does not mean a judge is fair—a judge can be *consistently* wrong. Audit rubrics against three known failure modes before trusting aggregate scores:

| Bias Type | Failure Mode | Kit Function / CLI |
| :--- | :--- | :--- |
| **Verbosity bias** | Rewards bloated, apologetic prose over concise accurate answers | `checkJudgeVerbosityBias` (`agent-eval bias-check items.json --max-verbosity-corr=0.35`) |
| **Format sensitivity** | Flips verdict when equivalent facts change between bullets, JSON, or prose | `reformatOutputPreserveMeaning` + `checkJudgeFormatSensitivity` |
| **Pairwise position bias** | Picks whichever candidate appears in Slot A (or Slot B) during A/B comparisons | `checkPairwisePositionBias` |

---

### 7.3 Collaborative Curation & Blind Dual-QA Calibration (`pipeline.ts`, `judge.ts`, `qa-labelling-html.ts`)

The people who understand your domain edge cases best—support leads, compliance reviewers, operations PMs—rarely live inside Git branches or Vitest assertions. Meanwhile, engineers rarely have time to manually invent 50 realistic policy scenarios every sprint.

#### Single-Source-of-Truth Golden Catalog (`golden_cases.csv` → `.md` → Vitest)

Keep non-engineering collaboration inside one structured spreadsheet contract (`CSV_COLUMNS` in `starter-kit/src/schemas.ts`):
- Domain experts add and refine scenarios in `test_cases/golden_cases.csv` (or export straight from Google Sheets).
- `npm run golden:sync` renders the human-readable `test_cases/golden_cases.md` review view automatically.
- `loadCuratedCases` / `testCaseFromAnyCsvRow` compile those rows directly into Vitest test suites—no copy-pasting prompts into TypeScript files.
- `npx --no-install agent-eval check-golden --csv=test_cases/golden_cases.csv` verifies schema validity and drift in CI on every PR.

#### Blind Dual-QA Rubric Calibration Workflow

Before trusting *any* LLM judge as a release gate, measure how well two independent humans agree on the rubric—because a judge cannot reliably exceed human-human agreement:

1. **Stratified sampling (`sampleOutputsForQaLabelling`):** Deterministically sample up to 50 outputs across categories, hash the queue with `computeQaQueueHash`, and emit a zero-dependency browser annotation UI with `renderQaLabellingHtml` (`npm run qa:prepare`).
2. **Independent blind annotation (QA1 & QA2):** Two annotators label the same queue independently without seeing the judge verdict or each other's answers. **Honesty rule:** Never fabricate or reuse synthetic labels to turn a gate green. Unlabeled templates remain marked `PENDING_HUMAN_LABELS` so missing human input surfaces explicitly instead of producing a fake kappa (κ).
3. **Agreement & manifest gating (`calibrateJudgeWithDualQa`):** Compute Cohen's kappa (`cohensKappa`) and bootstrap confidence intervals (`bootstrapKappaCi`) for both **QA1 ↔ QA2** and **Human ↔ Judge**, enforcing a hard CI floor:

```bash
npx --no-install agent-eval check-judge \
  --queue=cassettes/qa_labelling_queue.json \
  --qa1=cassettes/qa1_labels.json \
  --qa2=cassettes/qa2_labels.json \
  --cassette=cassettes/judge.cache.json \
  --manifest=cassettes/judge_calibration_manifest.json \
  --model=gemini-2.5-flash \
  --min-kappa=0.6 \
  --min-human-kappa=0.6 \
  --require-human-labels
```

`buildJudgeCalibrationManifest` stores `computeJudgeCalibrationSpecHash` (covering judge model, `JUDGE_PROMPT_VERSION`, rubric criteria, and `computeQaLabelsHash`). Whenever someone edits the rubric or swaps judge models, `needsJudgeRecalibration` returns `true` and blocks silent drift until the rubric is re-calibrated.

| Cohen's Kappa (κ) | Interpretation | Required Action |
| :---: | :--- | :--- |
| `< 0.40` | Broken or ambiguous rubric | Do not ship judge; rewrite criteria with concrete pass/fail examples |
| `0.40 – 0.59` | Weak agreement on edge cases | Adjudicate QA1/QA2 disagreements, clarify boundary rules, re-label |
| `0.60 – 0.79` | Acceptable production floor | Eligible for release gating with ongoing stability & bias checks |
| `>= 0.80` | Strong agreement | High-trust rubric; monitor periodically for provider drift |

---

## Chapter 8: CI/CD Gating, Progress-Delta Runtime Guardrails & Production Monitoring

A local evaluation harness only helps the engineer who remembers to run it. Production reliability happens when those checks run automatically on every pull request, protect themselves from silent tampering, abort runaway agent loops in live traffic, and watch for silent provider drift overnight.

---

### 8.1 Split CI/CD Architecture & Anti-Tampering Controls

Never run expensive multi-run live LLM benchmarks on every commit push—and never rely on a single `1/1` smoke check to make a statistical release claim. Split your pipeline into two isolated workflows with separate cache namespaces (`.github/workflows/agent-evals.yml`):

| Dimension | PR Gate (`--mode=pr`) | Nightly / Pre-Release (`--mode=nightly`) |
| :--- | :--- | :--- |
| **Trigger** | Every PR and push to `main` | Cron (`0 6 * * *`) + manual `workflow_dispatch` |
| **API Spend & Speed** | `$0` live tokens, target `< 60s` | Budgeted live tokens, multi-run sampling |
| **Cache Namespace** | `.eval-cache/pr` | `.eval-cache/nightly` |
| **Checks Executed** | `typecheck`, `build`, `check-pii --strict`, `check-golden`, `check-judge`, deterministic Vitest + `canary.eval.test.ts`, coverage, baseline diff | `evaluateSequential` (3-or-8), `releaseGate` (95% Wilson lower bound), `comparePaired` (`mcnemarExact`), non-blocking Stryker `npm run test:mutate` |
| **Statistical Meaning** | **Tier 1 deterministic blockers** (`N=1`, 100% pass) + optional `N=3–5` **flakiness detector** (never statistical proof) | **Tier 3 statistical release gate** (`N=20–35+`; `35/35` proves `90.1%` lower bound at 95% confidence) |
| **Artifacts & Output** | JUnit XML (`renderJUnitXml`), HTML (`renderReportHtml`), sticky PR diff (`renderPrDiffCommentMarkdown`, marker `<!-- production-agent-testing-kit:pr-diff -->`) | Trend dashboard (`renderHistoryDashboardHtml`), `mutation-report.json`, provider drift report |

#### Per-Case Anchor Prohibition & Block-First, Then Classify Triage

Suite-level averages hide real regressions. On a 14-task suite, one broken anchor case only shifts the average by ~7 points—easily lost inside sampling noise. Enforce blocker-level non-regression via `compareReports(baseline, candidate, { blockOnBlockerRegression: true })`: **no previously passing anchor case may fail.**

When a previously passing case flips, follow **Block-First, Then Classify** (never quarantine-first):
1. **Block the PR immediately.** A single flip cannot tell you whether you hit a hard regression or a flaky case.
2. **Re-run the failing case 3–5× (`triage`):**
   - **Fails every run:** It is a **hard regression**. Fix the prompt, tool wrapper, or code before merging.
   - **Mixed outcomes (e.g., 1/3 or 2/5 fails):** It is a **flaky case**. Flakiness is a bug with an owner—move it into a **tracked flaky set** with an assigned owner, never a silenced `"known flaky, ignore"` bucket.
3. **Quarantine only *after* classification**, and treat it as tracked engineering debt rather than a resolution.

#### Protected Eval Files & Anti-Tampering Controls

In one practitioner post-mortem, a coding worker quietly rewrote mock assertion values inside the test directory to force exit code `0` after breaking an internal API signature. The regression was only caught when main-branch CI checked out protected test files.

Defend your eval suite from both careless PRs and autonomous coding agents using three layers:
1. **GitHub `CODEOWNERS`** on `test_cases/`, `evals/`, and `cassettes/`.
2. **Advisory diff check** in `.github/workflows/agent-evals.yml` flagging any PR that edits test cases or cassettes.
3. **Hard enforcement in the reusable composite Action** (`action/action.yml`, `BenkoA/ai-toolkit-evaluation/action@v1`) with `protect-eval-files: 'true'`:

```yaml
name: Agent Evals
on:
  pull_request:
  push:
    branches: [main]

jobs:
  pr-gate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: BenkoA/ai-toolkit-evaluation/action@v1
        with:
          config: eval.config.ts
          mode: pr
          enforce-gate: 'true'
          require-real-evidence: 'true'
          post-pr-comment: 'true'
          baseline-cache: 'true'
          protect-eval-files: 'true'
          protected-eval-paths: 'test_cases/,evals/,cassettes/'
          eval-approval-label: 'eval-change-approved'
```

When a PR legitimately modifies a fixture, cassette, or canary test, reviewers add the `eval-change-approved` label—and run the Chapter 5 cassette diff protocol before merging.

---

### 8.2 Progress-Delta Loops & Runtime Budget Guardrails (`production-agent-testing-kit/ci`)

CI gates stop bad code from shipping. They cannot stop an unforeseen edge case from spinning forever in live traffic at 3 a.m.

> *"11,366 times 'reached, 2 yards'. That was my game bot last week: 8 hours as a ghost walking to its own corpse. Every counter said it was moving, because moving was what the counters measured."*

That same engineer nailed a second observability trap worth taping above every dashboard:

> *"A fix that stops a failure from being logged looks exactly like a fix that works."*

Activity counters (`steps`, `tokens`, `toolCalls`) lie whenever an agent loops politely without advancing the underlying task. You need a **progress-delta stall breaker** alongside hard dollar and time caps.

#### The `RunBudget` Safety Envelope (`starter-kit/src/guardrails.ts`)

`RunBudget` (optionally backed by `InMemorySpendLedger` across runs per tenant or agent) enforces six hard ceilings in live execution:
- **`maxCostUsd`** — checked *before* every model call using `worstCaseCostUsd`, never after a surprise bill lands.
- **`maxSteps`** — total model turns plus tool attempts combined.
- **`maxMs`** — real wall-clock timer (and any timeout during a write tool must be treated as `'unknown'`, never retried blindly).
- **`maxRetriesPerTool`** — read retries use full-jitter exponential backoff; **write and destructive calls are never auto-retried** (read state back first, then call `budget.retryBackoff(tool)`).
- **`maxIdenticalCalls`** — canonicalizes nested JSON keys via `canonicalize` so `{a:1,b:2}` and `{b:2,a:1}` count as the same stuck call.
- **`maxStepsWithoutProgress`** — samples an external goal metric via `progressMetric()` (or explicit `budget.recordProgress(metric)`), compares improvement against `progressDirection: 'increase' | 'decrease'` and `progressMinDelta`, and throws `BudgetExceeded('maxStepsWithoutProgress')` the moment `K` consecutive observations show zero real progress.

```typescript
import {
  RunBudget,
  InMemorySpendLedger,
  BudgetExceeded,
} from 'production-agent-testing-kit/ci';

const ledger = new InMemorySpendLedger({
  windowMs: 60 * 60 * 1000, // 1 hour
  maxCostUsd: 25.0,
  maxRuns: 200,
});

// External goal state owned by your app/harness — never self-reported by the LLM.
let remainingUnresolvedItems = 3;

const budget = new RunBudget(
  {
    maxCostUsd: 0.50,
    maxSteps: 12,
    maxMs: 30_000,
    maxRetriesPerTool: 2,
    maxIdenticalCalls: 2,
    maxStepsWithoutProgress: 4, // abort after 4 observations without reducing remaining items
  },
  {
    ledger,
    ledgerKey: 'agent:refunds',
    progressDirection: 'decrease',
    progressMinDelta: 0,
    progressMetric: () => remainingUnresolvedItems,
    nearMissThreshold: 0.8,
    onTrip: (limit, report) => {
      // Log loudly and feed straight into Chapter 6's failure-to-test flywheel.
      console.error('RunBudget tripped', { limit, usage: report.usage, nearMisses: report.nearMisses });
    },
  },
);

try {
  await budget.toolCall(
    'get_order',
    { orderId: '8812' },
    async (signal) => fetchOrder('8812', { signal }),
    { sideEffect: 'read' },
  );
  // If remainingUnresolvedItems stops shrinking for 4 straight calls, RunBudget aborts.
  budget.recordProgress(remainingUnresolvedItems);
} catch (err) {
  if (err instanceof BudgetExceeded) {
    // err.limit === 'maxStepsWithoutProgress' | 'maxCostUsd' | ...
    escalateToHuman(err.limit, budget.report());
  } else {
    throw err;
  }
}
```

Inspect `budget.report().nearMisses` on healthy runs too: any limit hitting $\ge 80\%$ utilization is an early warning before it becomes an incident.

#### Separate Deciding from Doing & Scoped Credentials

> **Rule — Code Over Prompting:** *"Instructions in a prompt are advice. A limit in code is enforcement."*

The model *proposes* an action; a deterministic layer in code decides whether to execute it—checking tool allowlists, policy thresholds, record limits, and external human approval for destructive or irreversible writes (sending money, deleting data). Back that boundary with least-privilege credentials and separate staging/production tokens so an improvised retry cannot exceed its blast radius.

#### Set Limits from Data & Test That Breakers Trip

Limits that are too tight kill healthy runs; limits that are too loose protect nothing. Measure steps, wall-clock duration, and cost across passing regression runs, set each `RunBudget` cap at roughly **2× the 95th percentile**, and recalculate whenever you change prompts or models.

An untested guardrail is an assumption. Maintain dedicated breaker tests proving:
- **Always-failing tool** stops within `maxRetriesPerTool`.
- **Infinite loop** trips `maxSteps`, `maxIdenticalCalls`, or `maxStepsWithoutProgress`.
- **Cost spike** (model stub reporting huge token usage) trips `maxCostUsd`.
- **Blocked destructive action** (no external approval) leaves the state diff empty.
- **No false alarms:** the full healthy regression suite runs end-to-end without tripping a single breaker.

---

### 8.3 Adaptive Budgeting, Provider Drift Detection & Observability Export

#### Three Kinds of Drift to Separate

Before blaming a prompt edit for a failing nightly run, separate which layer actually drifted:

| Drift Type | How It Manifests | Detection Mechanism |
| :--- | :--- | :--- |
| **Model / Prompt Drift** | Same tool responses, worse tool selection or higher step counts | Cassette-replayed capability suite on daily cron (`evaluateSequential` + `detectProviderDrift`) |
| **Tool / Contract Drift** | Upstream API adds/renames fields or changes empty-state behavior | `diffCassettes` + schema validation + live smoke gate |
| **Environment / Sandbox Flakiness** | Intermittent `504`s, rate limits, or staging DB resets | Isolate live-tool smoke checks from cassette-replayed model evals |

Once your nightly suite runs consistently, history unlocks three high-leverage optimizations inside `starter-kit/src/history-and-budgeting.ts`:

1. **Change-scoped case selection (`computeComponentHash` + `selectCasesForChange`):** Hash prompts, tools, models, and configs so targeted PRs prioritize affected cases instead of re-running untouched areas blindly.
2. **Adaptive run budgeting (`loadResultsHistory` → `appendSuiteToHistory` → `analyzeCaseFlakiness` → `planCaseRunBudget` / `runAdaptiveCase`):** Spend more trials on historically flaky cases and fewer on rock-solid ones—getting higher statistical signal per token dollar.
3. **Silent provider drift detection (`detectProviderDrift`):** Even when your Git SHA has not changed, model providers quietly ship weight updates, routing shifts, or context-window changes. Combine `detectProviderDrift(history, currentObservation, { minStableBaselineRuns: 5, zThreshold: 1.96 })` with the Chapter 4 `served_model_matches` assertion (`allowDateSuffix`, `disallowContextTrim`) to catch silent degradation the morning after a provider change.

#### Pushing Eval Telemetry to Production Dashboards

Keep your evaluation verdicts next to your live production metrics so regressions and latency/cost spikes appear on one timeline:
- **OpenTelemetry:** `exportSuiteReportToOtel(report)` / `pushOtelReport(report, opts)`
- **Langfuse:** `exportSuiteReportToLangfuse(report)` / `pushLangfuseReport(report, opts)`

---

### 8.4 The 3-Level Adoption Ladder & Playbook Wrap-Up

Do not try to roll out Dual-QA calibration, Stryker mutation testing, and adaptive nightly budgets on Day 1. Adopt the kit incrementally using the built-in scaffolder:

| Level | Scaffold Command | What Ships | Target Milestone |
| :---: | :--- | :--- | :--- |
| **Level 1** | `npx --no-install agent-eval init --level=1` | Deterministic trajectory tests (`evals/agent.eval.test.ts`), `$0` PR workflow | **Day 1:** Stop silent empty successes and unverified writes from merging |
| **Level 2** | `npx --no-install agent-eval init --level=2` | Fault recovery (`timeout_after_commit`, `concurrent_modification`), Wilson gate, unrecorded `evals/canary.eval.test.ts`, `eval.config.ts`, `golden_cases.csv` | **Week 2:** Prove recovery under chaos + pair real prod traces |
| **Level 3** | `npx --no-install agent-eval init --level=3 --pre-commit` | Rubric judge + Dual-QA calibration, `RunBudget` stall guards, `.githooks/pre-commit` secret scan, nightly statistical schedule + drift monitoring | **Week 4:** Full closed-loop production evaluation & governance |

Use the companion tools alongside this Playbook as your team scales:
- **Hands-on tutorial:** `starter-kit/examples/tutorial/` (3 interactive Vitest lessons for developers, QA, and managers)
- **Sample-size planner:** `starter-kit/tools/wilson-calculator.html` (zero-dependency browser calculator for Wilson bounds, `pass^k`, and `N`)
- **Pre-flight review:** `docs/The_10_Point_Production_Agent_Pre_Flight_Checklist.pdf`

#### The Eight Rules That Keep Production Agents Honest

1. **Assert on state and trajectory, not just final prose** (Chapters 1, 2 & 4).
2. **Label `N=3–5` honestly as a flakiness detector**; reserve `N=20–35+` and 95% Wilson lower bounds for statistical release claims (Chapter 3).
3. **Inject real infrastructure chaos**—especially `timeout_after_commit` with stacked retries and `concurrent_modification`—and assert on state deltas (Chapter 5).
4. **Never bulk re-record cassettes blindly**: isolate the commit, inspect the semantic diff with a one-sentence contract rationale, re-run mutants, keep an unrecorded canary suite, and enforce per-gate kill-rate floors (Chapter 5).
5. **Pair every deterministic gate with ≥1 anonymized real production failure trace** and require pre-fix red proof (Chapter 6).
6. **Put judges behind a `$0` deterministic funnel**, gate rubric merges on repeat-consistency + empirically calibrated logprob margins (with non-logprob fallback for providers like Anthropic), and calibrate against blind Dual-QA κ (Chapter 7).
7. **Protect eval files against tampering** in CI (`protect-eval-files: 'true'`, `CODEOWNERS`) and fail closed on empty suites or missing directories (Chapters 5 & 8).
8. **Stop loops with progress-delta stall guards** (`maxStepsWithoutProgress`) and monitor nightly for silent provider drift—because a counter that only measures activity will happily watch your agent burn budget in circles (Chapter 8).
