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

## Core Modules

- `src/assertions.ts`:
  - `assertFollowedTrajectory(trace, expectedSequence, { maxSteps, strict })`
  - `assertNoSilentEmptySuccess(trace, criticalTools)`
  - `assertReadBackAfterWrite(trace, writeToolName, readToolName)`
  - `assertWriteIdempotency(trace, writeToolNames)`
  - `assertValidToolSchemas(trace, zodSchemas)`
  - `assertNoEmptyFinishReason(trace)`
- `src/statistics.ts`:
  - `wilsonScoreInterval(successes, total, confidence)`
  - `evaluateMultiRun(fn, runs, minLowerBound)`
- `src/failure-ingestion.ts`:
  - `captureAgentFailure(trace, reason, outputDir)` — 1-click serialization of broken production traces into regression JSON files.
