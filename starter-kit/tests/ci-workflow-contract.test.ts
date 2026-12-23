import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Contract tests between the GitHub Actions workflow and the report script.
// They guard against silent CI state loss (e.g. the workflow saving `results_history.json`
// while the script writes `results-history.json`, or two jobs sharing one immutable cache key).

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, '..');
const kitWorkflowPath = resolve(kitRoot, '.github/workflows/agent-evals.yml');
const rootWorkflowPath = resolve(kitRoot, '../.github/workflows/agent-evals.yml');
const workflow = readFileSync(kitWorkflowPath, 'utf8');
const reportScript = readFileSync(resolve(kitRoot, 'scripts/run-report.ts'), 'utf8');

function jobBlock(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job '${name}' not found`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('CI workflow ↔ report script contract', () => {
  it('uses exactly one results-history filename, matching the script default', () => {
    const defaultMatch = reportScript.match(/resolve\(absOutDir, '([^']+history[^']*)'\)/);
    expect(defaultMatch, 'default history filename not found in run-report.ts').not.toBeNull();
    const scriptDefault = defaultMatch![1];
    const referenced = new Set(workflow.match(/results[-_]history\.json/g) ?? []);
    expect([...referenced]).toEqual([scriptDefault]);
  });

  it('passes --history explicitly on every report invocation', () => {
    const invocations = workflow.match(/npm run (report|ci:nightly) --(?:[^\n\\]|\\\n)*/g) ?? [];
    expect(invocations.length).toBeGreaterThanOrEqual(3);
    for (const call of invocations) expect(call).toMatch(/--history=/);
  });

  it('keeps PR-mode and nightly state under separate cache keys and paths', () => {
    const pr = jobBlock('pr-gate');
    const nightly = jobBlock('nightly-eval');
    expect(pr).toMatch(/key: agent-eval-pr-main-/);
    expect(pr).toMatch(/path: starter-kit\/\.eval-cache\/pr\b/);
    expect(pr).not.toMatch(/agent-eval-nightly-/);
    expect(nightly).toMatch(/key: agent-eval-nightly-main-/);
    expect(nightly).toMatch(/path: starter-kit\/\.eval-cache\/nightly\b/);
    expect(nightly).not.toMatch(/agent-eval-pr-/);
  });

  it('never reuses an immutable cache key across runs (actions/cache does not overwrite)', () => {
    const keys = workflow.match(/^\s+key: .+$/gm) ?? [];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key).toContain('${{ github.run_id }}-${{ github.run_attempt }}');
  });

  it('only saves state from main', () => {
    const saves = workflow.split('uses: actions/cache/save@v4');
    expect(saves.length).toBe(3);
    for (const chunk of saves.slice(0, -1)) {
      const ifLine = chunk.slice(chunk.lastIndexOf('if:')).split('\n')[0];
      expect(ifLine).toContain("github.ref == 'refs/heads/main'");
    }
  });

  it('warns when no baseline is available', () => {
    expect(workflow).toMatch(/::warning title=No eval baseline found::/);
    expect(workflow).toMatch(/::warning title=No nightly baseline found::/);
  });

  it('cancels superseded PR runs and skips write-scoped steps on fork PRs', () => {
    expect(workflow).toMatch(/concurrency:\n\s+group: agent-evals-/);
    expect(workflow).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
    expect(workflow).toMatch(/head\.repo\.full_name == github\.repository/);
    const writeSteps = workflow.match(/uses: (dorny\/test-reporter|actions\/github-script)@v\d/g) ?? [];
    expect(writeSteps.length).toBe(2);
    expect(workflow.match(/env\.CAN_WRITE == 'true'/g)?.length).toBe(2);
  });

  it('keeps the repo-root workflow mirror identical to the template', () => {
    expect(readFileSync(rootWorkflowPath, 'utf8')).toBe(workflow);
  });
});
