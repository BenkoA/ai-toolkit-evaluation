import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeCaseFlakiness,
  appendSuiteToHistory,
  computeComponentHash,
  createEmptyResultsHistory,
  detectProviderDrift,
  loadResultsHistory,
  planCaseRunBudget,
  runAdaptiveCase,
  saveResultsHistory,
  selectCasesForChange,
  type BaselineComponentHashes,
} from '../src/history-and-budgeting.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'history-budget-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

  describe('Idea 4 — ResultsHistory, Change-Impact Selection, Adaptive Run Budget & Provider Drift', () => {
    it('selects only tag-matched cases on prompt-section or single-tool hash change, budgets 1 run for replays vs multi-run for flaky cases, and detects nightly provider drift', async () => {
      const baseHashes: BaselineComponentHashes = {
        modelHash: computeComponentHash('gemini-4-carbon'),
        promptHash: computeComponentHash('p-v1'),
        toolsetHash: computeComponentHash('t-v1'),
        promptSectionHashes: {
          core: computeComponentHash('core-v1'),
          multilingual: computeComponentHash('multi-v1'),
          refund_policy: computeComponentHash('refund-v1'),
        },
        toolHashes: {
          lookup_order: computeComponentHash('lookup-v1'),
          get_subscription: computeComponentHash('sub-v1'),
        },
      };

      const cases = [
        { id: 'c-core', tags: ['model:gemini-4-carbon', 'prompt:core', 'tool:lookup_order'] },
        { id: 'c-de', tags: ['model:gemini-4-carbon', 'prompt:multilingual', 'tool:lookup_order'] },
        { id: 'c-sub', tags: ['model:gemini-4-carbon', 'prompt:refund_policy', 'tool:get_subscription'] },
      ];

      // 1. Only `prompt:multilingual` changed -> selects ONLY `c-de`!
      const promptChangedHashes: BaselineComponentHashes = {
        ...baseHashes,
        promptHash: computeComponentHash('p-v2'),
        promptSectionHashes: {
          ...baseHashes.promptSectionHashes!,
          multilingual: computeComponentHash('multi-v2-updated'),
        },
      };
      const selPrompt = selectCasesForChange(cases, promptChangedHashes, baseHashes);
      expect(selPrompt.selectedCaseIds).toEqual(['c-de']);
      expect(selPrompt.skippedCaseIds).toEqual(['c-core', 'c-sub']);

      // 2. Only `tool:get_subscription` changed -> selects ONLY `c-sub`!
      const toolChangedHashes: BaselineComponentHashes = {
        ...baseHashes,
        toolsetHash: computeComponentHash('t-v2'),
        toolHashes: {
          ...baseHashes.toolHashes!,
          get_subscription: computeComponentHash('sub-v2-updated'),
        },
      };
      const selTool = selectCasesForChange(cases, toolChangedHashes, baseHashes);
      expect(selTool.selectedCaseIds).toEqual(['c-sub']);

      // 3. Adaptive Run Budgeting: deterministic replay = 1 run; stable_pass PR = 1 run; flaky = multi-run with Wilson early stop
      const replayPlan = planCaseRunBudget('flaky', {
        mode: 'nightly',
        isDeterministicReplay: true,
      });
      expect(replayPlan.minRuns).toBe(1);
      expect(replayPlan.maxRuns).toBe(1);

      const stablePrPlan = planCaseRunBudget('stable_pass', {
        mode: 'pr',
        isDeterministicReplay: false,
      });
      expect(stablePrPlan.maxRuns).toBe(1);

      const flakyPlan = planCaseRunBudget('flaky', {
        mode: 'nightly',
        isDeterministicReplay: false,
        maxBudgetRuns: 10,
      });
      expect(flakyPlan.minRuns).toBe(3);
      expect(flakyPlan.maxRuns).toBe(10);

      // Flaky case failing all 3 initial runs settles below 0.85 target early at n=3 (< 10 maxRuns)!
      let trialsExecuted = 0;
      const adaptiveFail = await runAdaptiveCase(flakyPlan, 0.85, () => {
        trialsExecuted += 1;
        return { passed: false };
      });
      expect(trialsExecuted).toBe(3);
      expect(adaptiveFail.stoppedEarly).toBe(true);
      expect(adaptiveFail.stopReason).toBe('wilson_settled_fail');

      // 4. Nightly Provider Drift Detection: catches upstream degradation when agent hashes did NOT change
      let history = createEmptyResultsHistory('2026-12-01T00:00:00.000Z');
      for (let day = 1; day <= 3; day++) {
        history = appendSuiteToHistory(history, {
          runAt: `2026-12-0${day}T02:00:00.000Z`,
          mode: 'nightly',
          simulated: false,
          hashes: baseHashes,
          cases: [
            { caseId: 'c-core', passes: 5, runs: 5 },
            { caseId: 'c-de', passes: 5, runs: 5 },
          ],
        });
      }

      const degradedNightly = detectProviderDrift(history, {
        mode: 'nightly',
        simulated: false,
        hashes: baseHashes, // EXACT SAME modelHash, promptHash, toolsetHash!
        cases: [
          { caseId: 'c-core', passes: 5, runs: 5 },
          { caseId: 'c-de', passes: 1, runs: 5 }, // dropped from 15/15 (100%) to 1/5 (20%)!
        ],
      });
      expect(degradedNightly.status).toBe('drift_detected');
      expect(degradedNightly.driftedCases.map((d) => d.caseId)).toContain('c-de');
    });
  });

  /* ================================================================== */
  /* 5. Idea 5: Real Language Check, Per-Turn Expect, Stratified        */
  /*    Mutations, Splits/Overfit & Honest [SIMULATED] Report           */

describe('ResultsHistory Persistence & Flakiness Analysis (src/history-and-budgeting.ts)', () => {
  it('round-trips results history and analyzes flakiness', () => {
    const dir = makeTempDir();
    const missingPath = join(dir, 'nonexistent-history.json');
    expect(loadResultsHistory(missingPath).cases).toEqual({});

    const history = createEmptyResultsHistory('2026-12-22T00:00:00.000Z');
    const hashes = { modelHash: 'm', promptHash: 'p', toolsetHash: 't', judgeHash: 'j' };
    const h1 = appendSuiteToHistory(history, {
      runAt: '2026-12-22T00:00:00.000Z',
      mode: 'pr',
      simulated: true,
      hashes,
      cases: [
        { caseId: 'stable', passes: 3, runs: 3 },
        { caseId: 'flaky', passes: 2, runs: 3 },
      ],
    });
    const h2 = appendSuiteToHistory(h1, {
      runAt: '2026-12-22T01:00:00.000Z',
      mode: 'pr',
      simulated: true,
      hashes,
      cases: [
        { caseId: 'stable', passes: 3, runs: 3 },
        { caseId: 'flaky', passes: 1, runs: 3 },
      ],
    });

    const histPath = join(dir, 'history.json');
    saveResultsHistory(histPath, h2);
    const reloaded = loadResultsHistory(histPath);
    expect(reloaded.cases.flaky?.history).toHaveLength(2);

    expect(analyzeCaseFlakiness(reloaded.cases.stable).stability).toBe('stable_pass');
    expect(analyzeCaseFlakiness(reloaded.cases.flaky).stability).toBe('flaky');
    expect(analyzeCaseFlakiness(undefined).windowEntries).toBe(0);
  });
});
