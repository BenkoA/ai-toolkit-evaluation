import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { AgentTrace } from './types.js';

export type CuratedCaseStatus = 'promoted' | 'quarantined';
export type CuratedCaseSeverity = 'blocker' | 'standard' | 'exploratory';

export interface CuratedTestCase {
  id: string;
  category: string;
  input: string;
  expectedTrajectory: string[];
  maxSteps?: number;
  criticalTools?: string[];
  notes?: string;
  severity?: CuratedCaseSeverity;
  status?: CuratedCaseStatus;
  seedId?: string;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'none') return [];
  const separator = trimmed.includes('->') ? '->' : ',';
  return trimmed
    .split(separator)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseSeverity(raw: string | undefined): CuratedCaseSeverity | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'blocker' || v === 'standard' || v === 'exploratory') return v;
  return undefined;
}

function parseStatus(raw: string | undefined): CuratedCaseStatus | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'promoted' || v === 'quarantined') return v;
  return undefined;
}

function rowToCuratedCase(record: Record<string, string>): CuratedTestCase {
  const id = (record['id'] ?? '').trim();
  const input = (record['input'] ?? '').trim();
  if (!id || !input) {
    throw new Error(`Curated test case row missing required "id" or "input": ${JSON.stringify(record)}`);
  }

  const severity = parseSeverity(record['severity']);
  const status = parseStatus(record['status']);
  const rawSeed = record['seed_id']?.trim();
  const seedId = rawSeed && rawSeed !== '-' && rawSeed.toLowerCase() !== 'none' ? rawSeed : undefined;

  return {
    id,
    category: (record['category'] ?? 'general').trim() || 'general',
    input,
    expectedTrajectory: parseList(record['expected_trajectory']),
    maxSteps: parseOptionalInt(record['max_steps']),
    criticalTools: parseList(record['critical_tools']),
    notes: record['notes']?.trim() || undefined,
    ...(severity !== undefined ? { severity } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(seedId !== undefined ? { seedId } : {}),
  };
}

/**
 * Parses GitHub-flavored Markdown table(s) into CuratedTestCase objects.
 * Supports core columns (`id | category | input | expected_trajectory | max_steps | critical_tools | notes`)
 * as well as extended golden metadata (`severity | status | seed_id`), ignoring non-case summary tables.
 */
export function parseCuratedMarkdown(markdown: string): CuratedTestCase[] {
  const rawLines = markdown.split(/\r?\n/).map((l) => l.trim());
  const blocks: string[][] = [];
  let currentBlock: string[] = [];

  for (const line of rawLines) {
    if (line.startsWith('|') && line.endsWith('|')) {
      currentBlock.push(line);
    } else if (currentBlock.length > 0) {
      blocks.push(currentBlock);
      currentBlock = [];
    }
  }
  if (currentBlock.length > 0) {
    blocks.push(currentBlock);
  }

  const splitRow = (line: string): string[] =>
    line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.replace(/\\\|/g, '|').trim());

  const cases: CuratedTestCase[] = [];

  for (const lines of blocks) {
    if (lines.length < 3) continue;
    const headers = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
    if (blocks.length > 1 && (!headers.includes('id') || !headers.includes('input'))) {
      continue;
    }

    for (let i = 1; i < lines.length; i++) {
      const cells = splitRow(lines[i]);
      // Skip Markdown separator row like | --- | :---: |
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        continue;
      }
      const record: Record<string, string> = {};
      headers.forEach((header, idx) => {
        record[header] = cells[idx] ?? '';
      });
      cases.push(rowToCuratedCase(record));
    }
  }

  return cases;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Parses a CSV file (e.g. exported from Google Sheets or Excel by PM/QA)
 * into CuratedTestCase objects.
 */
export function parseCuratedCsv(csv: string): CuratedTestCase[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return [];
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  const cases: CuratedTestCase[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i]);
    const record: Record<string, string> = {};
    headers.forEach((header, idx) => {
      record[header] = cells[idx] ?? '';
    });
    cases.push(rowToCuratedCase(record));
  }

  return cases;
}

/**
 * Loads curated test cases from a `.md` or `.csv` file.
 */
export function loadCuratedCases(filePath: string): CuratedTestCase[] {
  const content = readFileSync(filePath, 'utf-8');
  const ext = extname(filePath).toLowerCase();

  if (ext === '.md' || ext === '.markdown') {
    return parseCuratedMarkdown(content);
  }
  if (ext === '.csv') {
    return parseCuratedCsv(content);
  }

  throw new Error(`Unsupported curated test case format "${ext}". Expected .md or .csv.`);
}

/**
 * Converts a CuratedTestCase into a baseline AgentTrace template for runner wiring.
 */
export function curatedCaseToTemplateTrace(curated: CuratedTestCase): AgentTrace {
  return {
    traceId: `curated_${curated.id}`,
    input: curated.input,
    finalReply: '',
    claimsSuccess: false,
    totalSteps: curated.expectedTrajectory.length,
    toolCalls: curated.expectedTrajectory.map((name) => ({
      name,
      args: {},
      status: 'ok',
    })),
    modelTurns: [],
    metadata: {
      category: curated.category,
      notes: curated.notes,
    },
  };
}
