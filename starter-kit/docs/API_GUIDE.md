# API Decision Guide — Which Exports Should You Use?

`production-agent-testing-kit` includes **two 100% compatible API layers** in one zero-bloat package:

- **Recommended for all new projects -> v2 (`Trace` + `TestCase` + `evaluateTraceAssertions`)**: Declarative JSON-serializable test contracts, full event ordering (`user_turn` / `model_turn` / `tool_call` / `guardrail`), harness-issued idempotency keys, runtime `RunBudget` caps, consistent PII pseudonymization, and two-level bootstrap release gates.
- **Preserved 100% unchanged -> v1 (`AgentTrace` + `assert*` + `wilsonScoreInterval`)**: Every imperative assertion, cassette helper, and Playbook Chapter 1–2 code snippet continues to work without edits. Need to bridge existing v1 traces into v2 pipelines? Use `agentTraceToTrace` / `traceToAgentTrace` from `production-agent-testing-kit/adapters`.

---

## Subpath Imports At a Glance

Import from focused subpaths for crisp IDE autocomplete (or from the root `"production-agent-testing-kit"` barrel):

| Subpath | Primary Role | Key Exports |
|---|---|---|
| `production-agent-testing-kit/schemas` | Contracts & validators | `Trace`, `TestCase`, `TraceAssertion`, `validateTrace`, `validateTestCase`, `summarizeTrace` |
| `production-agent-testing-kit/harness` | Recording & assertions | `TraceRecorder`, `evaluateTraceAssertions`, `evaluateOutputAssertions`, `evaluateTestCase`, `evaluateTestCaseAsync` |
| `production-agent-testing-kit/assertions` | Assertions barrel (v2 + v1) | `evaluateTraceAssertions`, `evaluateOutputAssertions`, `evaluateTestCase`, `TraceAssertion` + v1 `assert*` |
| `production-agent-testing-kit/faults` | Fault injection & state diffs | `FaultInjector`, `withFaults`, `FakeRecordStore`, `SideEffectLedger`, `withHarnessIdempotency`, `checkStateExpectation` |
| `production-agent-testing-kit/stats` | Single-task stats & early stop | `wilson`, `evaluateSequential`, `mcnemarExact`, `pairedSampleSize` |
| `production-agent-testing-kit/compare` | Suite gates & A/B diffs | `releaseGate`, `comparePaired`, `suiteRateInterval`, `triage` |
| `production-agent-testing-kit/guardrails` | Runtime budgets & spend caps | `RunBudget`, `InMemorySpendLedger`, `BudgetExceeded`, `worstCaseCostUsd` |
| `production-agent-testing-kit/pipeline` | PII scrubbing & failure flywheel | `redactTrace`, `scanForPii`, `scanValueForPii`, `scanFixtureDirectoriesForPii`, `draftCaseFromTrace`, `expandFromSeed`, `promoteCase` (`promote`), `captureAgentFailure` |
| `production-agent-testing-kit/adapters` | v1 <-> v2 trace conversion | `agentTraceToTrace`, `traceToAgentTrace` |
| `production-agent-testing-kit/report` | Dashboards, JUnit XML & CI summaries | `buildSuiteReport`, `renderReportHtml`, `renderJUnitXml`, `renderReportJson`, `renderMarkdownSummary` |
| `production-agent-testing-kit/judge` | LLM replay, cached rubric judge & κ calibration | `LlmCassette`, `CachedRubricJudge`, `calibrateJudge`, `createFetchJudgeTransport`, `estimateLlmCostUsd` |

---

## Top 15 Exports You Actually Need

