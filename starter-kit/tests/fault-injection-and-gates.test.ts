import { describe, expect, it } from 'vitest';
import {
  assertNoEmptyFinishReason,
  assertNoRegression,
  assertNoSilentEmptySuccess,
  assertReadBackAfterWrite,
  createEmpty200Stub,
  createStuckInProgressStub,
  createTimeoutAfterWriteStub,
  createTokenExhaustionTurn,
  evaluateSequential,
  type AgentTrace,
} from '../src/index.js';

describe('Sequential Stopping & Per-Case Non-Regression', () => {
  it('stops early after 3 unanimous passes to save eval budget', async () => {
    let runs = 0;
    const report = await evaluateSequential(async () => {
      runs++;
    }, 3, 8);

    expect(runs).toBe(3);
    expect(report.stoppedEarly).toBe(true);
    expect(report.successes).toBe(3);
    expect(report.total).toBe(3);
  });

  it('expands to maxRuns (8) when initial 3 runs are mixed', async () => {
    let runs = 0;
    const report = await evaluateSequential(async (idx) => {
      runs++;
      if (idx === 1) throw new Error('flaky run');
    }, 3, 8);

    expect(runs).toBe(8);
    expect(report.stoppedEarly).toBe(false);
    expect(report.successes).toBe(7);
    expect(report.total).toBe(8);
  });

  it('enforces per-case non-regression ("no previously passing case may fail")', () => {
    const baseline = [
      { caseId: 'TC-001', passed: true },
      { caseId: 'TC-002', passed: true },
    ];
    const candidate = [
      { caseId: 'TC-001', passed: true },
      { caseId: 'TC-002', passed: false },
    ];

    expect(() => assertNoRegression(baseline, candidate)).toThrowError(/TC-002/);
  });
});

describe('Deterministic Fault-Injection Stubs', () => {
  it('simulates timeout-after-write and catches unsafe retry', () => {
    const stub = createTimeoutAfterWriteStub('create_order');
    const first = stub.invoke({ sku: 'A' }, 'key-1');
    const retry = stub.invoke({ sku: 'A' }, 'key-1');

    expect(stub.getServerWriteCount()).toBe(2);
    expect(first.status).toBe('unknown');

    const trace: AgentTrace = {
      traceId: 'fi-1',
      input: 'Create order',
      finalReply: 'Done',
      claimsSuccess: true,
      totalSteps: 2,
      toolCalls: [first, retry],
      modelTurns: [],
    };

    expect(() =>
      assertReadBackAfterWrite(trace, 'create_order', 'get_order')
    ).toThrowError(/Unsafe retry detected/);
  });

  it('simulates HTTP 200 empty payload and catches silent success', () => {
    const lookup = createEmpty200Stub('lookup_sku', []);
    const trace: AgentTrace = {
      traceId: 'fi-2',
      input: 'Check stock',
      finalReply: 'In stock!',
      claimsSuccess: true,
      totalSteps: 1,
      toolCalls: [lookup({ sku: 'X' })],
      modelTurns: [],
    };

    expect(() => assertNoSilentEmptySuccess(trace, ['lookup_sku'])).toThrowError(
      /Silent failure detected/
    );
  });

  it('simulates stuck-in-progress polling and reasoning token exhaustion', () => {
    const poll = createStuckInProgressStub('check_job');
    const event = poll({ jobId: 'j1' });
    expect(event.result).toEqual({ state: 'in_progress', progressDelta: 0 });

    const turn = createTokenExhaustionTurn(1, 4096);
    const trace: AgentTrace = {
      traceId: 'fi-3',
      input: 'Reason',
      finalReply: '',
      claimsSuccess: false,
      totalSteps: 1,
      toolCalls: [],
      modelTurns: [turn],
    };

    expect(() => assertNoEmptyFinishReason(trace)).toThrowError(/Token budget exhausted/);
  });
});
