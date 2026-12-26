import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as rootPkg from 'production-agent-testing-kit';
import * as schemasPkg from 'production-agent-testing-kit/schemas';
import * as faultsPkg from 'production-agent-testing-kit/faults';
import * as statsPkg from 'production-agent-testing-kit/stats';
import * as gradingPkg from 'production-agent-testing-kit/grading';
import * as integrationsPkg from 'production-agent-testing-kit/integrations';
import * as ciPkg from 'production-agent-testing-kit/ci';

describe('Package Subpath Exports', () => {
  it('resolves all 7 advertised package.json entrypoints with expected exports', () => {
    // Curated root essentials
    expect(typeof rootPkg.TraceRecorder).toBe('function');
    expect(typeof rootPkg.evaluateTraceAssertions).toBe('function');
    expect(typeof rootPkg.evaluateTestCase).toBe('function');
    expect(typeof rootPkg.validateTrace).toBe('function');
    expect(typeof rootPkg.FaultInjector).toBe('function');
    expect(typeof rootPkg.withFaults).toBe('function');
    expect(typeof rootPkg.wilson).toBe('function');
    expect(typeof rootPkg.evaluateSequential).toBe('function');
    expect(typeof rootPkg.releaseGate).toBe('function');
    expect(typeof rootPkg.comparePaired).toBe('function');
    expect(typeof rootPkg.RunBudget.start).toBe('function');
    expect(typeof rootPkg.redactTrace).toBe('function');
    expect(typeof rootPkg.scanForPii).toBe('function');
    expect(typeof rootPkg.draftCaseFromTrace).toBe('function');
    // Root is curated (not a blanket re-export of every internal module)
    expect('CachedRubricJudge' in rootPkg).toBe(false);
    expect('renderReportHtml' in rootPkg).toBe(false);
    expect('fromOtelTrace' in rootPkg).toBe(false);

    // ./schemas
    expect(typeof schemasPkg.validateTrace).toBe('function');
    expect(typeof schemasPkg.validateTestCase).toBe('function');
    expect(schemasPkg.SCHEMA_VERSION).toBe(1);
    expect(Array.isArray(schemasPkg.CSV_COLUMNS)).toBe(true);

    // ./faults
    expect(typeof faultsPkg.FaultInjector).toBe('function');
    expect(typeof faultsPkg.withFaults).toBe('function');
    expect(typeof faultsPkg.FakeRecordStore).toBe('function');
    expect(typeof faultsPkg.SideEffectLedger).toBe('function');
    expect(typeof faultsPkg.withHarnessIdempotency).toBe('function');
    expect(typeof faultsPkg.checkStateExpectation).toBe('function');
    expect(typeof faultsPkg.faultContract).toBe('function');

    // ./stats
    expect(typeof statsPkg.wilson).toBe('function');
    expect(typeof statsPkg.evaluateSequential).toBe('function');
    expect(typeof statsPkg.evaluateMultiRun).toBe('function');
    expect(typeof statsPkg.releaseGate).toBe('function');
    expect(typeof statsPkg.comparePaired).toBe('function');
    expect(typeof statsPkg.mcnemarExact).toBe('function');
    expect(typeof statsPkg.triage).toBe('function');

    // ./grading
    expect(typeof gradingPkg.TraceRecorder).toBe('function');
    expect(typeof gradingPkg.evaluateTraceAssertions).toBe('function');
    expect(typeof gradingPkg.CachedRubricJudge).toBe('function');
    expect(typeof gradingPkg.LlmCassette).toBe('function');
    expect(typeof gradingPkg.calibrateJudge).toBe('function');
    expect(typeof gradingPkg.checkJudgeVerbosityBias).toBe('function');
    expect(typeof gradingPkg.evaluateTiered).toBe('function');
    expect(typeof gradingPkg.evaluateRagAssertions).toBe('function');
    expect(typeof gradingPkg.runMutationSuite).toBe('function');
    expect(typeof gradingPkg.evaluateStratifiedMutationSuite).toBe('function');
    expect(typeof gradingPkg.detectLanguage).toBe('function');

    // ./integrations
    expect(typeof integrationsPkg.fromOtelTrace).toBe('function');
    expect(typeof integrationsPkg.fromLangfuseTrace).toBe('function');
    expect(typeof integrationsPkg.fromLangSmithRun).toBe('function');
    expect(typeof integrationsPkg.instrumentVercelAiTools).toBe('function');
    expect(typeof integrationsPkg.wrapMcpClient).toBe('function');
    expect(typeof integrationsPkg.createAgentSdkHooks).toBe('function');
    expect(typeof integrationsPkg.runSimulatedDialogue).toBe('function');
    expect(typeof integrationsPkg.createClarificationPersona).toBe('function');
    expect(typeof integrationsPkg.AgentRecordingStore).toBe('function');

    // ./ci
    expect(typeof ciPkg.buildSuiteReport).toBe('function');
    expect(typeof ciPkg.renderReportJson).toBe('function');
    expect(typeof ciPkg.renderJUnitXml).toBe('function');
    expect(typeof ciPkg.renderReportHtml).toBe('function');
    expect(typeof ciPkg.renderMarkdownSummary).toBe('function');
    expect(typeof ciPkg.compareReports).toBe('function');
    expect(typeof ciPkg.renderPrDiffCommentMarkdown).toBe('function');
    expect(typeof ciPkg.loadResultsHistory).toBe('function');
    expect(typeof ciPkg.RunBudget.start).toBe('function');
    expect(typeof ciPkg.InMemorySpendLedger).toBe('function');
    expect(typeof ciPkg.redactTrace).toBe('function');
    expect(typeof ciPkg.scanFixtureDirectoriesForPii).toBe('function');
    expect(typeof ciPkg.loadCuratedCases).toBe('function');
    expect(typeof ciPkg.renderQaLabellingHtml).toBe('function');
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
      exports: Record<string, string | Record<string, string>>;
      bin?: Record<string, string>;
    };
    const expectedSubpaths = [
      '.',
      './schemas',
      './faults',
      './stats',
      './grading',
      './integrations',
      './ci',
      './package.json',
    ];
    expect(Object.keys(pkg.exports)).toEqual(expectedSubpaths);
    expect(pkg.bin?.['agent-eval']).toBe('./dist/cli.js');
    expect(existsSync(resolve(import.meta.dirname, '../dist/cli.js'))).toBe(true);

    for (const [subpath, targets] of Object.entries(pkg.exports)) {
      if (typeof targets === 'string') {
        const abs = resolve(import.meta.dirname, '..', targets);
        expect(existsSync(abs), `missing ${subpath}: ${targets}`).toBe(true);
        continue;
      }
      for (const [cond, relPath] of Object.entries(targets)) {
        const abs = resolve(import.meta.dirname, '..', relPath);
        expect(existsSync(abs), `missing ${subpath} (${cond}): ${relPath}`).toBe(true);
      }
    }
  });
});

