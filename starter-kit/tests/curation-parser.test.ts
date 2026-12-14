import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoSilentEmptySuccess,
  curatedCaseToTemplateTrace,
  loadCuratedCases,
  parseCuratedCsv,
  parseCuratedMarkdown,
  type RegressionTestCase,
} from '../src/index.js';

describe('Collaborative Curation Parser', () => {
  it('loads and parses golden_cases.md', () => {
    const mdPath = resolve(import.meta.dirname, '../test_cases/golden_cases.md');
    const cases = loadCuratedCases(mdPath);

    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(cases[0]).toMatchObject({
      id: 'TC-001',
      category: 'happy-path',
      expectedTrajectory: ['lookup_sku', 'create_order', 'get_order'],
      maxSteps: 5,
      criticalTools: ['lookup_sku', 'create_order'],
    });
    expect(cases[7].expectedTrajectory).toEqual([]);
  });

  it('loads and parses golden_cases.csv with quoted commas', () => {
    const csvPath = resolve(import.meta.dirname, '../test_cases/golden_cases.csv');
    const mdPath = resolve(import.meta.dirname, '../test_cases/golden_cases.md');
    const cases = loadCuratedCases(csvPath);
    const mdCases = loadCuratedCases(mdPath);

    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(cases).toHaveLength(mdCases.length);
    expect(cases[0].criticalTools).toEqual(['lookup_sku', 'create_order']);
    expect(cases[3].notes).toContain('placeholder');
  });

  it('converts a curated case to a template AgentTrace', () => {
    const [first] = parseCuratedMarkdown(`
| id | category | input | expected_trajectory | max_steps |
|---|---|---|---|---|
| T-1 | test | Hello agent | search -> answer | 3 |
`);
    const trace = curatedCaseToTemplateTrace(first);
    expect(trace.traceId).toBe('curated_T-1');
    expect(trace.toolCalls.map((t) => t.name)).toEqual(['search', 'answer']);
  });

  it('throws on malformed CSV/Markdown rows missing id or input', () => {
    expect(() =>
      parseCuratedCsv('id,category,input\n,happy-path,missing id')
    ).toThrowError(/missing required/);
  });

  it('replays sample captured regression JSON and catches the silent failure', () => {
    const regPath = resolve(
      import.meta.dirname,
      '../test_cases/regression_silent_empty_200.json'
    );
    const reg = JSON.parse(readFileSync(regPath, 'utf-8')) as RegressionTestCase;

    expect(() =>
      assertNoSilentEmptySuccess(reg.trace, reg.expectedTrajectory)
    ).toThrowError(/Silent failure detected/);
  });
});
