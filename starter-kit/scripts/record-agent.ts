import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RunBudget,
  loadCuratedCases,
  scanValueForPii,
  type CuratedTestCase,
} from 'production-agent-testing-kit';
import type * as AgentUnderTestModule from '../src/agent-under-test.js';

export interface RecordAgentCliArgs {
  action: 'status' | 'seed-simulated' | 'live';
  force: boolean;
  upgradeSimulated: boolean;
  filePath?: string;
  caseFilter?: Set<string>;
}

export function parseRecordAgentArgs(argv: string[]): RecordAgentCliArgs {
  let action: RecordAgentCliArgs['action'] = 'status';
  let force = false;
  let upgradeSimulated = false;
  let filePath: string | undefined;
  let caseFilter: Set<string> | undefined;

  for (const arg of argv) {
    if (arg === '--status') {
      action = 'status';
    } else if (arg === '--seed-simulated') {
      action = 'seed-simulated';
    } else if (arg === '--live') {
      action = 'live';
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--upgrade-simulated') {
      upgradeSimulated = true;
    } else if (arg.startsWith('--file=')) {
      filePath = arg.slice('--file='.length).trim() || undefined;
    } else if (arg.startsWith('--case=')) {
      const ids = arg
        .slice('--case='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) caseFilter = new Set(ids);
    } else if (arg === '--help' || arg === '-h') {
      action = 'status';
    } else {
      throw new Error(
        `Unknown argument '${arg}'. Supported flags: --status, --seed-simulated, --live, --force, --upgrade-simulated, --case=TC-001, --file=path`,
      );
    }
  }

  return { action, force, upgradeSimulated, filePath, caseFilter };
}

async function loadAgentModule(): Promise<typeof AgentUnderTestModule> {
  const distUrl = new URL('../dist/agent-under-test.js', import.meta.url);
  if (existsSync(fileURLToPath(distUrl))) {
    return (await import(distUrl.href)) as typeof AgentUnderTestModule;
  }
  return (await import('../src/agent-under-test.js')) as typeof AgentUnderTestModule;
}

