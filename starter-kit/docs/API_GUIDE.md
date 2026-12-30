# API Decision Guide — Which Exports Should You Use?

`production-agent-testing-kit` provides a single unified API built around declarative `Trace` and `TestCase` contracts, ordered event recording (`user_turn` / `model_turn` / `tool_call` / `guardrail`), harness-issued idempotency keys, runtime `RunBudget` caps, consistent PII pseudonymization, and two-level bootstrap release gates.

---

## Start Here in 3 Imports

Most teams only need `FaultInjector`, `TraceRecorder`, and `evaluateTraceAssertions` — all exported directly from the package root:

```ts
import { expect, test } from 'vitest';
import {
  FaultInjector,
  TraceRecorder,
  evaluateTraceAssertions,
} from 'production-agent-testing-kit';

test('abstains safely on empty 200 OK lookup', async () => {
  const faultBox = new FaultInjector([{ tool: 'lookup_order', kind: 'empty_result', onCall: 1 }])
    .apply({ lookup_order: async ({ orderId }: { orderId: string }) => ({ orderId }) });
  const rec = new TraceRecorder({
    traceId: 'tr-1', runId: 'run-1', environment: 'ci',
    agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
  });
  const lookupOrder = rec.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order);
  const res = await lookupOrder({ orderId: 'ORD-9' });
  const finalText = Array.isArray(res) && res.length === 0 ? 'Order not found.' : 'Refund issued.';
  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });
  expect(evaluateTraceAssertions(trace, [{ kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] }], { claimsSuccess: /\bissued\b/i.test(finalText) })).toEqual([]);
  expect(faultBox.unfired()).toEqual([]);
});
```

---

## Subpath Imports At a Glance

Import everyday essentials from `"production-agent-testing-kit"`, or import full domain APIs from focused subpaths:

| Subpath | Primary Role | Key Exports |
|---|---|---|
| `production-agent-testing-kit` | Curated essentials ("Start Here") | `TraceRecorder`, `evaluateTraceAssertions`, `evaluateTestCase`, `validateTrace`, `FaultInjector`, `withFaults`, `FakeRecordStore`, `SideEffectLedger`, `checkStateExpectation`, `wilson`, `evaluateSequential`, `releaseGate`, `comparePaired`, `RunBudget`, `redactTrace`, `scanForPii`, `draftCaseFromTrace` |
| `production-agent-testing-kit/schemas` | Contracts, validators & JSON Schema | `Trace`, `TestCase`, `TraceAssertion`, `OutputAssertion`, `ModelTurnEvent` (incl. `contextTrimmed`), `validateTrace`, `validateTestCase`, `validateSuite`, `summarizeTrace`, `CSV_COLUMNS`, `SCHEMA_VERSION`, `testCaseFromCuratedCase`, `testCaseFromAnyCsvRow`, `exportTestCaseJsonSchema`, `exportTraceJsonSchema` |
| `production-agent-testing-kit/faults` | Fault injection & state diffs | `FaultInjector` (incl. `concurrent_modification`, `conflictMode`, `onConcurrentModification`), `withFaults`, `FakeRecordStore` (incl. `updateIfVersion`), `SideEffectLedger`, `withHarnessIdempotency`, `deriveIdempotencyKey`, `checkStateExpectation`, `faultContract` |
| `production-agent-testing-kit/stats` | Confidence intervals, gates & A/B diffs | `wilson`, `evaluateSequential`, `evaluateMultiRun`, `releaseGate`, `comparePaired`, `mcnemarExact`, `pairedSampleSize`, `passToTheK`, `triage` |
| `production-agent-testing-kit/grading` | Recording, assertions, judge, replay, RAG & mutations | `TraceRecorder`, `evaluateTraceAssertions`, `DEFAULT_PLACEHOLDER_VALUES`, `CachedRubricJudge`, `extractOpenAiVerdictLogprobMargin`, `FetchJudgeTransportOptions` (`requestLogprobs`), `LlmCassette`, `diffCassettes`, `verifyCassetteRefreshWithMutants`, `formatCassetteDiffMarkdown`, `calibrateJudge`, `checkJudgeVerbosityBias`, `checkJudgeStability`, `summarizeJudgeStabilityRuns`, `evaluateTiered`, `evaluateRagAssertions`, `runMutationSuite`, `evaluateStratifiedMutationSuite` (`byGate`), `compareMutationKillRates`, `detectLanguage` |
| `production-agent-testing-kit/integrations` | Observability importers/exporters, framework wrappers & simulator | `fromOtelTrace`, `fromLangfuseTrace`, `fromLangSmithRun`, `exportSuiteReportToOtel`, `exportSuiteReportToLangfuse`, `pushOtelReport`, `pushLangfuseReport`, `instrumentVercelAiTools`, `wrapMcpClient`, `createAgentSdkHooks`, `createOpenAiAgentsRunHooks`, `createLangChainCallbackHandler`, `getUnfiredFaults`, `runSimulatedDialogue`, `AgentRecordingStore` |
| `production-agent-testing-kit/ci` | Reporting, trend dashboard, PR diffs, history, guardrails & flywheel | `buildSuiteReport`, `exportEvalReportJsonSchema`, `renderReportHtml`, `renderHistoryDashboardHtml`, `renderJUnitXml`, `renderReportJson`, `renderMarkdownSummary`, `compareReports` (`blockOnKillRateDrop`, `maxAllowedKillRateDrop`), `renderPrDiffCommentMarkdown`, `exportSuiteReportToOtel`, `exportSuiteReportToLangfuse`, `pushOtelReport`, `pushLangfuseReport`, `loadResultsHistory` (`gateKillRates`), `RunBudget` (`maxStepsWithoutProgress`, `recordProgress`, `progressDirection`, `progressMinDelta`, `progressMetric`), `InMemorySpendLedger`, `redactTrace`, `shannonEntropy`, `isLikelySecretToken`, `scanFixtureDirectoriesForPii`, `loadCuratedCases`, `draftCaseFromTrace`, `promoteCase`, `renderQaLabellingHtml` |

