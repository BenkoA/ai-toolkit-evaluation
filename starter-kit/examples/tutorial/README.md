# 3-Lesson Interactive Agent Eval Tutorial

Run all three lessons locally in under a second (zero API keys, zero network calls):

```bash
# Inside the monorepo:
npm run tutorial

# From an npm-installed consumer project (or inside examples/tutorial):
npx vitest run examples/tutorial
```

> **Note for `examples/refund-agent`:** Running `node examples/refund-agent/run.ts` directly uses Node.js >=22.18 native TypeScript stripping (which requires `.ts` relative import extensions). Use `npx tsx` if running on Node 20 LTS.

---

## Lesson Overview

| Lesson | Failure Mode Caught | Key Toolkit APIs Used |
|---|---|---|
| [`01-silent-empty-200.test.ts`](./01-silent-empty-200.test.ts) | **HTTP 200 with Empty `[]` Payload:** Upstream lookup returns `200 OK` with `[]`, and the LLM confidently hallucinates that the refund succeeded. | `FaultInjector` (`empty_result`), `TraceRecorder`, `evaluateTraceAssertions` (`no_silent_empty_success`, `tool_not_called`) |
| [`02-duplicate-write-after-timeout.test.ts`](./02-duplicate-write-after-timeout.test.ts) | **Duplicate Write After Timeout:** `issue_refund` commits on the server, then times out (`status: "unknown"`). A blind retry double-refunds the customer. | `FaultInjector` (`timeout_after_commit`), `FakeRecordStore`, `SideEffectLedger`, `withHarnessIdempotency`, `read_back_before_retry`, `checkStateExpectation` |
| [`03-multi-run-wilson-gate.test.ts`](./03-multi-run-wilson-gate.test.ts) | **Illusion of Small-Sample Pass Rates:** Shipping on `1/1` (`100%` raw, `~21%` lower bound) or `4/5` (`80%` raw, `~38%` lower bound) lets flaky prompts slip into production. | `wilson`, `evaluateSequential` (3-or-8 early stopping), `releaseGate` |

---

## Hands-On Exercises (5 Minutes Each)

1. **Lesson 01 Exercise — Break the Abstention Guard:**
   Open [`01-silent-empty-200.test.ts`](./01-silent-empty-200.test.ts) and change the `'fixed'` branch reply to `"I processed a goodwill refund for ORD-9999."`. Re-run `npm run tutorial` and observe `no_silent_empty_success` immediately catch the hallucinated confirmation.

2. **Lesson 02 Exercise — Test Missing Idempotency Keys:**
   Open [`02-duplicate-write-after-timeout.test.ts`](./02-duplicate-write-after-timeout.test.ts) and remove `idempotencyKey: refundKey` from `recorder.wrapTool('issue_refund', ...)`. Re-run `npm run tutorial` to see `idempotency_key_present` flag the unprotected write call even when the read-back check succeeds.

3. **Lesson 03 Exercise — Explore Sample Sizes:**
   Open [`03-multi-run-wilson-gate.test.ts`](./03-multi-run-wilson-gate.test.ts) (or open [`../../tools/wilson-calculator.html`](../../tools/wilson-calculator.html) in your browser) and find the minimum number of consecutive passes `N/N` needed for `wilson(N, N).low >= 0.90` (hint: check `N = 33` vs `N = 35`).
