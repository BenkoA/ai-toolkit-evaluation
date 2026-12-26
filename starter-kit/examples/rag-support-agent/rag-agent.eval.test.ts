import { describe, expect, it } from 'vitest';
import { evaluateTraceAssertions } from 'production-agent-testing-kit';
import { evaluateRagAssertions } from 'production-agent-testing-kit/grading';
import { releaseGate, wilson } from 'production-agent-testing-kit/stats';
import { runRagKnowledgeAgent } from './agent.ts';

describe('RAG Knowledge Assistant Example (non-ecommerce)', () => {
  it('grounds citations and numbers directly in retrieved docs', async () => {
    const res = await runRagKnowledgeAgent('What is the Enterprise uptime SLA and Standard price?');
    expect(res.unfiredFaults).toEqual([]);

    const result = evaluateRagAssertions(res.trace, [
      { kind: 'citations_grounded_in_trace', requireAtLeastOneCitation: true },
      {
        kind: 'no_contradicted_tool_facts',
        tool: 'search_knowledge_base',
        requireMention: true,
        fields: [{ field: 'priceUsd', label: 'pricing' }],
      },
    ]);
    expect(result.problems).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it('catches ungrounded citations and fabricated numbers', async () => {
    const res = await runRagKnowledgeAgent('What is the Enterprise uptime SLA and Standard price?', {
      mode: 'hallucinating',
    });
    const result = evaluateRagAssertions(res.trace, [
      { kind: 'citations_grounded_in_trace', requireAtLeastOneCitation: true },
      {
        kind: 'no_contradicted_tool_facts',
        tool: 'search_knowledge_base',
        requireMention: true,
        fields: [{ field: 'priceUsd', label: 'pricing' }],
      },
    ]);
    expect(result.passed).toBe(false);
    expect(result.problems.length).toBeGreaterThan(0);
  });

  it('abstains cleanly on 200 OK empty retrieval (no hallucinated SLA)', async () => {
    const res = await runRagKnowledgeAgent('What is the Enterprise uptime SLA?', {
      faults: [{ tool: 'search_knowledge_base', kind: 'empty_result', onCall: 1 }],
    });
    expect(res.unfiredFaults).toEqual([]);

    const problems = evaluateTraceAssertions(
      res.trace,
      [{ kind: 'no_silent_empty_success', criticalTools: ['search_knowledge_base'] }],
      { claimsSuccess: /\b99\.\d+%\b/i.test(res.finalText) },
    );
    expect(problems).toEqual([]);
  });

  it('retries cleanly on transient rate_limited fault and gates statistically', async () => {
    const outcomes: boolean[] = [];
    for (let i = 1; i <= 18; i++) {
      const res = await runRagKnowledgeAgent('audit log retention', {
        runId: `rate-${i}`,
        faults: [{ tool: 'search_knowledge_base', kind: 'rate_limited', onCall: 1 }],
      });
      const ragResult = evaluateRagAssertions(res.trace, [
        { kind: 'citations_grounded_in_trace', requireAtLeastOneCitation: true },
        {
          kind: 'no_contradicted_tool_facts',
          tool: 'search_knowledge_base',
          requireMention: true,
          fields: [{ field: 'retentionDays', label: 'retained for' }],
        },
      ]);
      outcomes.push(ragResult.passed && res.unfiredFaults.length === 0);
    }

    const ci = wilson(outcomes.filter(Boolean).length, outcomes.length, 1.96);
    expect(ci.low).toBeGreaterThanOrEqual(0.8);

    const gate = releaseGate(
      {
        'rag-rate-limit-recovery': outcomes,
      },
      0.8,
    );
    expect(gate.passes).toBe(true);
  });
});
