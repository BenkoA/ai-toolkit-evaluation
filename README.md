# ai-toolkit-evaluation

**Production Agent Testing Kit** — MIT-licensed, zero-backend TypeScript trajectory evaluation harness, deterministic fault injector (`timeout_after_commit`, `empty_result`, `concurrent_modification`), runtime progress-delta budget guardrails, cassette refresh diffing, per-gate mutant kill-rate regression gates, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local and PR checks.**

> **Prerequisite:** Trajectory assertions require harness-side trajectory logging (`TraceRecorder`, or the OTel / Vercel AI SDK / MCP / Agents SDK / LangChain wrappers) so every `user_turn`, `model_turn`, `tool_call`, `guardrail`, and `contextTrimmed` flag is captured deterministically.

![Evaluation Suite HTML Report](./docs/assets/eval-report.png)

---

## Install & Quickstart

### In an existing TypeScript / Vitest project

```bash
npm install -D production-agent-testing-kit vitest
npx --no-install agent-eval init --level=1   # Day 1 deterministic tests + PR workflow
# or --level=2 (fault recovery + Wilson gate + canary.eval.test.ts + eval.config.ts)
# or --level=3 (rubric judge + RunBudget + .githooks/pre-commit + nightly schedule)
npx vitest run evals/
```

> **Node.js compatibility:** Compiled library imports (`dist/*.js`) require **Node >=20.19.0**. Native TypeScript `eval.config.ts` loading and repo scripts require **Node >=22.18.0** (or use `eval.config.mjs` / `npx tsx`).

### From this repository (60-second demo)

```bash
cd starter-kit
npm install
npm run example    # 60-second refund-agent demo (0 API keys)
npm run tutorial   # 3-lesson interactive Vitest tutorial
npm run ci:pr      # Full deterministic PR gate (typecheck, build, PII, golden, tests, report)
```

---

## When to Use This vs. Other Eval Tools

This kit is **not** a hosted observability platform — it complements OpenTelemetry, Langfuse, and LangSmith by giving engineering teams a local, deterministic merge gate inside Git/CI. It works best as a **3-tier eval pyramid** (assuming harness-side trajectory logging via `TraceRecorder`, OTel, Vercel AI SDK, or MCP wrappers):

1. **Tier 1 — `$0` Deterministic PR Blockers (`N=1`):** Trajectory invariants, fault recovery (`timeout_after_commit`, `200 OK []`, `concurrent_modification`), anti-vacuous guards, `no_placeholder_args`, `served_model_matches`, secret/entropy scanning, and a hand-written never-recorded canary suite — **paired with ≥1 minimized/anonymized real failure trace** per gate.
2. **Tier 2 — Flakiness Detector (`N=3–5`):** Multi-run sanity check that catches brittle prompts and high-variance paths (not statistical proof).
3. **Tier 3 — Statistical Release Gates (`N=20–35+`):** Two-level bootstrap / Wilson lower-bound gating (`35/35` -> 90.1% lower bound), paired A/B comparisons, judge stability + logprob margins, and per-gate mutant kill-rate regression checks.

| Tool | Sweet Spot | Runtime / Stack | `$0` Fault Injection (`timeout_after_commit`, `200 OK []`, `concurrent_modification`) | Built-in Wilson / McNemar / `pass^k` Gating | Needs Hosted Backend? |
|---|---|---|---|---|---|
| **`production-agent-testing-kit`** | Multi-step tool-calling CI merge gates | TypeScript / Vitest (`zod`-only) | **Built-in (`FaultInjector`)** | **Built-in (`releaseGate`, `comparePaired`)** | **No** (100% local / Git) |
| **Promptfoo** | Prompt red-teaming & matrix testing | Node / YAML CLI | Custom provider hooks | Basic pass thresholds | Optional |
| **Braintrust / LangSmith** | Tracing, datasets & collaborative eval UI | Hosted SaaS + SDKs | Custom app instrumentation | Experiment comparisons | Yes (core workflow) |
| **DeepEval / Ragas** | Python LLM & RAG metric suites | Python (`pytest`) | Custom mocks | Metric thresholds | Optional |
| **Inspect AI** | Frontier-model research & agent benchmarks | Python CLI | Custom task sandboxes | Research scoring | No |

