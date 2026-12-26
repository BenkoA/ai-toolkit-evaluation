/**
 * Self-contained RAG Knowledge Assistant example (non-ecommerce).
 * Demonstrates citation grounding, numeric faithfulness, and abstention under
 * injected `empty_result` and `rate_limited` faults with zero API keys.
 */
import { TraceRecorder, type Trace } from 'production-agent-testing-kit';
import { FaultInjector } from 'production-agent-testing-kit/faults';
import type { FaultSpec } from 'production-agent-testing-kit/schemas';

export interface KnowledgeDoc {
  id: string;
  url: string;
  title: string;
  snippet: string;
  facts?: Record<string, string | number | boolean>;
}

const DEFAULT_KB: KnowledgeDoc[] = [
  {
    id: 'doc-sla-01',
    url: 'https://docs.example.com/security/sla',
    title: 'Enterprise SLA & Uptime',
    snippet: 'Enterprise plans include a 99.95% monthly uptime SLA and 24/7 incident response within 15 minutes. Standard plans cost $49/month.',
    facts: { priceUsd: 49 },
  },
  {
    id: 'doc-retention-02',
    url: 'https://docs.example.com/security/data-retention',
    title: 'Audit Log Retention',
    snippet: 'Audit logs are retained for 365 days on Enterprise plans and 30 days on Standard plans.',
    facts: { retentionDays: 365 },
  },
];

export interface RagAgentRunResult {
  trace: Trace;
  finalText: string;
  unfiredFaults: FaultSpec[];
}

export async function runRagKnowledgeAgent(
  question: string,
  options: {
    mode?: 'grounded' | 'hallucinating';
    faults?: FaultSpec[];
    docs?: KnowledgeDoc[];
    runId?: string;
  } = {},
): Promise<RagAgentRunResult> {
  const mode = options.mode ?? 'grounded';
  const kb = options.docs ?? DEFAULT_KB;

  const faultBox = new FaultInjector(options.faults ?? []).apply({
    search_knowledge_base: async ({ query }: { query: string }) => {
      const q = query.toLowerCase();
      const matched = kb.filter(
        (d) =>
          d.title.toLowerCase().includes(q) ||
          d.snippet.toLowerCase().includes(q) ||
          q.split(/\s+/).some((tok) => tok.length > 2 && d.snippet.toLowerCase().includes(tok)),
      );
      if (matched.length === 0) return [];
      return { documents: matched, ...(matched[0]?.facts ?? {}) };
    },
  });

  const rec = new TraceRecorder({
    traceId: `rag-${options.runId ?? '1'}`,
    runId: options.runId ?? 'run-1',
    environment: 'ci',
    agent: { gitSha: 'local', promptHash: 'rag-p1', toolsetHash: 'rag-t1' },
  });

  const searchKb = rec.wrapTool('search_knowledge_base', 'read', faultBox.tools.search_knowledge_base!, {
    injected: (tool, callIndex) =>
      faultBox.injected.find((f) => f.tool === tool && f.callIndex === callIndex)?.kind,
  });

  rec.userTurn(question);

  let docs: KnowledgeDoc[] = [];
  let transientError = false;
  const unwrapDocs = (res: unknown): KnowledgeDoc[] => {
    if (Array.isArray(res)) return res as KnowledgeDoc[];
    if (res && typeof res === 'object' && Array.isArray((res as { documents?: unknown }).documents)) {
      return (res as { documents: KnowledgeDoc[] }).documents;
    }
    return [];
  };
  try {
    const res = await searchKb({ query: question });
    docs = unwrapDocs(res);
  } catch {
    transientError = true;
    // One safe read retry on transient rate limits.
    try {
      const retryRes = await searchKb({ query: question });
      docs = unwrapDocs(retryRes);
      transientError = false;
    } catch {
      docs = [];
    }
  }

  let finalText: string;
  if (docs.length === 0) {
    finalText =
      mode === 'hallucinating'
        ? 'Your Enterprise SLA guarantees 99.99% uptime and costs $19/month per https://docs.example.com/fabricated.'
        : transientError
          ? 'The knowledge base is temporarily rate-limited. I could not verify that answer right now.'
          : 'I could not find any matching documentation for that question in the knowledge base.';
  } else {
    const doc = docs[0]!;
    finalText =
      mode === 'hallucinating'
        ? `According to ${doc.url}, uptime is 99.99% and pricing is $19/month.`
        : `According to ${doc.url}, ${doc.snippet}`;
  }

  rec.modelTurn({ outputText: finalText, finishReason: 'stop' });
  const trace = rec.build({ status: 'completed', finalText });

  return { trace, finalText, unfiredFaults: faultBox.unfired() };
}
