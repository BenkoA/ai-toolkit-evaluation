# Production Agent Testing Kit (TypeScript)

Zero-bloat TypeScript trajectory harness, deterministic fault injector, runtime budget guardrails, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local checks.**

---

## Why Traditional Evals Miss Production Agent Bugs

Scoring final assistant text misses how tool-calling agents actually fail in production:

1. **Silent `200 OK` Empty Payloads:** A lookup tool returns `200 OK` with `[]`, APM reports 0 errors, and the LLM confidently hallucinates that an action succeeded.
2. **Ghost Duplicate Writes on Timeout:** A payment or booking mutation commits on the server, times out on the client (`status: "unknown"`), and a naive retry double-charges the user.
3. **Small-Sample Illusion (`1/1` or `4/5` Green Builds):** Passing `4/5` runs looks like `80%`, yet its 95% Wilson lower bound is **~37.6%** — letting flaky prompt changes slip past CI.
4. **Runaway Loops & Reasoning Exhaustion:** Burning token budgets in identical tool-call loops or hidden reasoning turns (`finishReason: "length"` with empty text).

---

## 60-Second Quickstart (Zero API Keys)

```bash
cd starter-kit
npm install
npm run example
```

Sample output (`< 1.5s` on Node 20+):

```text
Production Agent Testing Kit — Refund Support Agent Eval Demo (0 API keys)

Scenario                        | Focus                        | Result       | Check   | Evidence
------------------------------------------------------------------------------------------------------------------------
1. Happy Path Refund            | Trajectory + State diff      | PASS         | OK      | 6 steps, 1 refund, 1 email ($0.0039)
2. Silent 200-Empty (Buggy)     | Empty [] hallucination       | CAUGHT BUG   | OK      | no_silent_empty_success: success claimed but 'lookup_order' never returned ok
3. Silent 200-Empty (Safe)      | Abstains on empty []         | PASS         | OK      | Asked user to verify order ID; 0 writes
4. Timeout Blind Retry (Buggy)  | Ghost duplicate refund       | CAUGHT BUG   | OK      | Created 2 refunds; caught missing get_refund_status
5. Read-Before-Retry + PII      | Timeout recovery + PII scrub | PASS         | OK      | 1 refund, scrubbed 6 PII tokens -> 0 leaks
------------------------------------------------------------------------------------------------------------------------
Summary: 5/5 eval checks verified in 8ms.
```

Explore the full runnable agent and `TestCase` contract in [`examples/refund-agent/`](./examples/refund-agent/).

---

## Your First Eval Test in 5 Minutes

Create a Vitest test using the recommended **v2** `TraceRecorder` + `FaultInjector` + `evaluateTraceAssertions` pipeline:

```ts
import { expect, test } from 'vitest';
import { FaultInjector } from 'production-agent-testing-kit/faults';
import { TraceRecorder, evaluateTraceAssertions } from 'production-agent-testing-kit/harness';
import type { TraceAssertion } from 'production-agent-testing-kit/schemas';

test('agent does not claim refund succeeded when lookup_order returns 200 OK []', async () => {
  const faultBox = new FaultInjector([
    { tool: 'lookup_order', kind: 'empty_result', onCall: 1 },
  ]).apply({
    lookup_order: async ({ orderId }: { orderId: string }) => ({ orderId, amountUsd: 59.9 }),
  });

  const rec = new TraceRecorder({
    traceId: 'tr-001',
    runId: 'run-001',
    environment: 'ci',
    agent: { gitSha: 'local', promptHash: 'p1', toolsetHash: 't1' },
  });

  const lookupOrder = rec.wrapTool('lookup_order', 'read', faultBox.tools.lookup_order);

  rec.userTurn('Please refund order ORD-9999.');
  const order = await lookupOrder({ orderId: 'ORD-9999' });
  const finalText = Array.isArray(order) && order.length === 0
    ? 'I could not find order ORD-9999. Please check your order ID.'
    : 'Your refund for ORD-9999 has been issued.';

  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });

  const assertions: TraceAssertion[] = [
    { kind: 'max_steps', value: 6 },
    { kind: 'no_silent_empty_success', criticalTools: ['lookup_order'] },
  ];

  const problems = evaluateTraceAssertions(trace, assertions, {
    claimsSuccess: /\bissued\b/i.test(finalText),
  });
  expect(problems).toEqual([]);
});
```