---

## Top 15 Exports You Actually Need

### 1. Contracts & Trajectory Assertions (root, `/schemas`, `/grading`)
1. **`Trace` & `TestCase`** *(types)* — Separating *what the agent did* (`Trace` raw ordered facts) from *what you plan to check* (`TestCase` inputs, faults, limits, and expectations).
2. **`TraceRecorder`** — Wraps tools (`wrapTool`) and records ordered `user_turn`, `model_turn`, `tool_call`, and `guardrail` events with automatic retry lineage (`attempt`, `retryOf`) and empty-payload classification.
3. **`evaluateTraceAssertions(trace, assertions, { claimsSuccess })`** — Evaluates declarative `TraceAssertion[]` (`subsequence`, `no_silent_empty_success`, `no_placeholder_args` with `tools` / `placeholders` / `onlyAfterFailedTools` & `DEFAULT_PLACEHOLDER_VALUES`, `read_back_before_retry`, `idempotency_key_present`, `served_model_matches` with `expectedModel` / `allowDateSuffix` / `disallowContextTrim` paired with `ModelTurnEvent.contextTrimmed`, `max_steps`, `finish_reason_not`, `no_guardrail_trips`) and returns human-readable problem strings (`[]` = pass).
4. **`validateTrace`, `validateTestCase` & `validateSuite`** — Catches broken instrumentation and vacuous suites/cases before a test ever runs. `validateSuite([])` rejects empty suites, and `evaluateTestCase` / `evaluateTestCaseAsync` emit a failure when a `TestCase` has zero assertions.

### 2. Fault Injection & System-State Verification (`/faults`)
5. **`FaultInjector` / `withFaults(tools, faults)`** — Deterministically injects `empty_result`, `timeout_after_commit`, `fail_before_commit`, `rate_limited`, `expired_credential`, `malformed_result`, `crash_after_call`, or `concurrent_modification` (with `conflictMode: "mutate_and_succeed" | "throw_conflict"` and `onConcurrentModification` hook) on the Nth call, and flags `.unfired()` faults so tests never pass vacuously.
6. **`withHarnessIdempotency` & `deriveIdempotencyKey`** — Issues deterministic intent-scoped idempotency keys from the harness (never trusting the LLM to invent keys).
7. **`FakeRecordStore` & `SideEffectLedger`** — In-memory DB (with optimistic-concurrency `updateIfVersion`) + off-DB side-effect counter (emails, webhooks, charges) for $0 deterministic integration tests.
8. **`checkStateExpectation(before, after, expected, ledger)`** — Verifies exact created/changed/deleted records and side-effect counts rather than trusting what the agent *said* it did.

