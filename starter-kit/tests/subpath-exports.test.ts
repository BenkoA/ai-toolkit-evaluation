import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as rootPkg from 'production-agent-testing-kit';
import * as adaptersPkg from 'production-agent-testing-kit/adapters';
import * as assertionsPkg from 'production-agent-testing-kit/assertions';
import * as comparePkg from 'production-agent-testing-kit/compare';
import * as faultsPkg from 'production-agent-testing-kit/faults';
import * as guardrailsPkg from 'production-agent-testing-kit/guardrails';
import * as harnessPkg from 'production-agent-testing-kit/harness';
import * as judgePkg from 'production-agent-testing-kit/judge';
import * as pipelinePkg from 'production-agent-testing-kit/pipeline';
import * as reportPkg from 'production-agent-testing-kit/report';
import * as schemasPkg from 'production-agent-testing-kit/schemas';
import * as statsPkg from 'production-agent-testing-kit/stats';
import * as ragPkg from 'production-agent-testing-kit/rag';
import * as wrappersPkg from 'production-agent-testing-kit/wrappers';
import * as simulatorPkg from 'production-agent-testing-kit/simulator';
import * as prDiffPkg from 'production-agent-testing-kit/pr-diff';
import * as cliPkg from 'production-agent-testing-kit/cli';
import * as refAgentPkg from 'production-agent-testing-kit/reference-agent';

describe('Package Subpath Exports & v1->v2 Parity', () => {
  it('resolves all 18 advertised package.json entrypoints with recommended v2 exports', () => {
    expect(typeof rootPkg.evaluateTraceAssertions).toBe('function');
    expect(typeof rootPkg.FaultInjector).toBe('function');

    expect(typeof assertionsPkg.evaluateTraceAssertions).toBe('function');
    expect(typeof assertionsPkg.assertNoSilentEmptySuccess).toBe('function');

    expect(typeof statsPkg.wilson).toBe('function');
    expect(typeof statsPkg.evaluateSequential).toBe('function');
    expect(typeof statsPkg.wilsonScoreInterval).toBe('function');

    expect(typeof faultsPkg.FaultInjector).toBe('function');
    expect(typeof faultsPkg.withFaults).toBe('function');
    expect(typeof faultsPkg.FakeRecordStore).toBe('function');
    expect(typeof faultsPkg.createTimeoutAfterWriteStub).toBe('function');

    expect(typeof pipelinePkg.redactTrace).toBe('function');
    expect(typeof pipelinePkg.scanForPii).toBe('function');
    expect(typeof pipelinePkg.draftCaseFromTrace).toBe('function');
    expect(typeof pipelinePkg.captureAgentFailure).toBe('function');
    expect(typeof pipelinePkg.scrubSecrets).toBe('function');

    expect(typeof schemasPkg.validateTrace).toBe('function');
    expect(typeof schemasPkg.validateTestCase).toBe('function');
    expect(schemasPkg.SCHEMA_VERSION).toBe(1);

    expect(typeof harnessPkg.TraceRecorder).toBe('function');
    expect(typeof harnessPkg.evaluateTraceAssertions).toBe('function');

    expect(typeof guardrailsPkg.RunBudget.start).toBe('function');
    expect(typeof guardrailsPkg.InMemorySpendLedger).toBe('function');

    expect(typeof comparePkg.releaseGate).toBe('function');
    expect(typeof comparePkg.comparePaired).toBe('function');

    expect(typeof adaptersPkg.agentTraceToTrace).toBe('function');
    expect(typeof adaptersPkg.traceToAgentTrace).toBe('function');

    expect(typeof reportPkg.buildSuiteReport).toBe('function');
    expect(typeof reportPkg.renderReportJson).toBe('function');
    expect(typeof reportPkg.renderJUnitXml).toBe('function');
    expect(typeof reportPkg.renderReportHtml).toBe('function');
    expect(typeof reportPkg.renderMarkdownSummary).toBe('function');

    expect(typeof judgePkg.CachedRubricJudge).toBe('function');
    expect(typeof judgePkg.LlmCassette).toBe('function');
    expect(typeof judgePkg.calibrateJudge).toBe('function');

    expect(typeof ragPkg.evaluateRagAssertions).toBe('function');
    expect(typeof ragPkg.evaluateCitationsGrounded).toBe('function');
    expect(typeof assertionsPkg.evaluateRagAssertions).toBe('function');

    expect(typeof wrappersPkg.instrumentVercelAiTools).toBe('function');
    expect(typeof wrappersPkg.wrapMcpClient).toBe('function');
    expect(typeof wrappersPkg.createAgentSdkHooks).toBe('function');

    expect(typeof simulatorPkg.runSimulatedDialogue).toBe('function');
    expect(typeof simulatorPkg.createClarificationPersona).toBe('function');

    expect(typeof prDiffPkg.compareReports).toBe('function');
    expect(typeof prDiffPkg.renderPrDiffCommentMarkdown).toBe('function');

    expect(typeof cliPkg.runCli).toBe('function');
    expect(typeof refAgentPkg.createReferenceSupportAgent).toBe('function');
    expect(typeof cliPkg.CLI_VERSION).toBe('string');
  });

  it('keeps wilsonScoreInterval (v1) numerically aligned with wilson (v2) and preserves v1 error contracts', () => {
    const z95 = 1.959963984540054;
    for (const [k, n] of [
      [0, 5],
      [1, 1],
      [4, 5],
      [25, 25],
    ] as const) {
      const v1 = statsPkg.wilsonScoreInterval(k, n, 0.95);
      const v2 = statsPkg.wilson(k, n, z95);
      expect(v1.passRate).toBe(v2.rate);
      expect(v1.lowerBound).toBe(v2.low);
      expect(v1.upperBound).toBe(v2.high);
    }

    expect(() => statsPkg.wilsonScoreInterval(0, 0)).toThrow('Total runs must be greater than 0.');
    expect(() => statsPkg.wilsonScoreInterval(6, 5)).toThrow(
      'Successes must be between 0 and total.',
    );
  });

  it('supports FaultInjector class wrapper identically to withFaults', async () => {
    const injector = new faultsPkg.FaultInjector([
      { tool: 'lookup', kind: 'empty_result', onCall: 1 },
    ]);
    const box = injector.apply({
      lookup: async () => ({ id: '1' }),
    });

    const first = await box.tools.lookup({});
    const second = await box.tools.lookup({});

    expect(first).toEqual([]);
    expect(second).toEqual({ id: '1' });
    expect(box.unfired()).toEqual([]);
  });

  it('verifies every types/import/default target in package.json exports exists in dist/', () => {
    const pkgPath = resolve(import.meta.dirname, '../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    const expectedSubpaths = [
      '.',
      './assertions',
      './stats',
      './faults',
      './pipeline',
      './schemas',
      './harness',
      './guardrails',
      './compare',
      './adapters',
      './report',
      './judge',
      './rag',
      './wrappers',
      './simulator',
      './pr-diff',
      './cli',
      './reference-agent',
    ];
    expect(Object.keys(pkg.exports)).toEqual(expectedSubpaths);

    for (const [subpath, targets] of Object.entries(pkg.exports)) {
      for (const [condition, relPath] of Object.entries(targets)) {
        const absPath = resolve(import.meta.dirname, '..', relPath);
        expect(existsSync(absPath), `${subpath} (${condition}) -> ${relPath}`).toBe(true);
      }
    }
  });
});