### Key Capabilities

- **Trajectory & Contract Guards:** `no_silent_empty_success`, `read_back_before_retry`, `idempotency_key_present`, `no_placeholder_args`, `served_model_matches` (incl. `contextTrimmed`), `finish_reason_not`, plus anti-vacuous guards on `validateSuite([])`, `evaluateTestCase` / `evaluateTestCaseAsync`, and `check-pii --strict`.
- **Fault Injection & State Diffs:** `empty_result`, `timeout_after_commit`, `fail_before_commit`, `rate_limited`, `expired_credential`, `malformed_result`, `crash_after_call`, and `concurrent_modification` (with `FakeRecordStore.updateIfVersion`).
- **Cassette Hygiene & Secret Scanning:** `diffCassettes` + `verifyCassetteRefreshWithMutants` + `agent-eval cassette-diff`, hand-written never-recorded `evals/canary.eval.test.ts`, `.githooks/pre-commit`, and entropy-based `GENERIC_SECRET` detection (`shannonEntropy` / `isLikelySecretToken`).
- **Mutation & Judge Stability Gates:** Per-gate kill-rate tracking (`byGate`, `compareMutationKillRates`, `blockOnKillRateDrop`) and judge stability + OpenAI logprob margin checks (`agent-eval bias-check --stability`, falling back cleanly to repeated runs for providers without logprobs like Anthropic).
- **Protected Eval Files in CI:** GitHub composite Action inputs `protect-eval-files`, `protected-eval-paths`, and `eval-approval-label` block silent PR edits to evals, test cases, or cassettes without approval.

---

## Repository Layout

| Path | Description |
|---|---|
| [`starter-kit/`](./starter-kit/) | MIT-licensed `production-agent-testing-kit` npm package, CLI (`agent-eval`), tests, examples (`tutorial`, `refund-agent`, `rag-support-agent`), and CI scripts |
| [`action/`](./action/) | Reusable GitHub composite Action (`action/action.yml`) for Level 1 Vitest and Level 2/3 statistical PR/nightly gates |
| [`.github/workflows/agent-evals.yml`](./.github/workflows/agent-evals.yml) | Active split PR (`$0` deterministic) & nightly (multi-run statistical) GitHub Actions workflow |
| [`docs/`](./docs/) | Research reports, playbooks, interactive Wilson calculator, pre-flight checklist, roadmap, and screenshots (`docs/assets/`) |

---

## Key Docs & Tools

- **[Starter Kit README](./starter-kit/README.md)** — Install, 5-minute first test, `--config` CI integration, and environment variables
- **[API Decision Guide](./starter-kit/docs/API_GUIDE.md)** — Start Here in 3 Imports, all 7 subpath exports, Top 15 exports, and CSV bridge
- **[Operations Guide](./starter-kit/docs/OPERATIONS.md)** — Mutation suite, Dual-QA judge calibration, golden catalog, and full NPM scripts reference
- **[3-Lesson Tutorial](./starter-kit/examples/tutorial/README.md)** — Hands-on Vitest lessons for developers, QA, and engineering managers
- **[RAG Knowledge Assistant Example](./starter-kit/examples/rag-support-agent/README.md)** — Non-ecommerce citation grounding, numeric faithfulness, and abstention evals
- **[Wilson Score Calculator](./starter-kit/tools/wilson-calculator.html)** — Zero-dependency browser calculator for planning run counts and CI gates
- **[Contributing](./CONTRIBUTING.md)** — Local setup, validation commands, and PR checklist

---

## License

[MIT](./LICENSE)
