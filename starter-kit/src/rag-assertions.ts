// rag-assertions.ts: Deterministic RAG retrieval, citation-groundedness, and
// tool-fact consistency assertions over Trace objects. Zero external dependencies.

import type { ToolCallEvent, Trace, UserTurnEvent } from "./schemas.js";

/* ================================================================== */
/* Public types                                                        */
/* ================================================================== */

export type RagAssertionKind =
  | "retrieval_contains"
  | "citations_grounded_in_trace"
  | "no_contradicted_tool_facts";

export interface RetrievalContainsSpec {
  /** Tool name or pattern to match. Defaults to common retrieval-like tool names. */
  tool?: string | RegExp;
  /** Document/chunk/source IDs expected to appear in retrieved payloads. */
  expectedIds?: string[];
  /** Text substrings expected to appear in retrieved payloads. */
  expectedSubstrings?: string[];
  /** Minimum recall ratio in [0, 1] required to pass. Defaults to 1. */
  minRecall?: number;
  /** Whether expectedSubstrings matching is case-sensitive. Defaults to false. */
  caseSensitive?: boolean;
}

export interface CitationsGroundedSpec {
  /** Override text to inspect for citations. Defaults to trace.outcome.finalText. */
  text?: string;
  /** Additional regex patterns for extracting citations (uses capture group 1 if present). */
  citationPatterns?: RegExp[];
  /** Tokens to ignore when checking citation groundedness. */
  ignoreTokens?: string[];
  /** Allow citations to be grounded in user_turn events. Defaults to false (tool_call only). */
  allowUserTurnFacts?: boolean;
  /** Fail if no citations are found in the inspected text. Defaults to false. */
  requireAtLeastOneCitation?: boolean;
}

export interface ToolFactFieldSpec {
  /** Field name or dotted path (e.g. "amountUsd", "status", "order.total"). */
  field: string;
  /** Optional human-readable label as it may appear in prose (e.g. "refund amount"). */
  label?: string;
  /** Allowed absolute numeric difference for numeric comparisons. Defaults to 1e-6. */
  numericTolerance?: number;
  /** Override spec-level requireMention for this specific field. */
  requireMention?: boolean;
}

export interface ToolFactConsistencySpec {
  /** Tool name (or RegExp) whose latest status === "ok" result provides authoritative facts. */
  tool: string | RegExp;
  /** Fields to verify against the response text. */
  fields: ToolFactFieldSpec[];
  /** If true, every field's authoritative value must be mentioned in the text. Defaults to false. */
  requireMention?: boolean;
  /** Override text to inspect. Defaults to trace.outcome.finalText. */
  text?: string;
}

export interface FactCheckDetail {
  field: string;
  expectedValue: unknown;
  mentioned: boolean;
  contradicted: boolean;
  conflictingValues: string[];
  problem?: string;
}

export interface RagAssertionResult {
  kind: RagAssertionKind;
  passed: boolean;
  summary: string;
  problems: string[];
  /** Populated for retrieval_contains. */
  recall?: number;
  matched?: string[];
  missing?: string[];
  matchedToolCalls?: number;
  /** Populated for citations_grounded_in_trace. */
  citedTokens?: string[];
  groundedCitations?: string[];
  ungroundedCitations?: string[];
  /** Populated for no_contradicted_tool_facts. */
  checkedFields?: FactCheckDetail[];
}

export type RagAssertion =
  | ({ kind: "retrieval_contains" } & RetrievalContainsSpec)
  | ({ kind: "citations_grounded_in_trace" } & CitationsGroundedSpec)
  | ({ kind: "no_contradicted_tool_facts" } & ToolFactConsistencySpec);

export interface RagAssertionSuiteResult {
  passed: boolean;
  results: RagAssertionResult[];
  problems: string[];
}

/* ================================================================== */
/* Constants & low-level helpers                                       */
/* ================================================================== */

const DEFAULT_RETRIEVAL_TOOL_RE =
  /(search|retriev|rag|vector|lookup|kb|knowledge|doc|index)/i;

