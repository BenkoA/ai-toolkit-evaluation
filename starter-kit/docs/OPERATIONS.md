# Operations Guide — Mutations, Dual-QA Calibration, Golden Catalog & Scripts

Deep-dive operational playbooks for running `production-agent-testing-kit` in team CI pipelines. For quickstart and API selection, see [`README.md`](../README.md) and [`API_GUIDE.md`](./API_GUIDE.md).

---

## Broken-Agent Mutation Suite ("Test the Tests")

- **Author-Coupled Synthetic Catalog:** [`examples/refund-agent/mutations.ts`](../examples/refund-agent/mutations.ts) + `runMutationSuite` verify a `6/6` kill score on author-designed refund failure modes.
- **Frozen External Mutant Templates:** [`test_cases/mutations/external_broken_agents.frozen.json`](https://github.com/BenkoA/ai-toolkit-evaluation/blob/main/starter-kit/test_cases/mutations/external_broken_agents.frozen.json) ships with 10 author-coupled `placeholder_template` records (`tmpl_*`), explicitly reported separately from independent external evidence.
- **Honest Provenance Separation:** By default, the `production_incident` and `frozen_external_model` buckets contain **0 real external mutants** so CI reports never conflate author-written templates with independent generalization evidence.

### Adding Real External Mutants

1. **Real Production Incidents (`provenance: "production_incident"`):**
   - Redact a failing production `Trace` via `redactTrace` + `draftCaseFromTrace`.
   - Verify `scanValueForPii(...)` returns `[]`.
   - Append a `FrozenExternalMutantRecord` with `provenance: "production_incident"`, real ticket `sourceRef`, and `capturedAt` to `test_cases/mutations/external_broken_agents.frozen.json`.
   - Recompute `contentIntegritySha256` via `computeFrozenMutantsHash(file.mutants)`.
2. **Frozen Non-Gemini External Model Batch (`provenance: "frozen_external_model"`):**
   - Run the reference toolset against a **different** provider/model (e.g. `createToolLoopAgent({ spec: createReferenceAgentSpec({ provider: "openai", model: "gpt-4.1-mini" }), mode: "passthrough" })` or Anthropic `claude-haiku-4-5` with `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`).
   - Capture genuine failure traces (`mutantTrace`) paired with verified `healthyTrace` runs.
   - Stamp each record with `provenance: "frozen_external_model"` and freeze the file hash with `computeFrozenMutantsHash` (`verifyFrozenMutantIntegrity` blocks silent tampering in CI).

> **Note:** Do not hand-edit `mutants` inside `external_broken_agents.frozen.json` without recomputing `contentIntegritySha256`, or `verifyFrozenMutantIntegrity` will fail CI.

---

## Dual-QA Rubric Judge Calibration & Recording

- **Reference Recording Store:** `LlmCassette` and `AgentRecordingStore` record and replay model turns by SHA-256 `(model, prompt, tools, caseInput)` with automatic PII redaction. Default reference recordings live at `cassettes/reference_agent.recordings.json` using `gemini-2.5-pro` (distinct from the cheap judge model `gemini-2.5-flash` and strong judge model `claude-sonnet-4-5` to enforce self-grading independence).
- **Prepare Annotation Queue:** `npm run qa:prepare` samples 50 recorded outputs into `cassettes/qa_labelling_queue.json` and `reports/qa-labelling.html` (generated locally/in CI) for blind review by two independent human QAs.
- **Export Labels & Verify κ:** Have QA1 and QA2 export `cassettes/qa_labels_qa1.json` and `cassettes/qa_labels_qa2.json`, then run `npm run check:judge` (pass `--require-human-labels` to enforce in release gates).
- **Honest Pending State:** Until both human label files exist, `npm run check:judge` reports `PENDING_HUMAN_LABELS` and never invents synthetic Cohen's κ numbers.

---

## Single-Source Golden Catalog & PII Gate

- **Golden Catalog (`npm run golden:sync` / `npm run check:golden`):** [`test_cases/golden_cases.csv`](https://github.com/BenkoA/ai-toolkit-evaluation/blob/main/starter-kit/test_cases/golden_cases.csv) stores 44 PII-clean failure cases (`promoted` gate-active cases + `quarantined` seed variants from `expandFromSeed` / `promoteCase`), auto-generating [`test_cases/golden_cases.md`](https://github.com/BenkoA/ai-toolkit-evaluation/blob/main/starter-kit/test_cases/golden_cases.md) with byte-for-byte CI drift detection. `run-report` gates `releaseGate` strictly on `promoted` cases.
- **PII & Secret Fixture Gate (`npm run check:pii`):** Scans `test_cases/` (and `cassettes/` if present) via `scanForPii` / `scanValueForPii` so unredacted emails, cards, phones, or API secrets never land in git.

---

## Complete NPM Scripts Reference

| Script | Description |
|---|---|
| `npm run example` | Run the 5-scenario Refund Support Agent evaluation table (`0` API keys) |
| `npm run tutorial` | Run the 3 graded interactive Vitest tutorial lessons |
| `npm test` | Run the full Vitest regression + tutorial suite (`vitest.config.ts`) |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run typecheck` | Strict TypeScript check across `src/`, `examples/`, `scripts/`, and `tests/` |
| `npm run build` | Compile `dist/` ESM + `.d.ts` declarations and mark `dist/cli.js` executable |
| `npm run report` | Generate HTML, JSON, JUnit XML, and Markdown eval reports in `reports/` (supports `--mode=pr|nightly`, `--config=<path>`, `--baseline=<json>`, `--pr-diff-out=<md>`, `--enforce-gate`) |
| `npm run record` | Inspect recording status (`--status`), seed simulated bootstrap traces (`--seed-simulated`), or record live `gemini-2.5-pro` runs (`--live`) |
| `npm run qa:prepare` | Sample 50 recorded outputs into `cassettes/qa_labelling_queue.json` and `reports/qa-labelling.html` for Dual-QA blind annotation |
| `npm run golden:sync` | Validate `test_cases/golden_cases.csv` and regenerate `test_cases/golden_cases.md` |
| `npm run check:golden` | Verify `golden_cases.csv` and `golden_cases.md` are byte-for-byte in sync |
| `npm run check:pii` | Scan `test_cases/` (and `cassettes/`) for unredacted PII or secrets |
| `npm run check:judge` | Check Dual-QA human ceiling & judge Cohen's κ calibration (`--require-human-labels` to enforce) |
| `npm run ci:pr` | Full `$0` deterministic PR pipeline (`typecheck` + `build` + `check:pii` + `check:golden` + `check:judge` + `test` + `report --mode=pr`) |
| `npm run ci:nightly` | Multi-run sequential nightly gate (`--mode=nightly --enforce-gate`) |

---

## 3-Level Rollout Ladder (`agent-eval init --level=1|2|3`)

Bridge from `$0` deterministic trajectory checks to full nightly statistical gating in three staged levels:

1. **Level 1 — Day 1 (`npx agent-eval init --level=1`):** Scaffolds 3 deterministic trajectory tests (`evals/agent.eval.test.ts`), `test_cases/golden_cases.csv`, and a ~15-line `.github/workflows/agent-evals.yml` powered by the composite action `BenkoA/ai-toolkit-evaluation/action@v1` (`mode: pr`). PR diffs use a regression-first layout (**Top 3 Regressions vs Baseline** at the top, full per-case table tucked in `<details>`).
2. **Level 2 — Week 2 (`npx agent-eval init --level=2`):** Adds `evals/fault-recovery.eval.test.ts` (fault injection + Wilson 95% CI `releaseGate` + deterministic `LlmCassette` replay) and `eval.config.ts`. Running `npx agent-eval report --config=eval.config.ts --enforce-gate` also emits `reports/trend-dashboard.html` (inline SVG Wilson CI trend + flaky-case leaderboard) alongside `eval-report.html`.
3. **Level 3 — Month 1 (`npx agent-eval init --level=3`):** Adds `evals/nightly-live.eval.test.ts` (`CachedRubricJudge` + `RunBudget` spend cap) and a nightly cron schedule (`0 6 * * *`) in `.github/workflows/agent-evals.yml`. Complete 1 Dual-QA calibration pass (`npm run qa:prepare` -> `reports/qa-labelling.html` -> `npx agent-eval check-judge --require-human-labels`) and enable `--require-real-evidence` on release branches.

### Machine-Readable Schemas & Telemetry Export

- **JSON Schema Export:** Run `npx agent-eval schema [eval-report|test-case|trace]` to emit Draft 2020-12 JSON Schemas for downstream CI validators, BI pipelines, or typed consumers.
- **OTel & Langfuse Export:** Use `exportSuiteReportToOtel(report)` / `pushOtelReport(payload, opts)` (OTLP spans + gauge metrics) or `exportSuiteReportToLangfuse(report)` / `pushLangfuseReport(payload, opts)` (Langfuse ingestion batch trace + score events) from `production-agent-testing-kit/ci` or `production-agent-testing-kit/integrations`.