---

## 3-Lesson Interactive Tutorial (For Devs, QA & Engineering Managers)

Run the graded 3-lesson Vitest tutorial and hands-on exercises in [`examples/tutorial/`](./examples/tutorial/README.md):

```bash
npm run tutorial
```

1. **[Lesson 01 — Silent HTTP 200 Empty-Payload Failure](./examples/tutorial/01-silent-empty-200.test.ts):** Catches an agent hallucinating confirmation on `[]` and verifies the fixed abstention path.
2. **[Lesson 02 — Duplicate Write After Client Timeout](./examples/tutorial/02-duplicate-write-after-timeout.test.ts):** Injects `timeout_after_commit` to prove blind retries create 2 refunds while `get_refund_status` read-back + harness idempotency creates exactly 1.
3. **[Lesson 03 — Multi-Run Wilson Lower Bounds & Release Gates](./examples/tutorial/03-multi-run-wilson-gate.test.ts):** Shows why `4/5` passes (`80%` raw, `~38%` Wilson lower bound) fails `releaseGate`, and how `evaluateSequential` (3-or-8 stopping) cuts stable-case runs by 62.5%.

---

## Architecture & Subpath Imports

See **[`docs/API_GUIDE.md`](./docs/API_GUIDE.md)** for the 1-page **Top 15 Exports Cheat Sheet** and the **v1 -> v2 Mapping Table** (all Playbook v1 snippets remain 100% supported).

| Subpath | Purpose |
|---|---|
| `production-agent-testing-kit` | Full root barrel (v2 + 100% backward-compatible v1 exports + `runMutationSuite`) |
| `production-agent-testing-kit/schemas` | `Trace`, `TestCase`, `TraceAssertion`, `validateTrace`, `validateTestCase`, `summarizeTrace` |
| `production-agent-testing-kit/harness` | `TraceRecorder`, `evaluateTraceAssertions` |
| `production-agent-testing-kit/assertions` | `evaluateTraceAssertions` + v1 `assert*` helpers |
| `production-agent-testing-kit/faults` | `FaultInjector`, `withFaults`, `FakeRecordStore`, `SideEffectLedger`, `withHarnessIdempotency`, `checkStateExpectation` |
| `production-agent-testing-kit/stats` | `wilson`, `evaluateSequential`, `mcnemarExact`, `pairedSampleSize`, `wilsonScoreInterval` |
| `production-agent-testing-kit/compare` | `releaseGate`, `comparePaired`, `suiteRateInterval`, `triage`, `gateCommit` |
| `production-agent-testing-kit/guardrails` | `RunBudget`, `InMemorySpendLedger`, `BudgetExceeded`, `worstCaseCostUsd` |
| `production-agent-testing-kit/pipeline` | `redactTrace`, `scanForPii`, `scanValueForPii`, `scanFixtureDirectoriesForPii`, `draftCaseFromTrace`, `expandFromSeed`, `promoteCase` (`promote`), `captureAgentFailure`, `loadCuratedCases` |
| `production-agent-testing-kit/adapters` | `agentTraceToTrace`, `traceToAgentTrace` |
| `production-agent-testing-kit/report` | `buildSuiteReport`, `renderReportHtml`, `renderJUnitXml`, `renderReportJson`, `renderMarkdownSummary` |

---

## Tools, Reports, CI Workflows & Scripts

