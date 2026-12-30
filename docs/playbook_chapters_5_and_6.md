# The Production Agent Testing Playbook — Chapters 5 & 6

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
