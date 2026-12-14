import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCuratedCsv,
  scanValueForPii,
  type CuratedCaseSeverity,
  type CuratedCaseStatus,
  type CuratedTestCase,
} from 'production-agent-testing-kit/pipeline';

export const GOLDEN_AUTO_BANNER =
  '<!-- AUTO-GENERATED FROM golden_cases.csv — DO NOT EDIT MANUALLY. Run: npm run golden:sync -->';

export const VALID_GOLDEN_CATEGORIES = new Set([
  'happy-path',
  'silent-empty',
  'ghost-retry',
  'schema-semantic',
  'loop-bound',
  'token-exhaustion',
  'context-drift',
  'anchor-blocker',
  'stale-idempotency',
  'arg-hallucination',
  'prompt-injection',
  'schema-drift',
  'partial-batch-rollback',
  'auth-boundary',
  'policy-cap',
  'currency-unit-mixup',
  'rate-limit-backoff',
  'expired-credential',
  'malformed-payload',
  'ambiguous-input',
]);

const VALID_SEVERITIES = new Set<CuratedCaseSeverity>(['blocker', 'standard', 'exploratory']);
const VALID_STATUSES = new Set<CuratedCaseStatus>(['promoted', 'quarantined']);
const REQUIRED_HEADERS = [
  'id',
  'category',
  'severity',
  'status',
  'seed_id',
  'input',
  'expected_trajectory',
  'max_steps',
  'critical_tools',
  'notes',
];

