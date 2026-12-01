import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { AgentTrace } from './types.js';

export interface CuratedTestCase {
  id: string;
  category: string;
  input: string;
  expectedTrajectory: string[];
  maxSteps?: number;
  criticalTools?: string[];
  notes?: string;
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

function rowToCuratedCase(record: Record<string, string>): CuratedTestCase {
  const id = (record['id'] ?? '').trim();
  const input = (record['input'] ?? '').trim();
  if (!id || !input) {
    throw new Error(`Curated test case row missing required "id" or "input": ${JSON.stringify(record)}`);
  }

  return {
    id,
    category: (record['category'] ?? 'general').trim() || 'general',
    input,
    expectedTrajectory: parseList(record['expected_trajectory']),
    maxSteps: parseOptionalInt(record['max_steps']),
    criticalTools: parseList(record['critical_tools']),
    notes: record['notes']?.trim() || undefined,
  };
}

/**
 * Parses a GitHub-flavored Markdown table into CuratedTestCase objects.
 * Expected columns: id | category | input | expected_trajectory | max_steps | critical_tools | notes
 */
export function parseCuratedMarkdown(markdown: string): CuratedTestCase[] {
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && l.endsWith('|'));

  if (lines.length < 3) {
    return [];
  }

  const splitRow = (line: string): string[] =>
    line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());

  const headers = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  const cases: CuratedTestCase[] = [];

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