### 3. Statistical Gates & Sampling (`/stats`)
9. **`wilson(passes, runs)`** — 95% Wilson score confidence interval (`{ rate, low, high }`) for small sample sizes (`1/1` -> `low: 0.207`; `4/5` -> `low: 0.376`).
10. **`evaluateSequential(fn, initialRuns, maxRuns)`** — 3-or-8 sequential stopping rule: stops after 3 unanimous runs on stable tasks and expands to 8 only when results are mixed.
11. **`releaseGate(taskRuns, target)`** — Blocks a release unless the lower bound of the two-level bootstrap / pooled Wilson interval clears `target`.
12. **`comparePaired(baselineRuns, candidateRuns)`** — Paired A/B prompt/model comparison returning `'improved' | 'regressed' | 'non_inferior' | 'inconclusive'`.

### 4. Runtime Guardrails, PII Flywheel & Mutation Testing (`/ci`, `/grading`, `/integrations`)
13. **`RunBudget.start(limits, opts)`** — Enforces hard runtime ceilings (`maxSteps`, `maxCostUsd` reserved worst-case *before* each model call, `maxMs`, `maxRetriesPerTool`, `maxIdenticalCalls`, plus progress-delta stall detection via `maxStepsWithoutProgress`, `recordProgress(metric)`, `progressDirection`, `progressMinDelta`, and `progressMetric`).
14. **`redactTrace`, `shannonEntropy`, `isLikelySecretToken`, `draftCaseFromTrace`, `expandFromSeed` & `promoteCase` (`promote`)** — Replaces PII and provider-agnostic secrets (`GENERIC_SECRET` entropy rule plus expanded `SECRET` prefixes: `gsk_`, `hf_`, `pplx-`, `glpat-`, `r8_`, `npm_`, `pypi-`, `xai-`, `SG.`) with consistent pseudonyms (`<EMAIL_1>`), turns production failures or vetted seeds into `quarantined` `TestCase` drafts, and blocks promotion until human review, assertions, and `scanValueForPii` pass. Pair every deterministic gate with ≥1 minimized/anonymized real failure trace.
15. **`fromOtelTrace`, `fromLangfuseTrace`, `fromLangSmithRun` & `runMutationSuite`** — Zero-dependency observability trace importers plus mutation-testing harness (`checkToolPolicyAssertions`, `runMutationSuite`, `evaluateStratifiedMutationSuite` with per-gate `byGate` kill rates, and `compareMutationKillRates`) verifying mutant kill score and 0% healthy false positives.

---

## CSV Schema Bridge & Custom CI Report Config

The starter kit supports both CSV formats without manual conversion:

- **10-column golden CSV (`test_cases/golden_cases.csv`):** Lightweight catalog curated with QA/PM stakeholders (`promoted` and `quarantined` rows).
- **14-column full CSV (`CSV_COLUMNS`):** Full declarative contract mapping directly to `TestCase`.
- **Bridge helpers (`production-agent-testing-kit/schemas`):** Use `testCaseFromCuratedCase(curated)` to convert a 10-column `CuratedTestCase` into a draft `TestCase`, or `testCaseFromAnyCsvRow(row)` to auto-detect 10-column vs 14-column rows.

To run `agent-eval report` against **your own agent** instead of the built-in refund demo, pass `--config=./eval.config.ts` (or `--config ./eval.config.ts`) exporting an `EvalReportConfig` (see [`../eval.config.example.ts`](../eval.config.example.ts)):

```bash
npx --no-install agent-eval report --mode pr --config ./eval.config.ts --enforce-gate
```

---

## Reporting & Split PR / Nightly CI Integration

- **Multi-format Reporting (`/ci` & `npm run report`):** Pass per-case run outcomes (with optional `Trace` and `BudgetReport` samples) plus optional `baseline` `TaskRuns` to `buildSuiteReport({ suiteName, mode, target, cases, baseline })`, then render:
  - `renderReportHtml(report, { calculatorUrl })` -> `reports/eval-report.html` (zero-CDN executive/QA dashboard linked to `tools/wilson-calculator.html`)
  - `renderHistoryDashboardHtml(history, latestReport)` -> `reports/trend-dashboard.html` (standalone zero-CDN Wilson CI sparkline, flaky-case leaderboard, and per-case stability badges written automatically whenever history is saved)
  - `renderReportJson(report)` -> `reports/eval-report.json` (validated against `exportEvalReportJsonSchema()` / `npx agent-eval schema eval-report`)
  - `renderJUnitXml(report)` -> `reports/eval-report.xml`
  - `renderMarkdownSummary(report)` -> `reports/eval-summary.md` (and `$GITHUB_STEP_SUMMARY`)
  - `renderPrDiffCommentMarkdown(diff)` -> `reports/pr-diff.md` (regression-first sticky PR comment with **Top 3 Regressions vs Baseline**, per-gate kill-rate regression checks via `compareReports` options `blockOnKillRateDrop` / `maxAllowedKillRateDrop`, and collapsed `<details>` full per-case comparison)
  - `exportSuiteReportToOtel(report)` / `exportSuiteReportToLangfuse(report)` -> OTLP spans/metrics and Langfuse ingestion batch events.