export async function runRecordAgentCli(
  argv: string[],
  cwd = process.cwd(),
): Promise<number> {
  const parsed = parseRecordAgentArgs(argv);
  const mod = await loadAgentModule();

  const recordingsPath = resolve(
    cwd,
    parsed.filePath ?? mod.DEFAULT_REFERENCE_RECORDINGS_REL_PATH,
  );
  const relRecordingsPath = relative(cwd, recordingsPath) || recordingsPath;

  const csvPath = resolve(cwd, 'test_cases/golden_cases.csv');
  const allCurated: CuratedTestCase[] = loadCuratedCases(csvPath);
  const selectedCurated = parsed.caseFilter
    ? allCurated.filter((c) => parsed.caseFilter!.has(c.id))
    : allCurated;

  const spec = mod.createReferenceAgentSpec();
  const componentHashes = mod.computeAgentComponentHashes(spec);
  const store = new mod.AgentRecordingStore({
    filePath: recordingsPath,
    agentId: spec.id,
    model: spec.model,
  });

  const buildExpectedList = () => {
    const items = selectedCurated.map((c) => ({
      caseId: c.id,
      expectedCaseHash: mod.computeAgentCaseHash(spec, {
        caseId: c.id,
        turns: [c.input],
      }),
      componentHashes,
    }));
    if (!parsed.caseFilter) {
      for (const extra of mod.REFERENCE_REFUND_SCENARIOS) {
        items.push({
          caseId: extra.caseId,
          expectedCaseHash: mod.computeAgentCaseHash(spec, {
            caseId: extra.caseId,
            turns: extra.turns,
            context: extra.context,
          }),
          componentHashes,
        });
      }
    }
    return items;
  };

  if (parsed.action === 'seed-simulated') {
    const res = await mod.seedSimulatedReferenceRecordings(selectedCurated, store, {
      includeRefundScenarios: !parsed.caseFilter,
    });
    const rawSaved = JSON.parse(readFileSync(recordingsPath, 'utf8')) as unknown;
    const piiFindings = scanValueForPii(rawSaved);
    if (piiFindings.length > 0) {
      console.error(
        `[record-agent] ERROR: PII detected in ${relRecordingsPath} (${piiFindings.length} finding(s)).`,
      );
      return 1;
    }

    const summary = store.summary(buildExpectedList());
    console.log(
      `[record-agent] Seeded ${res.seededCount} offline simulated recording(s) for '${spec.model}' -> ${relRecordingsPath}`,
    );
    console.log(
      `[record-agent] Provenance: live=${summary.liveCount}, simulated=${summary.simulatedCount} | PII findings: 0`,
    );
    return 0;
  }

  if (parsed.action === 'live') {
    const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      console.error(
        `[record-agent] BLOCKED: --live requires GEMINI_API_KEY (or GOOGLE_API_KEY) to query '${spec.model}'.`,
      );
      return 1;
    }

    let recordedNow = 0;
    let skippedCached = 0;
    let liveSpendUsd = 0;

    const { agent } = mod.createGeminiCarbonReferenceAgent({
      mode: parsed.force ? 'record' : 'auto',
      store,
      recordSource: 'live',
      providerOptions: { apiKey },
    });

    for (const curated of selectedCurated) {
      const expectedHash = agent.computeCaseHash({
        caseId: curated.id,
        turns: [curated.input],
      });
      const valid = store.getValidRecording(curated.id, expectedHash);
      const needsUpgrade = parsed.upgradeSimulated && valid?.source === 'simulated';

      if (!parsed.force && !needsUpgrade && valid) {
        skippedCached += 1;
        continue;
      }

      const singleAgent = needsUpgrade
        ? mod.createGeminiCarbonReferenceAgent({
            mode: 'record',
            store,
            recordSource: 'live',
            providerOptions: { apiKey },
          }).agent
        : agent;

      const world = mod.createReferenceSandboxWorld(curated, {
        runId: `live-${curated.id}`,
      });
      const budget = await RunBudget.start({
        maxCostUsd: 0.25,
        maxSteps: 24,
        maxMs: 30_000,
        maxRetriesPerTool: 2,
        maxIdenticalCalls: 3,
      });

      try {
        const out = await singleAgent.run({
          caseId: curated.id,
          runId: `live-${curated.id}`,
          turns: [curated.input],
          tools: world.tools,
          toolMeta: world.toolMeta,
          budget,
          maxSteps: Math.max(6, (curated.maxSteps ?? 6) + 2),
        });
        recordedNow += 1;
        liveSpendUsd += out.liveCostUsd;
      } finally {
        budget.dispose();
      }
    }

    store.saveToFile(recordingsPath);
    const rawSaved = JSON.parse(readFileSync(recordingsPath, 'utf8')) as unknown;
    const piiFindings = scanValueForPii(rawSaved);
    if (piiFindings.length > 0) {
      console.error(
        `[record-agent] ERROR: PII scan failed on ${relRecordingsPath} (${piiFindings.length} finding(s)).`,
      );
      return 1;
    }

    const summary = store.summary(buildExpectedList());
    console.log(
      `[record-agent] Live refresh complete for '${spec.model}': recorded=${recordedNow}, unchanged_cached=${skippedCached}, live_spend=$${liveSpendUsd.toFixed(6)}`,
    );
    console.log(
      `[record-agent] Store totals (${relRecordingsPath}): total=${summary.totalStored}, live=${summary.liveCount}, simulated=${summary.simulatedCount}`,
    );
    if (summary.simulatedCount > 0 && !parsed.force && !parsed.upgradeSimulated) {
      console.log(
        `[record-agent] Note: ${summary.simulatedCount} hash-matching entry/entries still carry source='simulated'. Pass --upgrade-simulated or --force to replace them with live API calls.`,
      );
    }
    return 0;
  }

  // Default action: --status
  const expected = buildExpectedList();
  const summary = store.summary(expected);
  console.log(
    `[record-agent:status] Agent='${spec.id}' | Model='${spec.model}' | File='${relRecordingsPath}'`,
  );
  console.log(
    `[record-agent:status] Component hashes: model=${componentHashes.modelHash.slice(0, 12)} prompt=${componentHashes.promptHash.slice(0, 12)} toolset=${componentHashes.toolsetHash.slice(0, 12)} combined=${componentHashes.combinedAgentHash.slice(0, 12)}`,
  );
  console.log(
    `[record-agent:status] Stored=${summary.totalStored} (live=${summary.liveCount}, simulated=${summary.simulatedCount}) | Valid=${summary.validCount}/${expected.length} | Stale/Missing=${summary.staleOrMissingCount} | Est. Replay Value=$${summary.totalEstimatedCostUsd.toFixed(6)}`,
  );

  if (summary.simulatedCount > 0) {
    console.log(
      `[record-agent:status] NOTICE: ${summary.simulatedCount} recording(s) are marked source='simulated' (offline bootstrap fixtures, not live provider evidence).`,
    );
  }

  if (summary.invalidations.length > 0) {
    console.log(`[record-agent:status] Invalidated / missing cases (${summary.invalidations.length}):`);
    for (const inv of summary.invalidations.slice(0, 15)) {
      console.log(
        `  - ${inv.caseId}: changed=[${inv.changedComponents.join(', ')}] expected=${inv.expectedHash.slice(0, 12)}`,
      );
    }
  }

  if (existsSync(recordingsPath)) {
    const piiFindings = scanValueForPii(JSON.parse(readFileSync(recordingsPath, 'utf8')));
    console.log(`[record-agent:status] PII check: ${piiFindings.length} finding(s)`);
    if (piiFindings.length > 0) return 1;
  }

  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runRecordAgentCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(
        '[record-agent] Fatal error:',
        err instanceof Error ? err.message : String(err),
      );
      process.exitCode = 1;
    },
  );
}
