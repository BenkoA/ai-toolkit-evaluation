import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFixtureDirectoriesForPii } from 'production-agent-testing-kit/pipeline';

export function runPiiCli(argv: string[], cwd = process.cwd()): number {
  const explicitDirs = argv.filter((a) => !a.startsWith('-'));
  const targetDirs =
    explicitDirs.length > 0
      ? explicitDirs.map((d) => resolve(cwd, d))
      : [
          resolve(cwd, 'test_cases'),
          ...(existsSync(resolve(cwd, 'cassettes')) ? [resolve(cwd, 'cassettes')] : []),
        ];

  const summary = scanFixtureDirectoriesForPii(targetDirs);
  const displayDirs = targetDirs.map((d) => relative(cwd, d) || '.').join(', ');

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