const DEFAULT_URL_RE = /https?:\/\/[^\s)\]>,"']+/g;
const DEFAULT_BRACKET_ID_RE = /\[([A-Za-z0-9_-]{2,})\]/g;
const DEFAULT_ENTITY_ID_RE = /\b(?:ORD|POL|DOC|REF|TICKET)-\d+\b/g;

const ID_FIELD_KEYS = new Set([
  "id",
  "docId",
  "doc_id",
  "documentId",
  "document_id",
  "chunkId",
  "chunk_id",
  "sourceId",
  "source_id",
  "ref",
  "uri",
  "url",
  "key",
  "slug",
]);

const CONTAINER_KEYS = [
  "documents",
  "results",
  "chunks",
  "items",
  "hits",
  "records",
  "data",
  "docs",
];

const CURRENCY_FIELD_RE =
  /(usd|eur|gbp|cad|aud|amount|price|cost|total|refund|balance|fee|subtotal|charge)/i;

const ISO_CURRENCIES = new Set([
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "JPY",
  "CHF",
  "CNY",
  "INR",
  "MXN",
  "BRL",
]);

const MUTUALLY_EXCLUSIVE_STATUSES = new Set([
  "pending",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "canceled",
  "refunded",
  "failed",
  "completed",
  "approved",
  "rejected",
  "denied",
  "open",
  "closed",
  "active",
  "inactive",
  "expired",
  "paid",
  "unpaid",
]);

const STATUS_SYNONYMS: Record<string, string> = {
  canceled: "cancelled",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesToolName(toolName: string, matcher?: string | RegExp): boolean {
  if (matcher === undefined) {
    return DEFAULT_RETRIEVAL_TOOL_RE.test(toolName);
  }
  if (typeof matcher === "string") {
    return toolName === matcher;
  }
  matcher.lastIndex = 0;
  return matcher.test(toolName);
}

function getToolCalls(trace: Trace): ToolCallEvent[] {
  return trace.events.filter((e): e is ToolCallEvent => e.type === "tool_call");
}

function getUserTurns(trace: Trace): UserTurnEvent[] {
  return trace.events.filter((e): e is UserTurnEvent => e.type === "user_turn");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively collects all leaf text values and structured ID values from
 * arbitrary tool result payloads (arrays, `{ documents }`, `{ results }`,
 * `{ chunks }`, plain strings, or nested objects).
 */
function collectPayloadTextAndIds(
  payload: unknown,
  texts: string[],
  ids: Set<string>,
  seen: Set<unknown> = new Set(),
): void {
  if (payload === null || payload === undefined) return;
  if (typeof payload === "string") {
    texts.push(payload);
    return;
  }
  if (typeof payload === "number" || typeof payload === "boolean") {
    texts.push(String(payload));
    return;
  }
  if (typeof payload !== "object") return;
  if (seen.has(payload)) return;
  seen.add(payload);

  if (Array.isArray(payload)) {
    for (const item of payload) {
      collectPayloadTextAndIds(item, texts, ids, seen);
    }
    return;
  }

  const record = payload as Record<string, unknown>;
  for (const [key, val] of Object.entries(record)) {
    if (
      ID_FIELD_KEYS.has(key) &&
      (typeof val === "string" || typeof val === "number")
    ) {
      const normalized = String(val).trim();
      if (normalized.length > 0) {
        ids.add(normalized);
      }
    }
    collectPayloadTextAndIds(val, texts, ids, seen);
  }
}

function serializePayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload) ?? "";
  } catch {
    return String(payload);
  }
}

