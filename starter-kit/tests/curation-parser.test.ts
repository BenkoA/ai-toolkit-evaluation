import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateTraceAssertions, validateTrace, type Trace } from 'production-agent-testing-kit';
import {
  loadCuratedCases,
  parseCuratedCsv,
  parseCuratedMarkdown,
} from 'production-agent-testing-kit/ci';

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
    expect(cases[7]!.expectedTrajectory).toEqual([]);
  });

  it('loads and parses golden_cases.csv with quoted commas', () => {
    const csvPath = resolve(import.meta.dirname, '../test_cases/golden_cases.csv');
    const mdPath = resolve(import.meta.dirname, '../test_cases/golden_cases.md');
    const cases = loadCuratedCases(csvPath);
    const mdCases = loadCuratedCases(mdPath);

    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(cases).toHaveLength(mdCases.length);
    expect(cases[0]!.criticalTools).toEqual(['lookup_sku', 'create_order']);
    expect(cases[3]!.notes).toContain('placeholder');
  });

  it('parses inline markdown tables into CuratedTestCase rows', () => {
    const [first] = parseCuratedMarkdown(`
| id | category | input | expected_trajectory | max_steps |
|---|---|---|---|---|
| T-1 | test | Hello agent | search -> answer | 3 |
`);
    expect(first).toMatchObject({
      id: 'T-1',
      category: 'test',
      input: 'Hello agent',
      expectedTrajectory: ['search', 'answer'],
      maxSteps: 3,
    });
  });

  it('throws on malformed CSV/Markdown rows missing id or input', () => {
    expect(() =>
      parseCuratedCsv('id,category,input\n,happy-path,missing id'),
    ).toThrowError(/missing required/);
  });

  it('replays sample captured regression JSON and catches the silent failure', () => {
    const regPath = resolve(
      import.meta.dirname,
      '../test_cases/regression_silent_empty_200.json',
    );
    const trace = JSON.parse(readFileSync(regPath, 'utf-8')) as Trace;
    expect(validateTrace(trace)).toEqual([]);

    const problems = evaluateTraceAssertions(
      trace,
      [{ kind: 'no_silent_empty_success', criticalTools: ['lookup_sku'] }],
      { claimsSuccess: /\bin stock\b/i.test(trace.outcome.finalText) },
    );
    expect(problems.join('\n')).toMatch(/no_silent_empty_success/);
  });
});
