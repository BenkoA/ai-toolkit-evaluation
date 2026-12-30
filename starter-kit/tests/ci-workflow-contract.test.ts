import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// Contract tests between the GitHub Actions workflow and the report script.
// They guard against silent CI state loss (e.g. the workflow saving `results_history.json`
// while the script writes `results-history.json`, or two jobs sharing one immutable cache key).

const here = dirname(fileURLToPath(import.meta.url));
const kitRoot = resolve(here, '..');
const kitWorkflowPath = resolve(kitRoot, '.github/workflows/agent-evals.yml');
const rootWorkflowPath = resolve(kitRoot, '../.github/workflows/agent-evals.yml');
const workflow = readFileSync(kitWorkflowPath, 'utf8');
const reportScript = readFileSync(resolve(kitRoot, 'src/run-report.ts'), 'utf8');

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
    const invocations =
      workflow.match(/(?:npm run (?:report|ci:nightly) --|node scripts\/run-report\.ts)(?:[^\n\\]|\\\n)*/g) ?? [];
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

  it('validates stryker.config.mjs parses cleanly and every mutate target exists in src/', async () => {
    const configPath = resolve(kitRoot, 'stryker.config.mjs');
    expect(existsSync(configPath)).toBe(true);
    const mod = (await import(pathToFileURL(configPath).href)) as {
      default: {
        testRunner: string;
        mutate: string[];
        reporters: string[];
        jsonReporter?: { fileName: string };
        thresholds: { high: number; low: number; break: number };
      };
    };
    const cfg = mod.default;
    expect(cfg.testRunner).toBe('vitest');
    expect(Array.isArray(cfg.mutate)).toBe(true);
    expect(cfg.mutate.length).toBeGreaterThanOrEqual(5);
    for (const relPath of cfg.mutate) {
      expect(relPath.startsWith('src/')).toBe(true);
      expect(existsSync(resolve(kitRoot, relPath)), `missing mutate target: ${relPath}`).toBe(true);
    }
    expect(cfg.reporters).toEqual(expect.arrayContaining(['clear-text', 'progress', 'json']));
    expect(cfg.jsonReporter?.fileName).toBe('reports/mutation-report.json');
    expect(cfg.thresholds).toEqual({ high: 80, low: 65, break: 60 });
  });

  it('defines prepack and single-build ci:pr in starter-kit/package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(kitRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.prepack).toBe('npm run build');
    const ciPr = pkg.scripts['ci:pr'] ?? '';
    const buildCalls = ciPr.match(/\bnpm run build\b/g) ?? [];
    expect(buildCalls.length).toBe(1);
    expect(ciPr).not.toMatch(/\bnpm run (check:pii|check:golden|check:judge|report)\b/);
  });

  it('provides a reusable composite GitHub Action at action/action.yml', () => {
    const actionPath = resolve(kitRoot, '../action/action.yml');
    expect(existsSync(actionPath)).toBe(true);
    const actionYml = readFileSync(actionPath, 'utf8');
    expect(actionYml).toMatch(/using:\s*'composite'/);
    expect(actionYml).toContain('--history=');
    expect(actionYml).toContain('--config=');
    expect(actionYml).toMatch(/head\.repo\.full_name == github\.repository/);
    // Security & Day-1 usability guarantees
    expect(actionYml).not.toMatch(/\bnpx agent-eval\b/);
    expect(actionYml).toContain('production-agent-testing-kit');
    expect(actionYml).toContain('npm ci');
    expect(actionYml).toContain('SHIP');
    expect(actionYml).toContain('BLOCK');
    // Protected eval-file guard inputs wired safely via env: (never raw expression interpolation in script:)
    expect(actionYml).toContain('protect-eval-files:');
    expect(actionYml).toContain('protected-eval-paths:');
    expect(actionYml).toContain('eval-approval-label:');
    expect(actionYml).toMatch(/PROTECTED_EVAL_PATHS:\s*\$\{\{\s*inputs\.protected-eval-paths\s*\}\}/);
    expect(actionYml).toMatch(/EVAL_APPROVAL_LABEL:\s*\$\{\{\s*inputs\.eval-approval-label\s*\}\}/);
    expect(actionYml).toContain('process.env.PROTECTED_EVAL_PATHS');
    expect(actionYml).toContain('process.env.EVAL_APPROVAL_LABEL');
  });

  it('keeps docs/wilson-calculator.html and starter-kit/tools/wilson-calculator.html byte-for-byte identical', () => {
    const docsCalcPath = resolve(kitRoot, '../docs/wilson-calculator.html');
    const kitCalcPath = resolve(kitRoot, 'tools/wilson-calculator.html');
    expect(existsSync(docsCalcPath)).toBe(true);
    expect(existsSync(kitCalcPath)).toBe(true);
    expect(readFileSync(docsCalcPath)).toEqual(readFileSync(kitCalcPath));
  });

  it('provides a provenance-enabled release workflow, safe dry_run default, and workspace root package.json', () => {
    const releasePath = resolve(kitRoot, '../.github/workflows/release.yml');
    expect(existsSync(releasePath)).toBe(true);
    const releaseYml = readFileSync(releasePath, 'utf8');
    expect(releaseYml).toMatch(/id-token:\s*write/);
    expect(releaseYml).toContain('npm publish --provenance');
    expect(releaseYml).toMatch(/dry_run:[\s\S]*?default:\s*true/);
    expect(releaseYml).toContain('MAJOR_TAG=');

    const rootPkgPath = resolve(kitRoot, '../package.json');
    expect(existsSync(rootPkgPath)).toBe(true);
    const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8')) as {
      private?: boolean;
      workspaces?: string[];
    };
    expect(rootPkg.private).toBe(true);
    expect(rootPkg.workspaces).toContain('starter-kit');
    expect(existsSync(resolve(kitRoot, '../package-lock.json'))).toBe(true);
    expect(workflow).toContain('cache-dependency-path: package-lock.json');
    expect(workflow).not.toContain('cache-dependency-path: starter-kit/package-lock.json');
    expect(releaseYml).toContain('cache-dependency-path: package-lock.json');

    const changesetConfigPath = resolve(kitRoot, '../.changeset/config.json');
    expect(existsSync(changesetConfigPath)).toBe(true);
    const changesetConfig = JSON.parse(readFileSync(changesetConfigPath, 'utf8')) as {
      baseBranch?: string;
      access?: string;
      commit?: boolean;
    };
    expect(changesetConfig.baseBranch).toBe('main');
    expect(changesetConfig.access).toBe('public');
    expect(changesetConfig.commit).toBe(false);
  });

  it('runs a Node 22/24 test matrix, workflow linting, and nightly Stryker mutation testing', () => {
    const matrix = jobBlock('test-matrix');
    expect(matrix).toMatch(/node-version:\s*\['22',\s*'24'\]/);
    const lint = jobBlock('workflow-lint');
    expect(lint).toContain('actionlint');
    const nightly = jobBlock('nightly-eval');
    expect(nightly).toContain('npm run test:mutate');
    expect(nightly).toContain('continue-on-error: true');
    expect(nightly).toContain('starter-kit/reports/trend-dashboard.html');
    expect(nightly).toContain('starter-kit/reports/mutation-report.json');
  });
});