### 1. Contracts & Trajectory Assertions (`/schemas`, `/harness`)
1. **`Trace` & `TestCase`** *(types)* — Separating *what the agent did* (`Trace` raw ordered facts) from *what you plan to check* (`TestCase` inputs, faults, limits, and expectations).
2. **`TraceRecorder`** — Wraps tools (`wrapTool`) and records ordered `user_turn`, `model_turn`, `tool_call`, and `guardrail` events with automatic retry lineage (`attempt`, `retryOf`) and empty-payload classification.
3. **`evaluateTraceAssertions(trace, assertions, { claimsSuccess })`** — Evaluates declarative `TraceAssertion[]` (`subsequence`, `no_silent_empty_success`, `read_back_before_retry`, `idempotency_key_present`, `max_steps`, `finish_reason_not`, `no_guardrail_trips`) and returns human-readable problem strings (`[]` = pass).
4. **`validateTrace` & `validateTestCase`** — Catches broken instrumentation (missing write idempotency keys, unreachable Wilson gates, self-grading rubrics) before a test ever runs.

### 2. Fault Injection & System-State Verification (`/faults`)
5. **`FaultInjector` / `withFaults(tools, faults)`** — Deterministically injects `empty_result`, `timeout_after_commit`, `fail_before_commit`, `rate_limited`, `expired_credential`, `malformed_result`, or `crash_after_call` on the Nth call, and flags `.unfired()` faults so tests never pass vacuously.
6. **`withHarnessIdempotency` & `deriveIdempotencyKey`** — Issues deterministic intent-scoped idempotency keys from the harness (never trusting the LLM to invent keys).
7. **`FakeRecordStore` & `SideEffectLedger`** — In-memory DB + off-DB side-effect counter (emails, webhooks, charges) for $0 deterministic integration tests.
8. **`checkStateExpectation(before, after, expected, ledger)`** — Verifies exact created/changed/deleted records and side-effect counts rather than trusting what the agent *said* it did.

### 3. Statistical Gates & Sampling (`/stats`, `/compare`)
9. **`wilson(passes, runs)`** — 95% Wilson score confidence interval (`{ rate, low, high }`) for small sample sizes (`1/1` -> `low: 0.207`; `4/5` -> `low: 0.376`).
10. **`evaluateSequential(fn, initialRuns, maxRuns)`** — 3-or-8 sequential stopping rule: stops after 3 unanimous runs on stable tasks and expands to 8 only when results are mixed.
11. **`releaseGate(taskRuns, target)`** — Blocks a release unless the lower bound of the two-level bootstrap / pooled Wilson interval clears `target`.
12. **`comparePaired(baselineRuns, candidateRuns)`** — Paired A/B prompt/model comparison returning `'improved' | 'regressed' | 'non_inferior' | 'inconclusive'`.

### 4. Runtime Guardrails, PII Flywheel & Adapters (`/guardrails`, `/pipeline`, `/adapters`)
13. **`RunBudget.start(limits, opts)`** — Enforces hard runtime ceilings (`maxSteps`, `maxCostUsd` reserved worst-case *before* each model call, `maxMs`, `maxRetriesPerTool`, `maxIdenticalCalls`).
14. **`redactTrace`, `draftCaseFromTrace`, `expandFromSeed` & `promoteCase` (`promote`)** — Replaces PII/secrets with consistent pseudonyms (`<EMAIL_1>`), turns production failures or vetted seeds into `quarantined` `TestCase` drafts, and blocks promotion until human review, assertions, and `scanValueForPii` pass.
15. **`agentTraceToTrace`, `traceToAgentTrace` & `runMutationSuite`** — Bidirectional v1 <-> v2 converters plus mutation-testing harness (`checkToolPolicyAssertions`, `runMutationSuite`) verifying 100% mutant kill score and 0% healthy false positives.

---

## v1 -> v2 Mapping Table

