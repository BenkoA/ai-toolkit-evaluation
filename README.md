# ai-toolkit-evaluation

**Production Agent Testing Kit** — TypeScript trajectory evaluation harness, deterministic fault injector, runtime budget guardrails, and statistical CI release gates for multi-step tool-calling AI agents.

**No API keys, cloud accounts, or LLM-as-a-judge bills required to run local and PR checks.**

---

## Quickstart (Node 22.18+)

```bash
cd starter-kit
npm install
npm run example    # 60-second demo (0 API keys)
npm run tutorial   # 3-lesson interactive Vitest tutorial
npm run ci:pr      # Full deterministic PR gate (typecheck, build, PII, golden, tests, report)
```

---

## Repository Layout

| Path | Description |
|---|---|
| [`starter-kit/`](./starter-kit/) | Published `production-agent-testing-kit` TypeScript package, CLI (`agent-eval`), tests, examples, and CI scripts |
| [`.github/workflows/agent-evals.yml`](./.github/workflows/agent-evals.yml) | Active split PR (`$0` deterministic) & nightly (multi-run statistical) GitHub Actions workflow |
| [`docs/`](./docs/) | Research reports, playbooks, checklists, and planning references |

---

## Key Docs & Tools

- **[Starter Kit README](./starter-kit/README.md)** — Quickstart, 5-minute first test, `--config` CI integration, and environment variables
- **[API Decision Guide](./starter-kit/docs/API_GUIDE.md)** — Start Here in 3 Imports, all 17 subpath exports, Top 15 exports, CSV bridge, and v1 → v2 mapping
- **[Operations Guide](./starter-kit/docs/OPERATIONS.md)** — Mutation suite, Dual-QA judge calibration, golden catalog, and full NPM scripts reference
- **[3-Lesson Tutorial](./starter-kit/examples/tutorial/README.md)** — Hands-on Vitest lessons for developers, QA, and engineering managers
- **[Wilson Score Calculator](./starter-kit/tools/wilson-calculator.html)** — Zero-dependency browser calculator for planning run counts and CI gates
- **[Contributing](./CONTRIBUTING.md)** — Local setup, validation commands, and PR checklist

---

## License

[MIT](./LICENSE)
