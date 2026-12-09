import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createToolRecorder,
  createToolReplayer,
  loadCassette,
} from '../src/index.js';

const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length > 0) {
    const file = tempFiles.pop()!;
    if (existsSync(file)) {
      rmSync(file, { force: true });
    }
  }
});

describe('Cassette-Style Record & Replay', () => {
  it('records live tool calls once and replays them deterministically across N runs', async () => {
    let liveHits = 0;
    const recorder = createToolRecorder('order_lookup_v1');

    const liveLookup = recorder.wrap('lookup_sku', async (args: { sku: string }) => {
      liveHits++;
      return { sku: args.sku, inStock: true, qty: 12 };
    });

    const first = await liveLookup({ sku: 'SKU-42' });
    expect(first.qty).toBe(12);
    expect(liveHits).toBe(1);

    const filePath = join(tmpdir(), `cassette-${Date.now()}.json`);
    tempFiles.push(filePath);
    recorder.save(filePath);

    const loaded = loadCassette(filePath);
    const replayer = createToolReplayer(loaded, { strictArgs: true });

    // Simulate N = 5 model runs without hitting the live tool again
    for (let run = 0; run < 5; run++) {
      replayer.reset();
      const replayedLookup = replayer.replay<{ sku: string }, { qty: number }>('lookup_sku');
      const res = await replayedLookup({ sku: 'SKU-42' });
      expect(res.qty).toBe(12);
    }

    expect(liveHits).toBe(1);
  });

  it('replays recorded errors and detects arg mismatches when strictArgs is true', async () => {
    const recorder = createToolRecorder('error_case');
    const failingTool = recorder.wrap('charge_card', async () => {
      throw new Error('Gateway 504');
    });

    await expect(failingTool({ amount: 50 })).rejects.toThrow('Gateway 504');

    const replayer = createToolReplayer(recorder.toCassette(), { strictArgs: true });
    const replayed = replayer.replay<{ amount: number }>('charge_card');

    await expect(replayed({ amount: 99 })).rejects.toThrow(/arg mismatch/);

    replayer.reset();
    const replayed2 = replayer.replay<{ amount: number }>('charge_card');
    await expect(replayed2({ amount: 50 })).rejects.toThrow('Gateway 504');
  });

  it('scrubs tokens and auth headers on write', async () => {
    const recorder = createToolRecorder('auth_scrub_case');
    const fetchProfile = recorder.wrap(
      'fetch_profile',
      async (_args: { headers: Record<string, string>; apiKey: string }) => ({
        userId: 'u-1',
        accessToken: 'secret-jwt-value',
      })
    );

    const liveResult = await fetchProfile({
      headers: { Authorization: 'Bearer super-secret-token' },
      apiKey: 'sk-live-12345',
    });
    // Live caller still receives the real unredacted result
    expect(liveResult.accessToken).toBe('secret-jwt-value');

    // Recorded cassette has secrets scrubbed on write
    const entry = recorder.toCassette().entries[0];
    expect(entry.args).toEqual({
      headers: { Authorization: '[REDACTED]' },
      apiKey: '[REDACTED]',
    });
    expect(entry.result).toEqual({
      userId: 'u-1',
      accessToken: '[REDACTED]',
    });
  });

  it('fails loudly when a recorded cassette response is stale against current schema', async () => {
    const recorder = createToolRecorder('stale_schema_case');
    const lookup = recorder.wrap('lookup_sku', async (args: { sku: string }) => ({
      sku: args.sku,
      inStock: true,
    }));

    await lookup({ sku: 'SKU-1' });

    const newSchema = z.object({
      sku: z.string(),
      inStock: z.boolean(),
      warehouseId: z.string(), // new required field added after cassette was recorded
    });

    const replayer = createToolReplayer(recorder.toCassette(), {
      responseSchemas: { lookup_sku: newSchema },
    });
    const replayed = replayer.replay<{ sku: string }>('lookup_sku');

    await expect(replayed({ sku: 'SKU-1' })).rejects.toThrow(/Stale cassette/);
  });
});
