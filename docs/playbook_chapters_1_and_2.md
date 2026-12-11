# The Production Agent Testing Playbook — Chapters 1 & 2

---

## Chapter 1: Why Agent Testing Breaks Traditional Software QA

When traditional software breaks, you get a stack trace, an exception, and an HTTP `500`.
When a production AI agent breaks, **it fails politely, grammatically, and silently.**

You can run an agent test locally in a playground, see a clean final answer, ship the prompt change, and only discover days later—via a customer support ticket or a billing alert—that the agent executed duplicate refunds, hallucinated numbers over an empty `200 OK` response, or burned $600 in tokens looping without progress.

### 1.1 Deterministic Code vs. Probabilistic Multi-Step Loops

Traditional unit and integration tests assume **determinism**: given input $X$, function $f(X)$ executes the same control flow every time.

Multi-step AI agents break both assumptions:
1. **Non-deterministic control flow:** The model decides *which* tools to call, *in what order*, and *with what arguments* on every run.
2. **Silent partial failures:** External APIs time out after committing writes, upstream searches return `200 OK` with `[]`, and reasoning models exhaust their token budget before emitting a single word of output.

If your test suite only asserts on the agent's final text—or runs each scenario once—you are not testing the system. You are sampling a single lucky draw.

### 1.2 The Compounding Error Problem

Single-turn accuracy numbers create a dangerous illusion of reliability. If each step in a multi-step agent succeeds with probability $p$, then a $k$-step workflow with independent steps succeeds with probability:

$$P(\text{end-to-end success}) = p^k$$

| Per-Step Reliability ($p$) | 3-Step Workflow | 5-Step Workflow | 10-Step Workflow |
| :---: | :---: | :---: | :---: |
| **99%** | 97.0% | 95.1% | 90.4% |
| **95%** | 85.7% | **77.4%** | **59.9%** |
| **90%** | 72.9% | **59.0%** | **34.9%** |

A "95% reliable" step sounds production-ready—until a 5-step workflow fails **nearly 1 in 4 times** in production.

### 1.3 The Core Shift: Assert on State, Trajectory, and Outcomes

Most evaluation tools treat the agent as a text-in, text-out black box and use an expensive LLM-as-a-Judge to grade the final reply. That misses the actual failure surface.

Throughout this playbook, we enforce three rules:
1. **Oracle first, sample size second:** Define pass/fail by **end state + side effects** (mutated DB rows, read-back confirmation, explicit tool statuses) before running `N = 3–10` trials. Repeating a naive final-text check 5 times just samples the same blind spot 5 times.
2. **Split Blocker Gates from Capability Gates:** Deterministic invariants (write idempotency, read-back after `unknown` timeouts, empty-payload guards, Zod schemas) must pass **100% on every PR** at `$0` LLM cost. Probabilistic capability tests run with sequential stopping (`3-or-N`) and are gated on the **95% Wilson lower bound**.
3. **Every production failure becomes a permanent fixture:** Never leave a real incident as a one-off prompt tweak—serialize the trace into a Git-tracked regression test.

---

## Chapter 2: Harness Architecture & 5-Minute TypeScript Setup

The **Production Agent Testing Kit** (`starter-kit/`) is intentionally framework-agnostic and dependency-light (TypeScript + Vitest + Zod). Whether your agent runs on LangChain, Vercel AI SDK, Mastra, or a custom tool loop, it only needs to emit one standardized trace object.

### 2.1 The Standardized `AgentTrace` Contract (`src/types.ts`)

Every assertion in the harness operates on `AgentTrace`:

- **`toolCalls: ToolCallEvent[]`** — Every tool invocation, with:
  - `status: 'ok' | 'empty' | 'error' | 'unknown'` — **Never** collapse a client timeout into `'error'` (use `'unknown'`), and never mark an empty `[]` / `{}` payload as `'ok'` (use `'empty'`).
  - `isWrite?: boolean` and `idempotencyKey?: string` — Tracks write-side mutations and enforces key reuse across retries (no per-attempt timestamps).
- **`modelTurns: ModelTurnEvent[]`** — Records `step`, `finishReason` (`'stop' | 'length' | 'tool_calls' | ...`), `outputText`, and token counts.
- **`claimsSuccess: boolean` & `totalSteps: number`** — Captures whether the agent told the user it succeeded and how many steps it took.

### 2.2 Project Layout & 5-Minute Quickstart

```bash
cd starter-kit
npm install
npm run typecheck
npm test
```

Core modules inside `starter-kit/src/`:

| Module | Responsibility |
| :--- | :--- |
| `types.ts` | `AgentTrace`, `ToolCallEvent`, `ModelTurnEvent`, `ToolCallStatus` contracts |
| `assertions.ts` | Deterministic blocker gates (`assertFollowedTrajectory`, `assertNoSilentEmptySuccess`, `assertReadBackAfterWrite`, `assertWriteIdempotency`, `assertValidToolSchemas`, `assertNoEmptyFinishReason`, `assertProgressMade`) |
| `statistics.ts` | `wilsonScoreInterval`, `evaluateMultiRun`, `evaluateSequential` (3-or-N), and `assertNoRegression` |
| `cassette.ts` | `createToolRecorder` (scrubs secrets on write) & `createToolReplayer` (validates response schemas on replay) |
| `fault-injection.ts` | `$0` deterministic stubs (`createTimeoutAfterWriteStub`, `createEmpty200Stub`, `createStuckInProgressStub`, `createTokenExhaustionTurn`) |
| `failure-ingestion.ts` | `captureAgentFailure` — 1-click serialization of broken traces into JSON regression fixtures |
| `curation-parser.ts` | Parses curated Markdown/CSV golden test suites (`test_cases/golden_cases.md`, `golden_cases.csv`) |

### 2.3 Wrapping Your First Tool & Running Your First Gate

To connect your existing agent, wrap your tool executor so it emits explicit `ToolCallStatus` values and preserves `idempotencyKey` across retries:

```typescript
import {
  assertFollowedTrajectory,
  assertNoEmptyFinishReason,
  assertNoSilentEmptySuccess,
  assertReadBackAfterWrite,
  assertWriteIdempotency,
  type AgentTrace,
} from 'production-agent-testing-kit';

export function assertRefundRunHealthy(trace: AgentTrace): void {
  assertNoEmptyFinishReason(trace);
  assertNoSilentEmptySuccess(trace, ['get_order']);
  assertWriteIdempotency(trace, ['issue_refund']);
  assertReadBackAfterWrite(trace, 'issue_refund', 'get_order');
  assertFollowedTrajectory(trace, ['get_order', 'issue_refund'], { maxSteps: 6 });
}
```

Once this wrapper is in place, every PR runs these deterministic blocker gates in milliseconds before a single live LLM eval token is spent.