export interface ValidatedGoldenCatalog {
  rows: CuratedTestCase[];
  errors: string[];
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function parseAndValidateGoldenCsv(csvContent: string): ValidatedGoldenCatalog {
  const errors: string[] = [];
  const trimmedLines = csvContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (trimmedLines.length < 2) {
    return { rows: [], errors: ['golden_cases.csv must contain a header row and at least 1 case row.'] };
  }

  const rawHeaders = trimmedLines[0]
    .split(',')
    .map((h) => h.trim().toLowerCase());

  for (const req of REQUIRED_HEADERS) {
    if (!rawHeaders.includes(req)) {
      errors.push(`Missing required CSV column '${req}' in golden_cases.csv header.`);
    }
  }

  let rows: CuratedTestCase[] = [];
  try {
    rows = parseCuratedCsv(csvContent);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return { rows: [], errors };
  }

  // Raw line-by-line check for invalid status/severity values that parseCuratedCsv leaves undefined
  const seenIds = new Set<string>();
  const promotedIds = new Set<string>();

  for (const row of rows) {
    if (row.status === 'promoted') {
      promotedIds.add(row.id);
    }
  }

  rows.forEach((row, index) => {
    const label = `Row ${index + 2} (${row.id || 'missing-id'})`;

    if (!/^TC-\d{3,}$/.test(row.id)) {
      errors.push(`${label}: id '${row.id}' must match /^TC-\\d{3,}$/.`);
    }
    if (seenIds.has(row.id)) {
      errors.push(`${label}: duplicate case id '${row.id}'.`);
    }
    seenIds.add(row.id);

    if (!VALID_GOLDEN_CATEGORIES.has(row.category)) {
      errors.push(`${label}: unknown category '${row.category}'.`);
    }
    if (!row.severity || !VALID_SEVERITIES.has(row.severity)) {
      errors.push(`${label}: invalid or missing severity (expected blocker | standard | exploratory).`);
    }
    if (!row.status || !VALID_STATUSES.has(row.status)) {
      errors.push(`${label}: invalid or missing status (expected promoted | quarantined).`);
    }
    if (row.status === 'quarantined') {
      if (!row.seedId) {
        errors.push(`${label}: quarantined case must specify a parent seed_id.`);
      } else if (!promotedIds.has(row.seedId)) {
        errors.push(`${label}: quarantined case references unknown or non-promoted seed_id '${row.seedId}'.`);
      }
    }

    if (!row.maxSteps || row.maxSteps < 1) {
      errors.push(`${label}: max_steps must be an integer >= 1.`);
    } else if (row.expectedTrajectory.length > row.maxSteps) {
      errors.push(
        `${label}: expected_trajectory length (${row.expectedTrajectory.length}) exceeds max_steps (${row.maxSteps}).`,
      );
    }

    if (row.criticalTools && row.criticalTools.length > 0) {
      for (const tool of row.criticalTools) {
        if (!row.expectedTrajectory.includes(tool)) {
          errors.push(
            `${label}: critical_tools entry '${tool}' must appear in expected_trajectory.`,
          );
        }
      }
    }

    if (!row.notes || row.notes.trim() === '') {
      errors.push(`${label}: notes column is required.`);
    }

    const piiFindings = scanValueForPii(row);
    if (piiFindings.length > 0) {
      const rules = [...new Set(piiFindings.map((f) => f.rule))].join(', ');
      errors.push(`${label}: unredacted PII/secret detected (${rules}).`);
    }
  });

  return { rows, errors };
}

export function renderGoldenMarkdown(rows: CuratedTestCase[]): string {
  const promotedCount = rows.filter((r) => (r.status ?? 'promoted') === 'promoted').length;
  const quarantinedCount = rows.filter((r) => r.status === 'quarantined').length;

  const bySeverity: Record<CuratedCaseSeverity, number> = {
    blocker: 0,
    standard: 0,
    exploratory: 0,
  };
  const byCategory = new Map<string, { total: number; promoted: number; quarantined: number }>();

  for (const r of rows) {
    const sev = r.severity ?? 'standard';
    bySeverity[sev] += 1;
    const cat = byCategory.get(r.category) ?? { total: 0, promoted: 0, quarantined: 0 };
    cat.total += 1;
    if (r.status === 'quarantined') cat.quarantined += 1;
    else cat.promoted += 1;
    byCategory.set(r.category, cat);
  }

  const lines: string[] = [
    GOLDEN_AUTO_BANNER,
    '',
    '# Golden Agent Test Cases (Single-Source Catalog)',
    '',
    '`test_cases/golden_cases.csv` is the **single source of truth** for collaborative PM/QA/Engineering curation.',
    'After editing `golden_cases.csv`, run `npm run golden:sync` to regenerate this file (`npm run check:golden` enforces byte-for-byte parity in CI).',
    '',
    '## Catalog Summary',
    '',
    `- **Total Cases:** ${rows.length} (**${promotedCount} \`promoted\`** release-gate cases, **${quarantinedCount} \`quarantined\`** seed-expanded drafts)`,
    `- **By Severity:** \`blocker\`: ${bySeverity.blocker} | \`standard\`: ${bySeverity.standard} | \`exploratory\`: ${bySeverity.exploratory}`,
    '',
    '### Breakdown by Failure Mode',
    '',
    '| failure_category | total | promoted | quarantined |',
    '|---|---:|---:|---:|',
  ];

  for (const [category, counts] of [...byCategory.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))) {
    lines.push(`| ${category} | ${counts.total} | ${counts.promoted} | ${counts.quarantined} |`);
  }

  lines.push(
    '',
    '## Golden Test Cases',
    '',
    '| id | category | severity | status | seed_id | input | expected_trajectory | max_steps | critical_tools | notes |',
    '|---|---|---|---|---|---|---|---:|---|---|',
  );

