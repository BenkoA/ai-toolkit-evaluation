import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFixtureDirectoriesForPii } from 'production-agent-testing-kit/ci';

export function runPiiCli(argv: string[], cwd = process.cwd()): number {
  const strict = argv.includes('--strict') || argv.includes('--require-cassettes');
  const explicitDirs = argv.filter((a) => !a.startsWith('-'));
  const cassettesDir = resolve(cwd, 'cassettes');
  const hasCassettesDir = existsSync(cassettesDir);
  const targetDirs =
    explicitDirs.length > 0
      ? explicitDirs.map((d) => resolve(cwd, d))
      : [
          resolve(cwd, 'test_cases'),
          ...(hasCassettesDir || strict ? [cassettesDir] : []),
        ];

  const summary = scanFixtureDirectoriesForPii(targetDirs);
  const displayDirs = targetDirs.map((d) => relative(cwd, d) || '.').join(', ');

  if (summary.missingDirs.length > 0) {
    const missing = summary.missingDirs.map((d) => relative(cwd, d) || d).join(', ');
    console.error(`[check:pii] ERROR: Missing target directory/path(s): [${missing}].`);
    return 1;
  }

  const blockingEmpty = summary.emptyDirs.filter(
    (d) => explicitDirs.length > 0 || strict || d !== cassettesDir,
  );
  if (blockingEmpty.length > 0) {
    const empty = blockingEmpty.map((d) => relative(cwd, d) || d).join(', ');
    console.error(`[check:pii] ERROR: 0 scannable fixture files found in [${empty}].`);
    return 1;
  }

  if (summary.scannedFiles === 0) {
    console.error(`[check:pii] ERROR: 0 fixture files found in [${displayDirs}].`);
    return 1;
  }

  if (summary.totalFindings > 0) {
    console.error(
      `[check:pii] BLOCKED: Found ${summary.totalFindings} unredacted PII/secret finding(s) across ${summary.filesWithFindings.length}/${summary.scannedFiles} scanned file(s):`,
    );
    for (const fileResult of summary.filesWithFindings) {
      const relFile = relative(cwd, fileResult.filePath) || fileResult.filePath;
      for (const finding of fileResult.findings) {
        console.error(
          `  - ${relFile} [${finding.rule}] at ${finding.path} (sample: ${finding.sample})`,
        );
      }
    }
    return 1;
  }

  if (explicitDirs.length === 0 && !strict && !hasCassettesDir) {
    console.log(
      `[check:pii] NOTE: Optional directory 'cassettes' not found; pass --strict to require it.`,
    );
  } else if (explicitDirs.length === 0 && !strict && summary.emptyDirs.includes(cassettesDir)) {
    console.log(
      `[check:pii] NOTE: Optional directory 'cassettes' has 0 scannable files; pass --strict to fail on empty.`,
    );
  }

  console.log(
    `[check:pii] PASS: Scanned ${summary.scannedFiles} fixture/cassette file(s) across [${displayDirs}] — 0 unredacted PII or secrets found.`,
  );
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exitCode = runPiiCli(process.argv.slice(2));
}
