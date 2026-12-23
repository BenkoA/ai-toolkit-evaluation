# Production Agent Testing Kit (TypeScript)

Zero-bloat TypeScript trajectory harness, deterministic fault injector, runtime budget guardrails, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local checks.** Requires **Node 22.18+**.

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

Sample output (`< 1.5s` on Node 22.18+):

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

Create a Vitest test using `FaultInjector` + `TraceRecorder` + `evaluateTraceAssertions` (or run `npx agent-eval init` inside an external project to scaffold one automatically):

```ts
import { expect, test } from 'vitest';
import {
  FaultInjector,
  TraceRecorder,
  evaluateTraceAssertions,
  type TraceAssertion,
} from 'production-agent-testing-kit';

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
  expect(faultBox.unfired()).toEqual([]);
});
```

---

## 3-Level Adoption Ladder (`agent-eval init --level=1|2|3`)

Roll out agent testing incrementally without boiling the ocean:

| Level | Timeline | Command | What It Scaffolds |
|---|---|---|---|
| **Level 1** | **Day 1** | `npx agent-eval init --level=1` | 3 deterministic trajectory tests (`evals/agent.eval.test.ts`), `test_cases/golden_cases.csv`, and a minimal ~15-line `.github/workflows/agent-evals.yml` using `BenkoA/ai-toolkit-evaluation/action@v1` (`mode: pr`) |
| **Level 2** | **Week 2** | `npx agent-eval init --level=2` | Level 1 + `evals/fault-recovery.eval.test.ts` (fault injection, Wilson 95% CI gate, deterministic `LlmCassette` replay) + `eval.config.ts` |
| **Level 3** | **Month 1** | `npx agent-eval init --level=3` | Level 2 + `evals/nightly-live.eval.test.ts` (calibrated `CachedRubricJudge` + `RunBudget` spend cap) + scheduled nightly CI trigger |

### Minimal GitHub Actions Setup (~10 Lines)

```yaml
name: Agent Evals
on: [pull_request, workflow_dispatch]
permissions:
  contents: read
  pull-requests: write
jobs:
  eval:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: BenkoA/ai-toolkit-evaluation/action@v1
        with:
          mode: pr
          config: eval.config.ts
```

---

## Evaluate Your Own Agent in CI (`--config` & Env Vars)

Point the report runner at your own suite without modifying `scripts/run-report.ts` using [`eval.config.example.ts`](./eval.config.example.ts):

```bash
npm run report -- --mode=pr --config=./eval.config.ts
```

Report artifacts written to `reports/`:
- `eval-report.html` & `trend-dashboard.html` (standalone zero-CDN Wilson CI sparkline & flaky-case leaderboard when history is saved)
- `eval-report.json`, `eval-report.xml` (JUnit), `eval-summary.md`
- `pr-diff.md` (when `--baseline=<json>` is passed): regression-first sticky PR comment showing **Top 3 Regressions vs Baseline** above a collapsed `<details>` full per-case comparison table.

Machine-readable JSON Schemas & observability exporters:
- `npx agent-eval schema [eval-report|test-case|trace]` prints Draft 2020-12 JSON Schema to stdout.
- `exportSuiteReportToOtel(report)` and `exportSuiteReportToLangfuse(report)` export suite/case metrics and scores to OTLP and Langfuse ingestion batches.

Local/PR checks require **zero** API keys. For live recording or nightly rubric judging, copy [`.env.example`](./.env.example) and set only the provider key(s) you use:

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | Live Gemini agent recording (`gemini-2.5-pro`) & cheap rubric judge (`gemini-2.5-flash`) |
| `OPENAI_API_KEY` | Optional OpenAI agent/external mutant recording & rubric judge |
| `ANTHROPIC_API_KEY` | Optional Anthropic strong judge (`claude-sonnet-4-5`) & external mutant recording |

---

## 3-Lesson Interactive Tutorial

Run the graded 3-lesson Vitest tutorial for developers, QA, and engineering managers ([`examples/tutorial/README.md`](./examples/tutorial/README.md)):

```bash
npm run tutorial
```

1. **[Lesson 01 — Silent HTTP 200 Empty-Payload Failure](./examples/tutorial/01-silent-empty-200.test.ts):** Catches hallucinated confirmation on `[]` and verifies abstention.
2. **[Lesson 02 — Duplicate Write After Client Timeout](./examples/tutorial/02-duplicate-write-after-timeout.test.ts):** Injects `timeout_after_commit` to prove blind retries double-refund while read-back + harness idempotency creates exactly 1.
3. **[Lesson 03 — Multi-Run Wilson Lower Bounds & Release Gates](./examples/tutorial/03-multi-run-wilson-gate.test.ts):** Shows why `4/5` (`80%` raw, `~38%` Wilson lower bound) fails `releaseGate`, and how `evaluateSequential` cuts stable-case runs by 62.5%.

---

## Zero-Config CLI & Split PR / Nightly CI

- **`npx agent-eval init [--dir=.] [--force]`** — Scaffold starter Vitest eval, `golden_cases.csv`, and GitHub Actions workflow.
- **`npx agent-eval report --config=<path> [--enforce-gate] [--require-real-evidence]`** — Run a custom `EvalReportConfig` suite and write self-contained HTML, `wilson-calculator.html`, JSON, JUnit XML, and Markdown reports.
- **`npx agent-eval check-pii [dirs...]`** — Scan fixture/cassette directories for unredacted PII or secrets.
- **`npx agent-eval check-golden [--csv=...]`** — Validate golden CSV rows and verify zero PII leaks.
- **`npx agent-eval check-judge [--require-human-labels]`** — Verify Dual-QA human-ceiling and rubric judge Cohen's κ calibration.
- **`npx agent-eval import-trace <input.json> --format=otel|langfuse|langsmith`** — Auto-redact, validate, and draft a quarantined `TestCase`.
- **`npx agent-eval bias-check <items.json> [--max-verbosity-corr=0.35]`** — Audit LLM-as-a-Judge scores for verbosity bias.
- **GitHub Actions:** Active at [`../.github/workflows/agent-evals.yml`](../.github/workflows/agent-evals.yml) (mirrored in [`.github/workflows/agent-evals.yml`](./.github/workflows/agent-evals.yml)).
  - `pr-gate` (`$0` API cost): runs `typecheck`, `build`, `check:pii`, `check:golden`, `check:judge`, `vitest`, and `report --mode=pr`.
  - `nightly-eval` (scheduled + manual): runs `npm run ci:nightly` with `evaluateSequential` (3-or-8 stopping), `releaseGate`, and `RunBudget` caps.
  - *Standalone repo note:* Remove `working-directory: starter-kit` and the `starter-kit/` path prefix if `starter-kit/` is your repository root.

---

## Documentation & Deep Dives

- **[API Decision Guide (`docs/API_GUIDE.md`)](./docs/API_GUIDE.md)** — Start Here in 3 Imports, all 7 subpath exports, Top 15 exports, and CSV schema bridge.
- **[Operations Guide (`docs/OPERATIONS.md`)](./docs/OPERATIONS.md)** — Broken-agent mutation suite, replacing placeholder mutants, Dual-QA judge calibration, golden catalog sync, PII gate, and complete NPM scripts reference.
- **[Interactive Wilson Score Calculator (`tools/wilson-calculator.html`)](./tools/wilson-calculator.html)** — Zero-CDN browser tool to plan run counts and confidence gates with QA/PM stakeholders.
- **[Changelog (`CHANGELOG.md`)](./CHANGELOG.md)** — Release history (`v0.1.0`).
