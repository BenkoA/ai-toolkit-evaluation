# Changelog

All notable changes to `production-agent-testing-kit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-22

### Added
- **v2 Trajectory Evaluation Harness:** `Trace`, `TestCase`, `TraceRecorder`, `evaluateTraceAssertions`, `evaluateOutputAssertions`, `evaluateTestCase`, and `validateTrace`/`validateTestCase` schemas with zero extra runtime dependencies beyond `zod`.
- **Deterministic Fault Injection & State Verification:** `FaultInjector`, `withFaults`, `FakeRecordStore`, `SideEffectLedger`, `withHarnessIdempotency`, and `checkStateExpectation`.
- **Runtime Budget Guardrails:** `RunBudget`, `InMemorySpendLedger`, `BudgetExceeded`, and `worstCaseCostUsd`.
- **Statistical Release Gates & A/B Comparison:** `wilson`, `evaluateSequential` (3-or-8 stopping), `releaseGate`, `comparePaired`, `mcnemarExact`, and `triage`.
- **PII Scrubbing & Failure Flywheel:** `redactTrace`, `scanForPii`, `draftCaseFromTrace`, `expandFromSeed`, `promoteCase`, and `testCaseFromCuratedCase` / `testCaseFromAnyCsvRow` CSV schema bridges.
- **LLM Replay, Rubric Judge & Calibration:** `LlmCassette`, `CachedRubricJudge`, `calibrateJudge`, `checkJudgeVerbosityBias`, and Dual-QA annotation queue (`qa:prepare` / `check:judge`).
- **Framework Wrappers, RAG Assertions & Multi-Turn Simulator:** Vercel AI SDK, MCP client, and OpenAI Agents SDK / LangGraph wrappers; RAG citation/grounding checks; scripted and LLM-driven user personas.
- **Multi-Format Reporting, PR Diffs & CLI:** HTML/JSON/JUnit XML/Markdown suite reports, `--config=<path>` custom suite hook (`EvalReportConfig`), `compareReports` PR diffs, and zero-config `agent-eval` CLI (`init`, `import-trace`, `bias-check`).
- **CI Workflows, Interactive Tools & Tutorials:** Split PR/nightly GitHub Actions workflow, standalone `wilson-calculator.html`, 5-scenario refund agent demo, and 3-lesson Vitest tutorial.
- **100% Backward-Compatible v1 Layer:** Legacy v1 APIs preserved unchanged and marked with `@deprecated` JSDoc pointing to v2 equivalents.