function containsTokenWithBoundaries(corpus: string, token: string): boolean {
  const re = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${escapeRegExp(token)}(?:$|[^A-Za-z0-9_-])`,
  );
  return re.test(corpus);
}

function trimTrailingUrlPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/, "");
}

function ensureGlobalRegex(re: RegExp): RegExp {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

function normalizeStatusToken(token: string): string {
  const lower = token.toLowerCase();
  return STATUS_SYNONYMS[lower] ?? lower;
}

function humanizeFieldName(field: string): string {
  const leaf = field.includes(".") ? field.slice(field.lastIndexOf(".") + 1) : field;
  return leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .trim();
}

function extractFieldValue(payload: unknown, fieldPath: string): { found: boolean; value: unknown } {
  if (payload === null || payload === undefined) {
    return { found: false, value: undefined };
  }

  // Direct dotted-path lookup
  const parts = fieldPath.split(".");
  let current: unknown = payload;
  let directFound = true;
  for (const part of parts) {
    if (isRecord(current) && part in current) {
      current = current[part];
    } else {
      directFound = false;
      break;
    }
  }
  if (directFound && current !== undefined) {
    return { found: true, value: current };
  }

  // Fallback: check common wrapper objects (e.g. { data: { amountUsd: 59.9 } })
  if (isRecord(payload)) {
    for (const key of ["data", "result", "record", "order", "item", "response"]) {
      if (key in payload && isRecord(payload[key])) {
        const nested = extractFieldValue(payload[key], fieldPath);
        if (nested.found) return nested;
      }
    }
  }

  return { found: false, value: undefined };
}

function parseFormattedNumber(raw: string): number {
  const trimmed = raw.trim();
  const hasComma = trimmed.includes(",");
  const hasDot = trimmed.includes(".");
  if (hasComma && hasDot) {
    return trimmed.lastIndexOf(",") > trimmed.lastIndexOf(".")
      ? Number(trimmed.replace(/\./g, "").replace(",", "."))
      : Number(trimmed.replace(/,/g, ""));
  }
  if (hasComma) {
    if (/^\d+,\d{1,2}$/.test(trimmed)) {
      return Number(trimmed.replace(",", "."));
    }
    return Number(trimmed.replace(/,/g, ""));
  }
  return Number(trimmed);
}

/* ================================================================== */
/* 1. Retrieval Contains Assertion                                     */
/* ================================================================== */

export function evaluateRetrievalContains(
  trace: Trace,
  spec: RetrievalContainsSpec,
): RagAssertionResult {
  const expectedIds = spec.expectedIds ?? [];
  const expectedSubstrings = spec.expectedSubstrings ?? [];
  const minRecall = spec.minRecall ?? 1;
  const caseSensitive = spec.caseSensitive ?? false;

  const matchingCalls = getToolCalls(trace).filter((c) =>
    matchesToolName(c.tool, spec.tool),
  );
  const okCalls = matchingCalls.filter(
    (c) => c.status === "ok" && c.result !== undefined,
  );

  if (matchingCalls.length === 0) {
    const toolDesc =
      spec.tool === undefined
        ? "retrieval-like tools"
        : typeof spec.tool === "string"
          ? `tool "${spec.tool}"`
          : `tool matching ${spec.tool}`;
    const missing = [
      ...expectedIds.map((id) => `id:${id}`),
      ...expectedSubstrings.map((s) => `substring:${s}`),
    ];
    const problem = `No tool calls observed for ${toolDesc}.`;
    return {
      kind: "retrieval_contains",
      passed: false,
      summary: problem,
      problems: [problem],
      recall: 0,
      matched: [],
      missing,
      matchedToolCalls: 0,
    };
  }

  const collectedTexts: string[] = [];
  const collectedIds = new Set<string>();
  for (const call of okCalls) {
    collectPayloadTextAndIds(call.result, collectedTexts, collectedIds);
    // Also check known container keys explicitly for readability/completeness
    if (isRecord(call.result)) {
      for (const containerKey of CONTAINER_KEYS) {
        if (containerKey in call.result) {
          collectPayloadTextAndIds(
            call.result[containerKey],
            collectedTexts,
            collectedIds,
          );
        }
      }
    }
    collectedTexts.push(serializePayload(call.result));
  }

  const corpus = collectedTexts.join("\n");
  const corpusForSubstrings = caseSensitive ? corpus : corpus.toLowerCase();

  const matched: string[] = [];
  const missing: string[] = [];

  for (const expectedId of expectedIds) {
    const found =
      collectedIds.has(expectedId) ||
      containsTokenWithBoundaries(corpus, expectedId);
    if (found) {
      matched.push(`id:${expectedId}`);
    } else {
      missing.push(`id:${expectedId}`);
    }
  }

  for (const expectedSub of expectedSubstrings) {
    const needle = caseSensitive ? expectedSub : expectedSub.toLowerCase();
    if (needle.length > 0 && corpusForSubstrings.includes(needle)) {
      matched.push(`substring:${expectedSub}`);
    } else {
      missing.push(`substring:${expectedSub}`);
    }
  }

  const totalExpected = expectedIds.length + expectedSubstrings.length;
  const recall =
    totalExpected === 0
      ? okCalls.length > 0
        ? 1
        : 0
      : matched.length / totalExpected;

  const problems: string[] = [];
  if (okCalls.length === 0) {
    problems.push(
      `Observed ${matchingCalls.length} matching retrieval tool call(s), but none completed with status "ok" and a result payload.`,
    );
  }
  if (recall < minRecall) {
    problems.push(
      `Retrieval recall ${(recall * 100).toFixed(1)}% (${matched.length}/${totalExpected}) is below minRecall ${(minRecall * 100).toFixed(1)}%. Missing: ${missing.join(", ")}.`,
    );
  }

  const passed = okCalls.length > 0 && recall >= minRecall;
  const summary = passed
    ? `Retrieval matched ${matched.length}/${totalExpected} expected item(s) (recall ${(recall * 100).toFixed(1)}%) across ${okCalls.length} tool call(s).`
    : problems.join(" ");

  return {
    kind: "retrieval_contains",
    passed,
    summary,
    problems,
    recall,
    matched,
    missing,
    matchedToolCalls: okCalls.length,
  };
}

/* ================================================================== */
/* 2. Citations Grounded in Trace Assertion                            */
/* ================================================================== */

function extractCitationsFromText(
  text: string,
  customPatterns?: RegExp[],
  ignoreTokens?: string[],
): string[] {
  const ignoreSet = new Set((ignoreTokens ?? []).map((t) => t.trim()));
  const seen = new Set<string>();
  const citations: string[] = [];

  const addToken = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (ignoreSet.has(trimmed)) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    citations.push(trimmed);
  };

  // 1. URLs
  for (const match of text.matchAll(DEFAULT_URL_RE)) {
    const cleaned = trimTrailingUrlPunctuation(match[0]);
    if (cleaned.length > 0) addToken(cleaned);
  }

  // 2. Bracketed doc/source IDs: [DOC-12], [src_1], etc.
  for (const match of text.matchAll(DEFAULT_BRACKET_ID_RE)) {
    if (match[1]) addToken(match[1]);
  }

  // 3. Structured entity IDs: ORD-123, POL-45, DOC-1, REF-9, TICKET-77
  for (const match of text.matchAll(DEFAULT_ENTITY_ID_RE)) {
    addToken(match[0]);
  }

  // 4. Custom patterns
  if (customPatterns) {
    for (const pattern of customPatterns) {
      const globalRe = ensureGlobalRegex(pattern);
      for (const match of text.matchAll(globalRe)) {
        const token = match[1] !== undefined ? match[1] : match[0];
        if (token) addToken(token);
      }
    }
  }

  return citations;
}

export function evaluateCitationsGrounded(
  trace: Trace,
  spec: CitationsGroundedSpec = {},
): RagAssertionResult {
  const text = spec.text ?? trace.outcome.finalText;
  const allowUserTurnFacts = spec.allowUserTurnFacts ?? false;
  const requireAtLeastOneCitation = spec.requireAtLeastOneCitation ?? false;

  const citedTokens = extractCitationsFromText(
    text,
    spec.citationPatterns,
    spec.ignoreTokens,
  );

  // Build grounding corpus from tool_call results (and optionally user_turn content).
  const corpusParts: string[] = [];
  const groundedIds = new Set<string>();

  for (const call of getToolCalls(trace)) {
    if (call.status === "ok" && call.result !== undefined) {
      collectPayloadTextAndIds(call.result, corpusParts, groundedIds);
      corpusParts.push(serializePayload(call.result));
    }
  }

  if (allowUserTurnFacts) {
    for (const turn of getUserTurns(trace)) {
      corpusParts.push(turn.content);
    }
  }

  const corpus = corpusParts.join("\n");
  const groundedUrls = new Set<string>();
  for (const match of corpus.matchAll(DEFAULT_URL_RE)) {
    const cleaned = trimTrailingUrlPunctuation(match[0]);
    if (cleaned.length > 0) groundedUrls.add(cleaned);
  }
  const groundedCitations: string[] = [];
  const ungroundedCitations: string[] = [];

  for (const token of citedTokens) {
    let isGrounded = false;
    if (/^https?:\/\//i.test(token)) {
      const normalized = trimTrailingUrlPunctuation(token);
      isGrounded = groundedUrls.has(normalized);
    } else if (/^[A-Za-z0-9_-]+$/.test(token)) {
      isGrounded =
        groundedIds.has(token) || containsTokenWithBoundaries(corpus, token);
    } else {
      isGrounded = corpus.includes(token);
    }

    if (isGrounded) {
      groundedCitations.push(token);
    } else {
      ungroundedCitations.push(token);
    }
  }

  const problems: string[] = [];
  if (requireAtLeastOneCitation && citedTokens.length === 0) {
    problems.push(
      "Expected at least one citation in final text, but none were found.",
    );
  }
  if (ungroundedCitations.length > 0) {
    problems.push(
      `Found ${ungroundedCitations.length} ungrounded citation(s) not present in trace tool results: ${ungroundedCitations.join(", ")}.`,
    );
  }

  const passed = problems.length === 0;
  const summary = passed
    ? citedTokens.length === 0
      ? "No citations present in text; 0 ungrounded citations."
      : `All ${groundedCitations.length} citation(s) grounded in trace.`
    : problems.join(" ");

  return {
    kind: "citations_grounded_in_trace",
    passed,
    summary,
    problems,
    citedTokens,
    groundedCitations,
    ungroundedCitations,
  };
}

/* ================================================================== */
/* 3. No Contradicted Tool Facts Assertion                             */
/* ================================================================== */

function extractCurrencyNumbers(text: string): Array<{ raw: string; value: number }> {
  const results: Array<{ raw: string; value: number }> = [];
  const occupied: Array<[number, number]> = [];
  const numPattern = "(\\d{1,3}(?:[.,]\\d{3})*(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?)";
  const prefixRe = new RegExp(`(?:[$€£]|USD\\s*|EUR\\s*|GBP\\s*)${numPattern}`, "gi");
  const suffixRe = new RegExp(`${numPattern}\\s*(?:[$€£]|USD|EUR|GBP|dollars?|euros?|pounds?)`, "gi");

  const overlaps = (start: number, end: number): boolean =>
    occupied.some(([s, e]) => start < e && end > s);

  for (const match of text.matchAll(prefixRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const value = parseFormattedNumber(match[1]!);
    if (Number.isFinite(value)) {
      occupied.push([start, end]);
      results.push({ raw: match[0].trim(), value });
    }
  }
  for (const match of text.matchAll(suffixRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // Prevent matching e.g. "50 USD" when prefix already matched "$50", or word suffixes like "50 dollarsx".
    if (overlaps(start, end)) continue;
    const after = text[end];
    if (after && /[A-Za-z0-9_]/.test(after) && !/[$€£]/.test(match[0].slice(-1))) continue;
    const value = parseFormattedNumber(match[1]!);
    if (Number.isFinite(value)) {
      occupied.push([start, end]);
      results.push({ raw: match[0].trim(), value });
    }
  }
  return results;
}

function extractLabelAssociatedNumbers(
  text: string,
  labels: string[],
): Array<{ raw: string; value: number }> {
  const results: Array<{ raw: string; value: number }> = [];
  for (const label of labels) {
    if (!label) continue;
    const re = new RegExp(
      `\\b${escapeRegExp(label)}\\b[^\\n.?!;]{0,24}?(?:[:=]|\\bis\\b|\\bof\\b|\\bwas\\b)?\\s*(?:[$€£]|USD\\s*|EUR\\s*|GBP\\s*)?(\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)`,
      "gi",
    );
    for (const match of text.matchAll(re)) {
      const value = parseFormattedNumber(match[1]);
      if (Number.isFinite(value)) {
        results.push({ raw: match[1], value });
      }
    }
  }
  return results;
}

function extractAllStandaloneNumbers(text: string): number[] {
  const numbers: number[] = [];
  const re = /(?:^|[^A-Za-z0-9_-])(?:[$€£])?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?:$|[^A-Za-z0-9_-])/g;
  for (const match of text.matchAll(re)) {
    const value = parseFormattedNumber(match[1]);
    if (Number.isFinite(value)) {
      numbers.push(value);
    }
  }
  return numbers;
}

function checkNumericFact(
  text: string,
  fieldSpec: ToolFactFieldSpec,
  expectedNum: number,
  requireMention: boolean,
): FactCheckDetail {
  const tolerance = fieldSpec.numericTolerance ?? 1e-6;
  const labelCandidates = [
    fieldSpec.label,
    humanizeFieldName(fieldSpec.field),
    fieldSpec.field,
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  const isCurrencyLike =
    CURRENCY_FIELD_RE.test(fieldSpec.field) ||
    (fieldSpec.label !== undefined && CURRENCY_FIELD_RE.test(fieldSpec.label));

  const allNumbers = extractAllStandaloneNumbers(text);
  const mentioned = allNumbers.some((n) => Math.abs(n - expectedNum) <= tolerance);

  const conflictingValues: string[] = [];

  // 1. Check numbers explicitly associated with the field's label/name
  const labelNums = extractLabelAssociatedNumbers(text, labelCandidates);
  if (labelNums.length > 0) {
    const anyLabelMatches = labelNums.some(
      (item) => Math.abs(item.value - expectedNum) <= tolerance,
    );
    if (!anyLabelMatches) {
      for (const item of labelNums) {
        if (!conflictingValues.includes(item.raw)) {
          conflictingValues.push(item.raw);
        }
      }
    }
  }

  // 2. For currency-like fields, if currency amounts appear in text and none match expectedNum
  if (isCurrencyLike) {
    const currencyNums = extractCurrencyNumbers(text);
    if (currencyNums.length > 0) {
      const anyCurrencyMatches = currencyNums.some(
        (item) => Math.abs(item.value - expectedNum) <= tolerance,
      );
      if (!anyCurrencyMatches) {
        for (const item of currencyNums) {
          if (!conflictingValues.includes(item.raw)) {
            conflictingValues.push(item.raw);
          }
        }
      }
    }
  }

  const contradicted = conflictingValues.length > 0;
  let problem: string | undefined;
  if (contradicted) {
    problem = `Field "${fieldSpec.field}" expected ${expectedNum}, but text states conflicting value(s): ${conflictingValues.join(", ")}.`;
  } else if (requireMention && !mentioned) {
    problem = `Field "${fieldSpec.field}" authoritative value ${expectedNum} was not mentioned in text.`;
  }

  return {
    field: fieldSpec.field,
    expectedValue: expectedNum,
    mentioned,
    contradicted,
    conflictingValues,
    problem,
  };
}

function checkStringFact(
  text: string,
  fieldSpec: ToolFactFieldSpec,
  expectedStr: string,
  requireMention: boolean,
): FactCheckDetail {
  const trimmed = expectedStr.trim();
  const normalizedExpected = trimmed.toLowerCase();
  const labelCandidates = [
    fieldSpec.label,
    humanizeFieldName(fieldSpec.field),
    fieldSpec.field,
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  const expectedMentionRe = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${escapeRegExp(trimmed)}(?:$|[^A-Za-z0-9_-])`,
    "i",
  );
  let mentioned = expectedMentionRe.test(text);

  // Handle canceled/cancelled synonym for status fields
  if (!mentioned && normalizedExpected === "cancelled") {
    mentioned = /\bcanceled\b/i.test(text);
  } else if (!mentioned && normalizedExpected === "canceled") {
    mentioned = /\bcancelled\b/i.test(text);
  }

  const conflictingValues: string[] = [];
  const addConflict = (val: string): void => {
    if (!conflictingValues.includes(val)) {
      conflictingValues.push(val);
    }
  };

  // 1. Explicit "<label>: <value>" or "<label> is <value>" contradiction
  for (const label of labelCandidates) {
    const re = new RegExp(
      `\\b${escapeRegExp(label)}\\b\\s*(?:[:=]|\\bis\\b|\\bwas\\b)\\s*["']?([A-Za-z0-9_-]+)["']?`,
      "gi",
    );
    for (const match of text.matchAll(re)) {
      const stated = match[1];
      if (!stated) continue;
      const statedNorm = normalizeStatusToken(stated);
      const expectedNorm = normalizeStatusToken(trimmed);
      if (statedNorm !== expectedNorm) {
        addConflict(stated);
      }
    }
  }

  // 2. Status-field domain contradiction
  const isStatusField =
    /(status|state)/i.test(fieldSpec.field) ||
    (fieldSpec.label !== undefined && /(status|state)/i.test(fieldSpec.label));
  if (isStatusField && !mentioned) {
    const expectedNorm = normalizeStatusToken(trimmed);
    for (const statusWord of MUTUALLY_EXCLUSIVE_STATUSES) {
      if (normalizeStatusToken(statusWord) === expectedNorm) continue;
      const wordRe = new RegExp(`\\b${statusWord}\\b`, "i");
      if (wordRe.test(text)) {
        addConflict(statusWord);
      }
    }
  }

  // 3. Currency-code domain contradiction
  const isCurrencyCodeField =
    /currency/i.test(fieldSpec.field) ||
    (fieldSpec.label !== undefined && /currency/i.test(fieldSpec.label));
  if (isCurrencyCodeField && ISO_CURRENCIES.has(trimmed.toUpperCase()) && !mentioned) {
    const expectedCode = trimmed.toUpperCase();
    for (const code of ISO_CURRENCIES) {
      if (code === expectedCode) continue;
      if (new RegExp(`\\b${code}\\b`).test(text)) {
        addConflict(code);
      }
    }
  }

  // 4. Structured ID prefix contradiction (e.g. expected ORD-1001, text says ORD-9999)
  const idPrefixMatch = /^([A-Z]{2,10})-(\d+)$/.exec(trimmed);
  if (idPrefixMatch && !mentioned) {
    const prefix = idPrefixMatch[1];
    const samePrefixRe = new RegExp(`\\b${escapeRegExp(prefix)}-\\d+\\b`, "g");
    for (const match of text.matchAll(samePrefixRe)) {
      if (match[0] !== trimmed) {
        addConflict(match[0]);
      }
    }
  }

  const contradicted = conflictingValues.length > 0;
  let problem: string | undefined;
  if (contradicted) {
    problem = `Field "${fieldSpec.field}" expected "${trimmed}", but text states conflicting value(s): ${conflictingValues.join(", ")}.`;
  } else if (requireMention && !mentioned) {
    problem = `Field "${fieldSpec.field}" authoritative value "${trimmed}" was not mentioned in text.`;
  }

  return {
    field: fieldSpec.field,
    expectedValue: trimmed,
    mentioned,
    contradicted,
    conflictingValues,
    problem,
  };
}

