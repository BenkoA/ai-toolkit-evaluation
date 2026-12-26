# Changelog

All notable changes to `production-agent-testing-kit` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-22

### Added
- **Trajectory Evaluation Harness:** `Trace`, `TestCase`, `TraceRecorder`, `evaluateTraceAssertions`, `evaluateOutputAssertions`, `evaluateTestCase`, `evaluateTestCaseAsync`, and `validateTrace`/`validateTestCase` schemas with zero extra runtime dependencies beyond `zod`.
- **Deterministic Fault Injection & State Verification:** `FaultInjector`, `withFaults`, `FakeRecordStore`, `SideEffectLedger`, `withHarnessIdempotency`, and `checkStateExpectation`.
- **Runtime Budget Guardrails:** `RunBudget`, `InMemorySpendLedger`, `BudgetExceeded`, and `worstCaseCostUsd`.
- **Statistical Release Gates & A/B Comparison:** `wilson`, `evaluateSequential` (3-or-8 stopping), `evaluateMultiRun`, `releaseGate`, `comparePaired`, `mcnemarExact`, and `triage`.
- **PII Scrubbing & Failure Flywheel:** `redactTrace`, `scanForPii` (including JWT & PEM private keys), `draftCaseFromTrace`, `expandFromSeed`, `promoteCase`, and `testCaseFromCuratedCase` / `testCaseFromAnyCsvRow` CSV schema bridges.
- **LLM Replay, Rubric Judge & Calibration:** `LlmCassette`, `CachedRubricJudge`, `calibrateJudge`, `checkJudgeVerbosityBias`, resilient HTTP retry/timeout transports, keyless local OpenAI-compatible `baseUrl` support, reasoning-model parameter handling, and Dual-QA annotation queue (`qa:prepare` / `check-judge`).
- **Framework Wrappers, RAG Assertions & Multi-Turn Simulator:** Vercel AI SDK, MCP client, generic `createAgentSdkHooks`, typed `createOpenAiAgentsRunHooks` and `createLangChainCallbackHandler` adapters, `getUnfiredFaults`, RAG citation/grounding checks, and scripted/LLM-driven user personas.
- **Observability Importers & Exporters:** `fromOtelTrace`, `fromLangfuseTrace`, `fromLangSmithRun`, `exportSuiteReportToOtel`, `exportSuiteReportToLangfuse`, `pushOtelReport`, and `pushLangfuseReport`.
- **Multi-Format Reporting, PR Diffs, Action & CLI:** HTML/JSON/JUnit XML/Markdown suite reports, `trend-dashboard.html`, `wilson-calculator.html`, `--config` custom suite hook (`EvalReportConfig`), `compareReports` PR diffs, composite GitHub Action (`action/action.yml`), and full `agent-eval` CLI (`init --level=1|2|3`, `schema`, `report`, `check-pii`, `check-golden`, `check-judge`, `import-trace`, `bias-check`).
- **Interactive Tools & Examples:** Standalone `wilson-calculator.html`, 5-scenario refund agent demo (`examples/refund-agent`), RAG knowledge assistant example (`examples/rag-support-agent`), and 3-lesson Vitest tutorial (`examples/tutorial`).