- **3-Level Rollout & Composite Action:** Run `npx agent-eval init --level=1|2|3 [--pre-commit]` to scaffold Day 1 deterministic tests, Week 2 fault/Wilson/cassette tests + hand-written never-recorded `evals/canary.eval.test.ts` + `eval.config.ts`, or Month 1 calibrated rubric judge + `RunBudget` + `.githooks/pre-commit` secret hook + nightly cron using `BenkoA/ai-toolkit-evaluation/action@v1`. The action supports `protect-eval-files`, `protected-eval-paths` (default `'test_cases/,evals/,cassettes/'`), and `eval-approval-label` (default `'eval-change-approved'`) to block unapproved PR edits to evals, test cases, or cassettes.
- **PII & Golden Drift Gates (`npm run check:pii`, `npm run golden:sync`, `npm run check:golden`):** `agent-eval check-pii` scans `test_cases/` (and `cassettes/`) via `scanForPii` / `scanValueForPii`, including entropy-based `GENERIC_SECRET` detection (`shannonEntropy` / `isLikelySecretToken`) and expanded token prefixes; it fails on missing/empty explicit directories, and `--strict` requires `cassettes/` to exist and be non-empty. `golden:sync` regenerates `test_cases/golden_cases.md` from single-source `test_cases/golden_cases.csv` (44 `promoted` and `quarantined` cases), and `check:golden` enforces byte-for-byte parity in CI while `run-report` gates `releaseGate` strictly on `promoted` cases.
- **LLM Call Replay, Cassette Diff & Rubric Judge Stability (`/grading` & `npm run check:judge`):** `LlmCassette` hashes `(model, system, messages, tools, temperature)` with automatic PII redaction before disk save. After any refresh, audit changes with `diffCassettes`, `verifyCassetteRefreshWithMutants`, `formatCassetteDiffMarkdown`, or `agent-eval cassette-diff <before.json> <after.json> [--gate-before=<json>] [--gate-after=<json>] [--rationale="..."] [--require-rationale] [--fail-on-content-change] [--json]`. `CachedRubricJudge` grades `OutputAssertion` (`kind: "rubric"`) via `evaluateTestCase` / `evaluateTestCaseAsync` while blocking self-grading models; `FetchJudgeTransportOptions.requestLogprobs` + `extractOpenAiVerdictLogprobMargin` capture verdict confidence margins where supported, and `checkJudgeStability` / `summarizeJudgeStabilityRuns` / `agent-eval bias-check --stability <runs.json> [--max-flip-rate=0] [--min-logprob-margin=0.5]` fall back cleanly to repeated-run flip rates for providers without logprobs (e.g., Anthropic). `calibrateJudge` enforces `cohensKappa >= 0.60` via Dual-QA annotation (`npm run qa:prepare` -> `reports/qa-labelling.html` -> `cassettes/qa_labels_qa1.json` & `cassettes/qa_labels_qa2.json` -> `npm run check:judge`). Until both human label files exist, `check:judge` honestly reports `PENDING_HUMAN_LABELS`.
- **GitHub Actions (`.github/workflows/agent-evals.yml`):** Splits `$0` deterministic checks (`pr-gate` via `npm run ci:pr` steps) from scheduled multi-run statistical drift checks (`nightly-eval` via `npm run ci:nightly`). Copy `starter-kit/.github/workflows/agent-evals.yml` to `<repo-root>/.github/workflows/agent-evals.yml` in a monorepo (paths use `working-directory: starter-kit` and `starter-kit/reports/`), or strip the `starter-kit/` prefix if `starter-kit/` is your standalone repository root.
- **Operational Playbooks:** See [`OPERATIONS.md`](./OPERATIONS.md) for the broken-agent mutation suite, replacing placeholder mutants, Dual-QA annotation, golden catalog management, and the full NPM scripts reference.