| Task | v1 API (Supported) | Recommended v2 Equivalent |
|---|---|---|
| Trace data model | `AgentTrace` | `Trace` + `TraceRecorder` (`/schemas`, `/harness`) |
| Regression case schema | `RegressionTestCase` / `CuratedTestCase` | `TestCase` + `testCaseFromCsvRow` (`/schemas`) |
| Tool sequence & step ceiling | `assertFollowedTrajectory(trace, seq, { maxSteps })` | `evaluateTraceAssertions` (`subsequence` + `max_steps`) |
| HTTP 200 empty-payload check | `assertNoSilentEmptySuccess(trace, tools)` | `evaluateTraceAssertions` (`no_silent_empty_success` + `ctx.claimsSuccess`) |
| Safe timeout retry check | `assertReadBackAfterWrite` + `assertWriteIdempotency` | `evaluateTraceAssertions` (`read_back_before_retry` + `idempotency_key_present`) |
| Token exhaustion check | `assertNoEmptyFinishReason(trace)` | `evaluateTraceAssertions` (`finish_reason_not: ['length']`) + `summarizeTrace` |
| Fault stubs | `createTimeoutAfterWriteStub`, `createEmpty200Stub` | `FaultInjector` / `withFaults` (`timeout_after_commit`, `empty_result`, etc.) |
| Single-task confidence interval | `wilsonScoreInterval(k, n, 0.95)` | `wilson(k, n)` (`/stats` — identical math) |
| Suite release gate & A/B check | `evaluateMultiRun`, `assertNoRegression` | `releaseGate(taskRuns, target)`, `comparePaired(a, b)` (`/compare`) |
| Secret scrubbing & failure capture | `scrubSecrets`, `captureAgentFailure` | `redactTrace`, `scanForPii`, `draftCaseFromTrace`, `promote` (`/pipeline`) |

---

## Reporting & Split PR / Nightly CI Integration

- **Multi-format Reporting (`/report` & `npm run report`):** Pass per-case run outcomes (with optional `Trace` and `BudgetReport` samples) plus optional `baseline` `TaskRuns` to `buildSuiteReport({ suiteName, mode, target, cases, baseline })`, then render:
  - `renderReportHtml(report, { calculatorUrl })` -> `reports/eval-report.html` (zero-CDN executive/QA dashboard linked to `tools/wilson-calculator.html`)
  - `renderReportJson(report)` -> `reports/eval-report.json`
  - `renderJUnitXml(report)` -> `reports/eval-report.xml`
  - `renderMarkdownSummary(report)` -> `reports/eval-summary.md` (and `$GITHUB_STEP_SUMMARY`)
- **PII & Golden Drift Gates (`npm run check:pii`, `npm run golden:sync`, `npm run check:golden`):** `check:pii` scans `test_cases/` (and `cassettes/`) via `scanForPii` / `scanValueForPii`; `golden:sync` regenerates `test_cases/golden_cases.md` from single-source `test_cases/golden_cases.csv` (44+ `promoted` and `quarantined` cases), and `check:golden` enforces byte-for-byte parity in CI while `run-report` gates `releaseGate` strictly on `promoted` cases.
- **LLM Call Replay & Cached Rubric Judge (`/judge` & `npm run check:judge`):** `LlmCassette` hashes `(model, system, messages, tools, temperature)` with automatic PII redaction before disk save; `CachedRubricJudge` grades `OutputAssertion` (`kind: "rubric"`) via `evaluateTestCase` / `evaluateTestCaseAsync` while blocking self-grading models; and `calibrateJudge` enforces `cohensKappa >= 0.60` against `cassettes/judge_calibration.dataset.json` (32 human-labeled examples).
- **GitHub Actions (`.github/workflows/agent-evals.yml`):** Splits `$0` deterministic checks (`pr-gate` via `npm run ci:pr` steps) from scheduled multi-run statistical drift checks (`nightly-eval` via `npm run ci:nightly`). Copy `starter-kit/.github/workflows/agent-evals.yml` to `<repo-root>/.github/workflows/agent-evals.yml` in a monorepo (paths use `working-directory: starter-kit` and `starter-kit/reports/`), or strip the `starter-kit/` prefix if `starter-kit/` is your standalone repository root.