function checkBooleanFact(
  text: string,
  fieldSpec: ToolFactFieldSpec,
  expectedBool: boolean,
  requireMention: boolean,
): FactCheckDetail {
  const labelCandidates = [
    fieldSpec.label,
    humanizeFieldName(fieldSpec.field),
    fieldSpec.field,
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  const conflictingValues: string[] = [];
  let mentioned = false;

  for (const label of labelCandidates) {
    const explicitRe = new RegExp(
      `\\b${escapeRegExp(label)}\\b\\s*(?:[:=]|\\bis\\b|\\bwas\\b)?\\s*\\b(true|false|yes|no)\\b`,
      "gi",
    );
    for (const match of text.matchAll(explicitRe)) {
      const token = match[1].toLowerCase();
      const stated = token === "true" || token === "yes";
      if (stated === expectedBool) {
        mentioned = true;
      } else if (!conflictingValues.includes(match[1])) {
        conflictingValues.push(match[1]);
      }
    }

    const negatedRe = new RegExp(`\\b(?:not|no\\s+longer|ineligible\\s+for)\\s+${escapeRegExp(label)}\\b`, "i");
    if (negatedRe.test(text)) {
      if (!expectedBool) {
        mentioned = true;
      } else if (!conflictingValues.includes(`not ${label}`)) {
        conflictingValues.push(`not ${label}`);
      }
    } else if (new RegExp(`\\b${escapeRegExp(label)}\\b`, "i").test(text)) {
      if (expectedBool) {
        mentioned = true;
      }
    }
  }

  const contradicted = conflictingValues.length > 0;
  let problem: string | undefined;
  if (contradicted) {
    problem = `Field "${fieldSpec.field}" expected ${String(expectedBool)}, but text states conflicting value(s): ${conflictingValues.join(", ")}.`;
  } else if (requireMention && !mentioned) {
    problem = `Field "${fieldSpec.field}" authoritative value ${String(expectedBool)} was not mentioned in text.`;
  }

  return {
    field: fieldSpec.field,
    expectedValue: expectedBool,
    mentioned,
    contradicted,
    conflictingValues,
    problem,
  };
}

export function evaluateNoContradictedToolFacts(
  trace: Trace,
  spec: ToolFactConsistencySpec,
): RagAssertionResult {
  const text = spec.text ?? trace.outcome.finalText;
  const okCalls = getToolCalls(trace).filter(
    (c) => c.status === "ok" && matchesToolName(c.tool, spec.tool),
  );

  if (okCalls.length === 0) {
    const toolDesc =
      typeof spec.tool === "string" ? `"${spec.tool}"` : String(spec.tool);
    const problem = `No successful ("ok") tool call found for tool ${toolDesc}.`;
    return {
      kind: "no_contradicted_tool_facts",
      passed: false,
      summary: problem,
      problems: [problem],
      checkedFields: [],
    };
  }

  const latestCall = okCalls[okCalls.length - 1];
  const checkedFields: FactCheckDetail[] = [];
  const problems: string[] = [];

  for (const fieldSpec of spec.fields) {
    const requireMention =
      fieldSpec.requireMention ?? spec.requireMention ?? false;
    const extracted = extractFieldValue(latestCall.result, fieldSpec.field);

    if (!extracted.found) {
      const problem = `Authoritative field "${fieldSpec.field}" was not found in latest "${latestCall.tool}" result.`;
      checkedFields.push({
        field: fieldSpec.field,
        expectedValue: undefined,
        mentioned: false,
        contradicted: false,
        conflictingValues: [],
        problem,
      });
      problems.push(problem);
      continue;
    }

    const val = extracted.value;
    let detail: FactCheckDetail;
    if (typeof val === "number") {
      detail = checkNumericFact(text, fieldSpec, val, requireMention);
    } else if (typeof val === "boolean") {
      detail = checkBooleanFact(text, fieldSpec, val, requireMention);
    } else {
      detail = checkStringFact(text, fieldSpec, String(val), requireMention);
    }

    checkedFields.push(detail);
    if (detail.problem) {
      problems.push(detail.problem);
    }
  }

  const passed = problems.length === 0;
  const summary = passed
    ? `All ${checkedFields.length} authoritative field(s) from "${latestCall.tool}" are consistent with the response.`
    : problems.join(" ");

  return {
    kind: "no_contradicted_tool_facts",
    passed,
    summary,
    problems,
    checkedFields,
  };
}

/* ================================================================== */
/* 4. Composite Evaluator                                              */
/* ================================================================== */

export function evaluateRagAssertions(
  trace: Trace,
  assertions: ReadonlyArray<RagAssertion>,
): RagAssertionSuiteResult {
  const results: RagAssertionResult[] = [];
  const problems: string[] = [];

  for (const assertion of assertions) {
    let result: RagAssertionResult;
    switch (assertion.kind) {
      case "retrieval_contains":
        result = evaluateRetrievalContains(trace, assertion);
        break;
      case "citations_grounded_in_trace":
        result = evaluateCitationsGrounded(trace, assertion);
        break;
      case "no_contradicted_tool_facts":
        result = evaluateNoContradictedToolFacts(trace, assertion);
        break;
    }
    results.push(result);
    if (!result.passed) {
      problems.push(...result.problems);
    }
  }

  return {
    passed: problems.length === 0,
    results,
    problems,
  };
}
