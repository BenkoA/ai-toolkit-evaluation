# The Production Agent Testing Playbook — Chapters 3 & 4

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
