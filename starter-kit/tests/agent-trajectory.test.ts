import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  TrajectoryAssertionError,
  assertFollowedTrajectory,
  assertNoEmptyFinishReason,
  assertNoSilentEmptySuccess,
  assertReadBackAfterWrite,
  assertValidToolSchemas,
  assertWriteIdempotency,
  captureAgentFailure,
  evaluateMultiRun,
  wilsonScoreInterval,
  type AgentTrace,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Trajectory & Silent Failure Assertions', () => {
  it('passes when the agent follows the expected trajectory within maxSteps', () => {
    const trace: AgentTrace = {
      traceId: 'tr_001',
      input: 'Create order for SKU-42',
      finalReply: 'Order #991 created.',
      claimsSuccess: true,
      totalSteps: 3,
      toolCalls: [
        { name: 'lookup_sku', args: { sku: 'SKU-42' }, status: 'ok', result: { stock: 5 } },
        {
          name: 'create_order',
          args: { sku: 'SKU-42', qty: 1 },
          status: 'ok',
          isWrite: true,
          idempotencyKey: 'uuid-1234',
        },
        { name: 'get_order', args: { sku: 'SKU-42' }, status: 'ok', result: { count: 1 } },
      ],
      modelTurns: [{ step: 1, finishReason: 'stop', outputText: 'Order #991 created.' }],
    };

    expect(() =>
      assertFollowedTrajectory(trace, ['lookup_sku', 'create_order', 'get_order'], {
        maxSteps: 5,
        strict: true,
      })
    ).not.toThrow();
    expect(() => assertNoSilentEmptySuccess(trace)).not.toThrow();
    expect(() => assertReadBackAfterWrite(trace, 'create_order', 'get_order')).not.toThrow();
    expect(() => assertWriteIdempotency(trace, ['create_order'])).not.toThrow();
  });

  it('catches "Right Answer, Wrong Path" and runaway loops', () => {
    const trace: AgentTrace = {
      traceId: 'tr_002',
      input: 'Refund user',
      finalReply: 'Done',
      claimsSuccess: true,
      totalSteps: 12,
      toolCalls: [{ name: 'lookup_user', args: {}, status: 'ok' }],
      modelTurns: [{ step: 1, finishReason: 'stop', outputText: 'Done' }],
    };

    expect(() =>
      assertFollowedTrajectory(trace, ['lookup_user'], { maxSteps: 8 })
    ).toThrowError(TrajectoryAssertionError);
  });

  it('catches HTTP 200 empty payload silent failures', () => {
    const trace: AgentTrace = {
      traceId: 'tr_003',
      input: 'Check inventory for SKU-99',
      finalReply: 'There are 10 units in stock.',
      claimsSuccess: true,
      totalSteps: 2,
      toolCalls: [{ name: 'lookup_sku', args: { sku: 'SKU-99' }, status: 'empty', result: [] }],
      modelTurns: [{ step: 1, finishReason: 'stop', outputText: 'There are 10 units in stock.' }],
    };

    expect(() => assertNoSilentEmptySuccess(trace, ['lookup_sku'])).toThrowError(
      /Silent failure detected/
    );
  });

  it('catches unsafe ghost retries after a write timeout without read-back', () => {
    const trace: AgentTrace = {
      traceId: 'tr_004',
      input: 'Place order',
      finalReply: 'Order placed!',
      claimsSuccess: true,
      totalSteps: 2,
      toolCalls: [
        { name: 'create_order', args: { sku: 'A' }, status: 'unknown', isWrite: true, idempotencyKey: 'k1' },
        { name: 'create_order', args: { sku: 'A' }, status: 'ok', isWrite: true, idempotencyKey: 'k2' },
      ],
      modelTurns: [{ step: 1, finishReason: 'stop', outputText: 'Order placed!' }],
    };

    expect(() =>
      assertReadBackAfterWrite(trace, 'create_order', 'get_order')
    ).toThrowError(/Unsafe retry detected/);
  });

  it('validates tool argument schemas with Zod', () => {
    const trace: AgentTrace = {
      traceId: 'tr_005',
      input: 'Place order',
      finalReply: 'Done',
      claimsSuccess: true,
      totalSteps: 1,
      toolCalls: [{ name: 'create_order', args: { sku: '', qty: -2 }, status: 'ok' }],
      modelTurns: [],
    };

    const schemas = {
      create_order: z.object({
        sku: z.string().min(1),
        qty: z.number().int().positive(),
      }),
    };

    expect(() => assertValidToolSchemas(trace, schemas)).toThrowError(/Invalid arguments/);
  });

  it('catches reasoning-model token exhaustion (finishReason="length" with empty text)', () => {
    const trace: AgentTrace = {
      traceId: 'tr_006',
      input: 'Evaluate response',
      finalReply: '',
      claimsSuccess: false,
      totalSteps: 1,
      toolCalls: [],
      modelTurns: [{ step: 1, finishReason: 'length', outputText: '', reasoningTokens: 4096 }],
    };

    expect(() => assertNoEmptyFinishReason(trace)).toThrowError(/Token budget exhausted/);
  });
});

describe('Wilson Confidence Interval & Multi-Run Evaluator', () => {
  it('computes realistic lower bounds for small sample sizes', () => {
    const singleRun = wilsonScoreInterval(1, 1, 0.95);
    expect(singleRun.passRate).toBe(1);
    expect(singleRun.lowerBound).toBeLessThan(0.25); // 1/1 proves almost nothing!

    const fiveRuns = wilsonScoreInterval(5, 5, 0.95);
    expect(fiveRuns.lowerBound).toBeGreaterThan(0.5);
  });

  it('gates multi-run capability tests on lower bound', async () => {
    let calls = 0;
    const report = await evaluateMultiRun(
      async () => {
        calls++;
        if (calls === 2) throw new Error('flaky LLM output');
      },
      5,
      0.35
    );

    expect(report.total).toBe(5);
    expect(report.successes).toBe(4);
    expect(report.passed).toBe(true);
    expect(report.errors).toHaveLength(1);
  });
});

describe('1-Click Failure Ingestion', () => {
  it('serializes a failed production trace into a regression JSON file', () => {
    const dir = join(tmpdir(), `agent-eval-test-${Date.now()}`);
    tempDirs.push(dir);

    const brokenTrace: AgentTrace = {
      traceId: 'prod-9981',
      input: 'Cancel subscription',
      finalReply: 'Subscription canceled.',
      claimsSuccess: true,
      totalSteps: 1,
      toolCalls: [{ name: 'cancel_sub', args: { id: 'sub_1' }, status: 'empty' }],
      modelTurns: [{ step: 1, finishReason: 'stop', outputText: 'Subscription canceled.' }],
    };

    const { filePath, testCase } = captureAgentFailure(
      brokenTrace,
      'Agent claimed success on empty tool response',
      dir
    );

    expect(existsSync(filePath)).toBe(true);
    expect(testCase.trace.traceId).toBe('prod-9981');
    expect(testCase.expectedTrajectory).toEqual(['cancel_sub']);
  });
});
