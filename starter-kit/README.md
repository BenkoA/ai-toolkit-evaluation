# Production Agent Testing Kit (TypeScript)

Zero-bloat, MIT-licensed TypeScript trajectory harness, deterministic fault injector, runtime budget guardrails, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local checks.**
Runtime compatibility: **Node >=20.19.0** for compiled library imports; **Node >=22.18.0** for native `.ts` configs/scripts (or use `eval.config.mjs` / `npx tsx`).

![Evaluation Suite HTML Report](https://raw.githubusercontent.com/BenkoA/ai-toolkit-evaluation/main/docs/assets/eval-report.png)

---

## Install & Run in an External Project

```bash
npm install -D production-agent-testing-kit vitest
npx --no-install agent-eval init --level=1
npx vitest run evals/
```

> **Note on `npx`:** Because the npm package name is `production-agent-testing-kit` and the binary is `agent-eval`, always run `npx --no-install agent-eval ...` (after installing) or `npx -p production-agent-testing-kit agent-eval ...` — avoid bare `npx agent-eval` on an empty environment.

---

## Why Traditional Evals Miss Production Agent Bugs

Scoring final assistant text misses how tool-calling agents actually fail in production:

1. **Silent `200 OK` Empty Payloads:** A lookup tool returns `200 OK` with `[]`, APM reports 0 errors, and the LLM confidently hallucinates that an action succeeded.
2. **Ghost Duplicate Writes on Timeout:** A payment or booking mutation commits on the server, times out on the client (`status: "unknown"`), and a naive retry double-charges the user.
3. **Small-Sample Illusion (`1/1` or `4/5` Green Builds):** Passing `4/5` runs looks like `80%`, yet its 95% Wilson lower bound is **~37.6%** — letting flaky prompt changes slip past CI.
4. **Runaway Loops & Reasoning Exhaustion:** Burning token budgets in identical tool-call loops or hidden reasoning turns (`finishReason: "length"` with empty text).

---

## When to Use This vs. Promptfoo / Braintrust / LangSmith / DeepEval / Inspect AI

This kit complements hosted observability platforms (OpenTelemetry, Langfuse, LangSmith) as a **local, zero-backend CI merge gate**.

| Tool | Sweet Spot | Stack | `$0` Fault Injection (`timeout_after_commit`, `200 OK []`) | Wilson / McNemar / `pass^k` Gating | Hosted Backend Required? |
|---|---|---|---|---|---|
| **`production-agent-testing-kit`** | Tool-calling CI merge gates | TypeScript / Vitest (`zod`-only) | **Built-in (`FaultInjector`)** | **Built-in (`releaseGate`, `comparePaired`)** | **No** |
| **Promptfoo** | Prompt red-teaming & matrices | Node / YAML CLI | Custom provider hooks | Basic thresholds | Optional |
| **Braintrust / LangSmith** | Tracing, datasets & eval UI | Hosted SaaS + SDKs | Custom instrumentation | Experiment diffs | Yes (core workflow) |
| **DeepEval / Ragas** | Python LLM & RAG metrics | Python (`pytest`) | Custom mocks | Metric thresholds | Optional |
| **Inspect AI** | Research & frontier benchmarks | Python CLI | Custom sandboxes | Research scoring | No |

---

## 60-Second Repo Demo (Zero API Keys)

```bash
git clone https://github.com/BenkoA/ai-toolkit-evaluation.git
cd ai-toolkit-evaluation/starter-kit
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

Explore both bundled examples:
- **E-commerce / Write-Safety:** [`examples/refund-agent/`](./examples/refund-agent/)
- **RAG Knowledge Assistant (Non-Ecommerce):** [`examples/rag-support-agent/`](./examples/rag-support-agent/)

---

## Your First Eval Test in 5 Minutes

Create a Vitest test using `FaultInjector` + `TraceRecorder` + `evaluateTraceAssertions` (or run `npx --no-install agent-eval init --level=1` to scaffold one automatically):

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

| Level | Timeline | Command | What It Scaffolds |
|---|---|---|---|
| **Level 1** | **Day 1** | `npx --no-install agent-eval init --level=1` | 3 deterministic trajectory tests (`evals/agent.eval.test.ts`), `test_cases/golden_cases.csv`, and a minimal `.github/workflows/agent-evals.yml` running the Vitest gate via `BenkoA/ai-toolkit-evaluation/action@v1` |
| **Level 2** | **Week 2** | `npx --no-install agent-eval init --level=2` | Level 1 + `evals/fault-recovery.eval.test.ts` + Day-1 green `eval.config.ts` (3 × 6 = 18/18 runs -> 82.4% Wilson lower bound) + `push: branches: [main]` baseline caching |
| **Level 3** | **Month 1** | `npx --no-install agent-eval init --level=3` | Level 2 + `evals/nightly-live.eval.test.ts` (calibrated `CachedRubricJudge` + `RunBudget` spend cap) + scheduled nightly CI trigger |

### Minimal GitHub Actions Setup

```yaml
name: Agent Evals
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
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

*(The action installs dependencies automatically when `node_modules` is missing and supports Level 1 mode when `config` is omitted.)*

---

## Evaluate Your Own Agent in CI (`--config` & Env Vars)

Point the CLI at your own suite using [`eval.config.example.ts`](./eval.config.example.ts):

```bash
npx --no-install agent-eval report --config eval.config.ts --enforce-gate
# Both `--flag=value` and `--flag value` syntax are supported.
```

Report artifacts written to `reports/`:
- `eval-report.html` & `trend-dashboard.html` (standalone zero-CDN Wilson CI sparkline & flaky-case leaderboard when history is saved)
- `wilson-calculator.html` (linked interactively from `eval-report.html`)
- `eval-report.json`, `eval-report.xml` (JUnit), `eval-summary.md`
- `pr-diff.md` (when `--baseline=<json>` is passed): regression-first sticky PR comment showing **Top 3 Regressions vs Baseline** above a collapsed `<details>` table.

| Trend Dashboard | Wilson Calculator | Dual-QA Labelling UI |
|---|---|---|
| ![Trend Dashboard](https://raw.githubusercontent.com/BenkoA/ai-toolkit-evaluation/main/docs/assets/trend-dashboard.png) | ![Wilson Calculator](https://raw.githubusercontent.com/BenkoA/ai-toolkit-evaluation/main/docs/assets/wilson-calculator.png) | ![Dual-QA Labelling](https://raw.githubusercontent.com/BenkoA/ai-toolkit-evaluation/main/docs/assets/qa-labelling.png) |

Local/PR checks require **zero** API keys. For live recording or nightly rubric judging, copy [`.env.example`](./.env.example) and set only the provider key(s) you use:

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | Live Gemini agent recording (`gemini-2.5-pro`) & cheap rubric judge (`gemini-2.5-flash`) |
| `OPENAI_API_KEY` | Optional OpenAI agent/external mutant recording & rubric judge (keyless supported with custom `baseUrl` e.g. Ollama/vLLM) |
| `ANTHROPIC_API_KEY` | Optional Anthropic strong judge (`claude-sonnet-4-5`) & external mutant recording |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional OTLP HTTP endpoint for `pushOtelReport()` |
| `LANGFUSE_BASE_URL` / `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | Optional credentials for `pushLangfuseReport()` |

---

## 3-Lesson Interactive Tutorial

```bash
npx vitest run examples/tutorial   # or `npm run tutorial` in the monorepo
```

1. **[Lesson 01 — Silent HTTP 200 Empty-Payload Failure](./examples/tutorial/01-silent-empty-200.test.ts)**
2. **[Lesson 02 — Duplicate Write After Client Timeout](./examples/tutorial/02-duplicate-write-after-timeout.test.ts)**
3. **[Lesson 03 — Multi-Run Wilson Lower Bounds & Release Gates](./examples/tutorial/03-multi-run-wilson-gate.test.ts)**

---

## Zero-Config CLI Reference (`npx --no-install agent-eval ...`)

- **`init [--dir=.] [--level=1|2|3] [--force]`** — Scaffold starter Vitest evals, `golden_cases.csv`, optional `eval.config.ts`, and GitHub Actions workflow.
- **`schema [eval-report|test-case|trace]`** — Print machine-readable Draft 2020-12 JSON Schema to stdout.
- **`report --config <path> [--mode pr|nightly] [--out-dir reports] [--target 0.8] [--baseline <json>] [--pr-diff-out <md>] [--enforce-gate] [--require-real-evidence]`** — Run a custom `EvalReportConfig` suite and write HTML, `wilson-calculator.html`, JSON, JUnit XML, and Markdown reports.
- **`check-pii [dirs...]`** — Scan fixture/cassette directories for unredacted PII or secrets (including JWTs and PEM private keys).
- **`check-golden [--csv <path>]`** — Validate golden CSV rows and verify zero PII leaks.
- **`check-judge [--require-human-labels] [--model <id>] [--min-kappa <n>]`** — Verify Dual-QA human-ceiling and rubric judge Cohen's κ calibration.
- **`import-trace <input.json> --format otel|langfuse|langsmith`** — Auto-redact, validate, and draft a quarantined `TestCase`.
- **`bias-check <items.json> [--max-verbosity-corr 0.35]`** — Audit LLM-as-a-Judge scores for verbosity bias.
- **GitHub Actions:** Active workflow at [`.github/workflows/agent-evals.yml`](https://github.com/BenkoA/ai-toolkit-evaluation/blob/main/.github/workflows/agent-evals.yml).

---

## Documentation & Deep Dives

- **[API Decision Guide (`docs/API_GUIDE.md`)](./docs/API_GUIDE.md)** — Start Here in 3 Imports, all 7 subpath exports, Top 15 exports, and CSV schema bridge.
- **[Operations Guide (`docs/OPERATIONS.md`)](./docs/OPERATIONS.md)** — Broken-agent mutation suite, Dual-QA judge calibration, golden catalog sync, PII gate, and complete NPM scripts reference.
- **[Interactive Wilson Score Calculator (`tools/wilson-calculator.html`)](./tools/wilson-calculator.html)** — Zero-CDN browser tool to plan run counts and confidence gates with QA/PM stakeholders.
- **[Changelog (`CHANGELOG.md`)](./CHANGELOG.md)** — Release history.