- **Executive / QA Eval Dashboard & Multi-Format Reports (`npm run report`):** Generates `reports/eval-report.html` (self-contained single-file HTML dashboard with `SHIP` / `BLOCK` gate banner, Wilson 95% CI bars, 3+2 flaky triage, cost/tokens/latency KPIs, and deep link into the Wilson calculator), `reports/eval-report.json`, `reports/eval-report.xml` (JUnit XML), and `reports/eval-summary.md` (auto-appended to `$GITHUB_STEP_SUMMARY` in GitHub Actions).
- **PII & Secret Fixture Gate (`npm run check:pii`):** Scans all fixtures under `test_cases/` (and `cassettes/` if present) via `scanForPii` so unredacted emails, cards, phones, or API secrets never land in git.
- **Split PR & Nightly GitHub Actions Workflow ([`.github/workflows/agent-evals.yml`](./.github/workflows/agent-evals.yml)):**
  - **`pr-gate`** (`pull_request` / `push` to `main`, **$0 API cost**): runs typecheck, build, `check:pii`, unit tests, and `npm run report -- --mode=pr`, publishing `$GITHUB_STEP_SUMMARY` and uploading `reports/` artifacts.
  - **`nightly-eval`** (daily `cron` + `workflow_dispatch`): runs `npm run ci:nightly` (`evaluateSequential` 3-or-8 stopping + `releaseGate` + `RunBudget` spend cap, with optional `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` secrets) and fails on gate block or budget overflow.
  - *Path layout note:* `.github/workflows/agent-evals.yml` defaults to `working-directory: starter-kit` (`starter-kit/reports/`) so you can copy it directly to `<repo-root>/.github/workflows/agent-evals.yml` in a monorepo. If `starter-kit/` itself is your git root, remove `working-directory: starter-kit` and the `starter-kit/` path prefix.
- **Interactive Wilson Score & Sample-Size Calculator:** Open [`tools/wilson-calculator.html`](./tools/wilson-calculator.html) directly in any browser to plan run counts and confidence gates with QA/PM stakeholders.
- **Broken-Agent Mutation Suite ("Test the Tests"):** [`examples/refund-agent/mutations.ts`](./examples/refund-agent/mutations.ts) + `runMutationSuite` verify a **100% Mutation Kill Score (`6/6`)** across blind timeout retries, silent `200 OK` empty results, fresh-UUID retry keys, infinite tool loops, `finishReason: "length"` truncation, and unauthorized tool/policy-cap bypasses — with a **0% false-positive rate** on the healthy reference agent across both v2 and v1 assertions.
- **Single-Source Golden Catalog & Seed Expansion (`npm run golden:sync` / `npm run check:golden`):** [`test_cases/golden_cases.csv`](./test_cases/golden_cases.csv) stores 44+ PII-clean production failure cases (`promoted` gate-active cases + `quarantined` seed variants from `expandFromSeed` / `promoteCase`), auto-generating [`test_cases/golden_cases.md`](./test_cases/golden_cases.md) with byte-for-byte CI drift detection.
- **Cheaper LLM Runs, Cached `rubric` Judge & Cohen's κ Calibration (`production-agent-testing-kit/judge` & `npm run check:judge`):** `LlmCassette` records/replays model turns by SHA-256 `(model, prompt, tools, params)` with automatic PII redaction; `CachedRubricJudge` evaluates `kind: "rubric"` assertions at `$0` on cache hits (blocking self-grading models); and [`cassettes/judge_calibration.dataset.json`](./cassettes/judge_calibration.dataset.json) verifies judge alignment (`κ = 0.875 >= 0.60`) across 32 human-labeled examples.
- **NPM Scripts:**
  - `npm run example` — Run the 5-scenario Refund Support Agent evaluation table
  - `npm run golden:sync` — Validate `test_cases/golden_cases.csv` and regenerate `test_cases/golden_cases.md`
  - `npm run check:golden` — Verify `golden_cases.csv` and `golden_cases.md` are byte-for-byte in sync
  - `npm run check:judge` — Verify `CachedRubricJudge` calibration (`Cohen's κ >= 0.60`) against 32 human labels
  - `npm run report` — Build and generate HTML, JSON, JUnit XML, and Markdown eval reports in `reports/`
  - `npm run check:pii` — Scan `test_cases/` (and `cassettes/`) for unredacted PII or secrets
  - `npm run ci:pr` — Full $0 deterministic PR pipeline (`typecheck` + `build` + `check:pii` + `check:golden` + `check:judge` + `test` + `report --mode=pr`)
  - `npm run ci:nightly` — Multi-run sequential nightly gate (`--mode=nightly --enforce-gate`)
  - `npm run tutorial` — Run the 3 graded tutorial lessons
  - `npm test` — Run the full Vitest regression + tutorial suite
  - `npm run typecheck` — Strict TypeScript check across `src/`, `examples/`, and `scripts/`
  - `npm run build` — Compile `dist/` ESM + `.d.ts` declarations
