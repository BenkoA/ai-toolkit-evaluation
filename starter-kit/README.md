# Production Agent Testing Kit (TypeScript Starter)

A lightweight, zero-bloat TypeScript evaluation harness built for multi-step AI agents with external tool calls.

## Why This Exists

Most eval tools only score final text outputs. Production agents fail **silently** in the middle of tool-call trajectories:
- Returning `200 OK` with empty payloads while the LLM hallucinates a confident answer
- Retrying timed-out write calls without read-back verification (duplicate orders/emails)
- Passing schema validation with semantically wrong arguments
- Burning reasoning token budgets and returning empty text (`finishReason: "length"`)

## 5-Minute Quickstart

```bash
cd starter-kit
npm install
npm run typecheck
npm test
```

## Module Inventory

### Quickstart Trajectory & Cassette Modules (v1)
- `src/types.ts` — `AgentTrace`, `ToolCallEvent`, `ModelTurnEvent`, `RegressionTestCase`.
- `src/assertions.ts` — `assertFollowedTrajectory`, `assertNoSilentEmptySuccess`, `assertReadBackAfterWrite`, `assertWriteIdempotency`, `assertProgressMade`, `assertValidToolSchemas`, `assertNoEmptyFinishReason`.
- `src/statistics.ts` — `wilsonScoreInterval`, `evaluateMultiRun`, `evaluateSequential`, `assertNoRegression`.
- `src/fault-injection.ts` — `createTimeoutAfterWriteStub`, `createEmpty200Stub`, `createStuckInProgressStub`, `createTokenExhaustionTurn`.
- `src/cassette.ts` — `createToolRecorder`, `createToolReplayer`, `scrubSecrets`, `saveCassette`, `loadCassette`.
- `src/failure-ingestion.ts` — `captureAgentFailure(trace, reason, outputDir, options)` with automatic secret & PII redaction on write.
- `src/curation-parser.ts` — `parseCuratedMarkdown`, `parseCuratedCsv`, `loadCuratedCases`, `curatedCaseToTemplateTrace`.

### Production Guardrails, Schemas, Paired Gates & Flywheel Pipeline (v2)
- `src/guardrails.ts` — `RunBudget`, `InMemorySpendLedger`, `worstCaseCostUsd`, `canonicalize`, `BudgetExceeded` (step, wall-clock, worst-case cost, retry, identical-call, and cross-run window caps).
- `src/schemas.ts` — `TestCase` and `Trace` contracts (`SCHEMA_VERSION`), `summarizeTrace`, `validateTestCase`, `validateTestCaseWarnings`, `validateGraderIndependence`, `validateSuite`, `validateTrace`, `testCaseFromCsvRow`.
- `src/stats.ts` — `wilson`, `binomHalfCdf`, `mcnemarExact`, `pairedSampleSize`, `minDetectableDelta`, `cohensKappa`, `tCritical95`, `mulberry32`, `hash53`.
- `src/compare.ts` — `suiteRateInterval`, `releaseGate`, `comparePaired`, `aaNoiseFloor`, `triage`, `poolAttempts`, `gateCommit`.
- `src/faults.ts` — `withFaults`, `bindTools`, `classifyToolResult`, `deriveIdempotencyKey`, `withHarnessIdempotency`, `FakeRecordStore`, `SideEffectLedger`, `diffState`, `checkStateExpectation`, `checkLinks`, `faultContract`.
- `src/harness.ts` — `TraceRecorder` and `evaluateTraceAssertions`.
- `src/pipeline.ts` — `redactTrace`, `redactValue`, `scanForPii`, `draftCaseFromTrace`, `canActivate`, `promote`, `failureSignature`, `fingerprint`, `pickRepresentatives`, `assignSplit`, `checkSplitBalance`, `overfitSignal`, `perturb`, `expandFromSeed`.
- `src/adapters.ts` — `agentTraceToTrace` and `traceToAgentTrace` bidirectional `AgentTrace <-> Trace` converters.