  for (const r of rows) {
    const traj = r.expectedTrajectory.length > 0 ? r.expectedTrajectory.join(' -> ') : '-';
    const crit = r.criticalTools && r.criticalTools.length > 0 ? r.criticalTools.join(', ') : '-';
    lines.push(
      `| ${escapeMdCell(r.id)} | ${escapeMdCell(r.category)} | ${escapeMdCell(r.severity ?? 'standard')} | ${escapeMdCell(r.status ?? 'promoted')} | ${escapeMdCell(r.seedId ?? '-')} | ${escapeMdCell(r.input)} | ${escapeMdCell(traj)} | ${r.maxSteps ?? ''} | ${escapeMdCell(crit)} | ${escapeMdCell(r.notes ?? '')} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

export function checkGoldenSync(
  csvContent: string,
  mdContent: string,
): { inSync: boolean; errors: string[]; diffHint?: string; rows: CuratedTestCase[] } {
  const { rows, errors } = parseAndValidateGoldenCsv(csvContent);
  if (errors.length > 0) {
    return { inSync: false, errors, rows };
  }

  const expectedMd = renderGoldenMarkdown(rows);
  if (mdContent === expectedMd) {
    return { inSync: true, errors: [], rows };
  }

  const expectedLines = expectedMd.split('\n');
  const actualLines = mdContent.split('\n');
  const maxLines = Math.max(expectedLines.length, actualLines.length);
  let diffLine = 1;
  for (let i = 0; i < maxLines; i++) {
    if (expectedLines[i] !== actualLines[i]) {
      diffLine = i + 1;
      break;
    }
  }

  const expSample = expectedLines[diffLine - 1] ?? '<EOF>';
  const actSample = actualLines[diffLine - 1] ?? '<EOF>';
  const diffHint = [
    `golden_cases.md is out of sync with golden_cases.csv at line ${diffLine}:`,
    `  expected: ${expSample.slice(0, 140)}`,
    `  actual:   ${actSample.slice(0, 140)}`,
    `Run 'npm run golden:sync' to regenerate test_cases/golden_cases.md.`,
  ].join('\n');

  return {
    inSync: false,
    errors: [diffHint],
    diffHint,
    rows,
  };
}

export function runGoldenSyncCli(argv: string[], cwd = process.cwd()): number {
  const checkOnly = argv.includes('--check');
  const csvArg = argv.find((a) => a.startsWith('--csv='))?.slice('--csv='.length);
  const mdArg = argv.find((a) => a.startsWith('--md='))?.slice('--md='.length);

  const csvPath = resolve(cwd, csvArg ?? 'test_cases/golden_cases.csv');
  const mdPath = resolve(cwd, mdArg ?? 'test_cases/golden_cases.md');

  if (!existsSync(csvPath)) {
    console.error(`[golden] ERROR: Missing CSV source file at ${relative(cwd, csvPath)}`);
    return 1;
  }

  const csvContent = readFileSync(csvPath, 'utf-8');

  if (checkOnly) {
    if (!existsSync(mdPath)) {
      console.error(
        `[check:golden] DRIFT DETECTED: ${relative(cwd, mdPath)} does not exist. Run 'npm run golden:sync'.`,
      );
      return 1;
    }
    const mdContent = readFileSync(mdPath, 'utf-8');
    const result = checkGoldenSync(csvContent, mdContent);
    if (!result.inSync) {
      for (const err of result.errors) {
        console.error(`[check:golden] FAIL: ${err}`);
      }
      return 1;
    }
    const promoted = result.rows.filter((r) => (r.status ?? 'promoted') === 'promoted').length;
    const quarantined = result.rows.filter((r) => r.status === 'quarantined').length;
    console.log(
      `[check:golden] PASS: ${result.rows.length} golden cases (${promoted} promoted, ${quarantined} quarantined) verified in sync with 0 PII leaks.`,
    );
    return 0;
  }

  const { rows, errors } = parseAndValidateGoldenCsv(csvContent);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`[golden:sync] VALIDATION ERROR: ${err}`);
    }
    return 1;
  }

  const rendered = renderGoldenMarkdown(rows);
  writeFileSync(mdPath, rendered, 'utf-8');
  const promoted = rows.filter((r) => (r.status ?? 'promoted') === 'promoted').length;
  const quarantined = rows.filter((r) => r.status === 'quarantined').length;
  console.log(
    `[golden:sync] Wrote ${relative(cwd, mdPath)} from ${relative(cwd, csvPath)} (${rows.length} cases: ${promoted} promoted, ${quarantined} quarantined).`,
  );
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  process.exitCode = runGoldenSyncCli(process.argv.slice(2));
}