describe('Domain Subpath Exports — Reliability, Attribution, Bias & Importers', () => {
  it('exposes all 4 capability areas cleanly across their domain subpaths', () => {
    expect(typeof statsPkg.passToTheK).toBe('function');
    expect(typeof statsPkg.suitePassToTheK).toBe('function');
    expect(typeof statsPkg.pearsonCorrelation).toBe('function');
    expect(typeof statsPkg.spearmanCorrelation).toBe('function');

    expect(typeof ciPkg.attributeFailure).toBe('function');
    expect(typeof ciPkg.summarizeFailureAttributions).toBe('function');
    expect(typeof ciPkg.buildSuiteReport).toBe('function');
    expect(typeof ciPkg.renderReportHtml).toBe('function');
    expect(typeof ciPkg.renderMarkdownSummary).toBe('function');

    expect(typeof gradingPkg.checkJudgeVerbosityBias).toBe('function');
    expect(typeof gradingPkg.reformatOutputPreserveMeaning).toBe('function');
    expect(typeof gradingPkg.checkJudgeFormatSensitivity).toBe('function');
    expect(typeof gradingPkg.checkPairwisePositionBias).toBe('function');

    expect(typeof integrationsPkg.fromOtelTrace).toBe('function');
    expect(typeof integrationsPkg.fromLangfuseTrace).toBe('function');
    expect(typeof integrationsPkg.fromLangSmithRun).toBe('function');
  });
});
