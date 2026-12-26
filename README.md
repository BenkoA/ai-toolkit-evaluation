# ai-toolkit-evaluation

**Production Agent Testing Kit** — MIT-licensed, zero-backend TypeScript trajectory evaluation harness, deterministic fault injector, runtime budget guardrails, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local and PR checks.**

![Evaluation Suite HTML Report](./docs/assets/eval-report.png)

---

## Install & Quickstart

### In an existing TypeScript / Vitest project

```bash
npm install -D production-agent-testing-kit vitest
npx --no-install agent-eval init --level=1   # Day 1 deterministic tests + PR workflow
# or --level=2 (fault recovery + Wilson gate + eval.config.ts)
# or --level=3 (rubric judge + RunBudget + nightly schedule)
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

This kit is **not** a hosted observability platform — it complements OpenTelemetry, Langfuse, and LangSmith by giving engineering teams a local, deterministic merge gate inside Git/CI.

| Tool | Sweet Spot | Runtime / Stack | `$0` Fault Injection (`timeout_after_commit`, `200 OK []`) | Built-in Wilson / McNemar / `pass^k` Gating | Needs Hosted Backend? |
|---|---|---|---|---|---|
| **`production-agent-testing-kit`** | Multi-step tool-calling CI merge gates | TypeScript / Vitest (`zod`-only) | **Built-in (`FaultInjector`)** | **Built-in (`releaseGate`, `comparePaired`)** | **No** (100% local / Git) |
| **Promptfoo** | Prompt red-teaming & matrix testing | Node / YAML CLI | Custom provider hooks | Basic pass thresholds | Optional |
| **Braintrust / LangSmith** | Tracing, datasets & collaborative eval UI | Hosted SaaS + SDKs | Custom app instrumentation | Experiment comparisons | Yes (core workflow) |
| **DeepEval / Ragas** | Python LLM & RAG metric suites | Python (`pytest`) | Custom mocks | Metric thresholds | Optional |
| **Inspect AI** | Frontier-model research & agent benchmarks | Python CLI | Custom task sandboxes | Research scoring | No |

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
