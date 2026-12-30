import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = resolve(TEST_DIR, '..');
const NODE_MODULES_DIR = existsSync(join(KIT_ROOT, 'node_modules', 'typescript'))
  ? join(KIT_ROOT, 'node_modules')
  : resolve(KIT_ROOT, '../node_modules');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Clean-Room Consumer Packaging Test (npm pack -> isolated install)', () => {
  it('installs packed tarball into an external consumer repo and runs init, tsc, check-pii, check-golden, and report', () => {
    const packDir = makeTempDir('eval-kit-pack-');
    const consumerDir = makeTempDir('eval-kit-consumer-');
    const cacheDir = makeTempDir('eval-kit-npm-cache-');

    const packOut = execFileSync(
      'npm',
      ['pack', `--pack-destination=${packDir}`, `--cache=${cacheDir}`, '--json'],
      { cwd: KIT_ROOT, encoding: 'utf8' },
    );
    const parsedPack = JSON.parse(packOut) as Array<{ filename: string }>;
    const tgzPath = join(packDir, parsedPack[0]!.filename);
    expect(existsSync(tgzPath)).toBe(true);

    const nmDir = join(consumerDir, 'node_modules');
    const pkgDest = join(nmDir, 'production-agent-testing-kit');
    mkdirSync(pkgDest, { recursive: true });
    execFileSync('tar', ['-xzf', tgzPath, '-C', pkgDest, '--strip-components=1']);

    // Provide peer/dev tooling from local node_modules (zero network access)
    for (const dep of ['zod', 'vitest', 'typescript', '@types']) {
      const src = join(NODE_MODULES_DIR, dep);
      if (existsSync(src)) {
        symlinkSync(src, join(nmDir, dep));
      }
    }

    const cliBin = join(pkgDest, 'dist/cli.js');
    const tscBin = join(NODE_MODULES_DIR, 'typescript/bin/tsc');

    // 1. Version
    const version = execFileSync(process.execPath, [cliBin, '--version'], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    expect(version.trim()).toBe('0.1.0');

    // 2. Scaffold external project (level 2 includes Day-1 green eval.config.ts)
    const initOut = execFileSync(process.execPath, [cliBin, 'init', '--dir=.', '--level=2'], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    expect(initOut).toContain('evals/agent.eval.test.ts');
    expect(initOut).toContain('Next steps:');

    // Verify packed examples exclude monorepo-only reference-suite/ and include rag-support-agent/
    expect(existsSync(join(pkgDest, 'examples/reference-suite'))).toBe(false);
    expect(existsSync(join(pkgDest, 'examples/rag-support-agent/rag-agent.eval.test.ts'))).toBe(true);

    // Run scaffolded level-2 eval.config.ts with space-separated flags & NO --target override (must SHIP Day 1)
    const l2Out = execFileSync(
      process.execPath,
      [cliBin, 'report', '--config', 'eval.config.ts', '--out-dir', 'reports-l2', '--enforce-gate'],
      { cwd: consumerDir, encoding: 'utf8' },
    );
    expect(l2Out).toContain('SHIP');

    // 3. Copy shipped eval.config.example.ts + verify all 7 subpath exports under strict tsc + agent-eval report
    cpSync(join(pkgDest, 'eval.config.example.ts'), join(consumerDir, 'eval.config.ts'));
    writeFileSync(
      join(consumerDir, 'evals/subpaths.check.ts'),
      [
        "import { TraceRecorder, FaultInjector, wilson } from 'production-agent-testing-kit';",
        "import { SCHEMA_VERSION, validateTrace } from 'production-agent-testing-kit/schemas';",
        "import { FakeRecordStore, withFaults } from 'production-agent-testing-kit/faults';",
        "import { evaluateSequential, releaseGate } from 'production-agent-testing-kit/stats';",
        "import { CachedRubricJudge, evaluateRagAssertions } from 'production-agent-testing-kit/grading';",
        "import { fromOtelTrace, runSimulatedDialogue } from 'production-agent-testing-kit/integrations';",
        "import { buildSuiteReport, scanFixtureDirectoriesForPii } from 'production-agent-testing-kit/ci';",
        'export const _verify = [TraceRecorder, FaultInjector, wilson, SCHEMA_VERSION, validateTrace, FakeRecordStore, withFaults, evaluateSequential, releaseGate, CachedRubricJudge, evaluateRagAssertions, fromOtelTrace, runSimulatedDialogue, buildSuiteReport, scanFixtureDirectoriesForPii];',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(consumerDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ['eval.config.ts', 'evals/**/*.ts'],
      }),
      'utf8',
    );
    execFileSync(process.execPath, [tscBin, '--noEmit'], { cwd: consumerDir, encoding: 'utf8' });

    // Run eval.config.example.ts WITHOUT --target override — must SHIP on Day 1 (18/18 => 82.4% >= 80%)
    execFileSync(
      process.execPath,
      [cliBin, 'report', '--config=eval.config.ts', '--out-dir=reports', '--enforce-gate'],
      { cwd: consumerDir, encoding: 'utf8' },
    );
    for (const file of [
      'eval-report.json',
      'eval-report.html',
      'eval-report.xml',
      'eval-summary.md',
      'wilson-calculator.html',
    ]) {
      expect(existsSync(join(consumerDir, 'reports', file))).toBe(true);
    }
    expect(readFileSync(join(consumerDir, 'reports/eval-report.html'), 'utf8')).toContain(
      './wilson-calculator.html',
    );

    // 4. check-pii and check-golden pass on the scaffolded consumer project
    const piiOut = execFileSync(process.execPath, [cliBin, 'check-pii'], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    expect(piiOut).toContain('PASS');

    const goldenOut = execFileSync(process.execPath, [cliBin, 'check-golden'], {
      cwd: consumerDir,
      encoding: 'utf8',
    });
    expect(goldenOut).toContain('PASS');
  });
});
