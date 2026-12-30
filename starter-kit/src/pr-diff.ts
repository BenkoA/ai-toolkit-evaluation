// pr-diff.ts: sticky PR regression diff & actionable "newly broken cases" blame report.
// Pure functions, zero external dependencies, erasable TypeScript.

import {
  compareMutationKillRates,
  type GateKillRateRegression,
} from './mutations.js';
import type { FailureLayer } from './pipeline.js';
import type { EvalCaseReport, EvalSuiteReport } from './report.js';
import type { Priority } from './schemas.js';

export const DEFAULT_STICKY_MARKER = '<!-- production-agent-testing-kit:pr-diff -->';

const EPS = 1e-9;

const PRIORITY_RANK: Record<Priority, number> = {
  blocker: 0,
  standard: 1,
  exploratory: 2,
};

const LAYER_LABELS: Record<FailureLayer, string> = {
  retrieval_context: 'Retrieval / Context',
  tool_contract: 'Tool Contract',
  trajectory_loop: 'Trajectory Loop',
  model_truncation: 'Model Truncation',
  guardrail_budget: 'Guardrail / Budget',
  rubric_or_prompt: 'Rubric / Prompt',
};

export interface CaseRegressionEntry {
  id: string;
  title: string;
  priority: Priority;
  baselinePassRate: number;
  candidatePassRate: number;
  delta: number;
  baselinePasses?: number;
  baselineTotal?: number;
  candidatePasses?: number;
  candidateTotal?: number;
  baselinePassPowerK: number;
  candidatePassPowerK: number;
  primaryFailureLayer?: FailureLayer;
  remediation?: string;
  failureReasons: string[];
}

export interface PrRegressionDiffOptions {
  /** Minimum pass-rate drop/gain (0..1) to flag as regressed/fixed. Default: 0.05 (5 pts). */
  regressionThresholdPts?: number;
  /** Whether any blocker case regression forces a BLOCK verdict. Default: true. */
  blockOnBlockerRegression?: boolean;
  /** Suite-level pass-rate drop (0..1) that forces a BLOCK verdict. Default: 0.03 (3 pts). */
  blockOnSuiteRateDropPts?: number;
  /** Whether any per-gate mutant kill-rate drop or removed gate forces BLOCK. Default: true. */
  blockOnKillRateDrop?: boolean;
  /** Maximum allowed drop in per-gate mutant kill rate (0..1). Default: 0. */
  maxAllowedKillRateDrop?: number;
}

export interface PrRegressionDiffReport {
  verdict: 'PASS' | 'BLOCK';
  reasons: string[];
  baselineSuiteName: string;
  candidateSuiteName: string;
  sharedCases: number;
  addedCases: string[];
  removedCases: string[];
  newlyBroken: CaseRegressionEntry[];
  newlyFixed: CaseRegressionEntry[];
  caseComparisons?: CaseRegressionEntry[];
  newlyFlaky: string[];
  blockerRegressions: string[];
  killRateRegressions?: GateKillRateRegression[];
  removedMutationGates?: string[];
  metricsDelta: {
    suiteRateDelta: number;
    rawRunRateDelta: number;
    passPowerKDelta: number;
    costDeltaUsd: number;
    p95LatencyDeltaMs: number;
  };
  dominantRegressionLayer: FailureLayer | null;
  topRemediation: string | null;
}

export interface RenderPrDiffMarkdownOptions {
  /** HTML comment marker placed on line 1 for sticky PR comment updates. */
  stickyMarker?: string;
  /** Optional link to the full HTML/JSON evaluation report artifact. */
  reportUrl?: string;
}

function casePassPowerK(c: EvalCaseReport): number {
  return c.passPowerK.unbiased ?? c.passPowerK.plugin;
}

function suitePassPowerK(r: EvalSuiteReport): number {
  return r.totals.passPowerK.unbiasedMean ?? r.totals.passPowerK.pluginMean;
}

function resolvePrimaryAttribution(
  c: EvalCaseReport,
): { layer?: FailureLayer; remediation?: string } {
  const primaryLayer = c.primaryFailureLayer ?? c.failureAttributions[0]?.layer;
  if (!primaryLayer) {
    return {};
  }
  const matching =
    c.failureAttributions.find((attr) => attr.layer === primaryLayer) ??
    c.failureAttributions[0];
  return {
    layer: primaryLayer,
    remediation: matching?.remediation,
  };
}

function toRegressionEntry(
  base: EvalCaseReport,
  cand: EvalCaseReport,
): CaseRegressionEntry {
  const { layer, remediation } = resolvePrimaryAttribution(cand);
  const entry: CaseRegressionEntry = {
    id: cand.id,
    title: cand.title,
    priority: cand.priority,
    baselinePassRate: base.passRate,
    candidatePassRate: cand.passRate,
    delta: cand.passRate - base.passRate,
    baselinePasses: base.passes,
    baselineTotal: base.total,
    candidatePasses: cand.passes,
    candidateTotal: cand.total,
    baselinePassPowerK: casePassPowerK(base),
    candidatePassPowerK: casePassPowerK(cand),
    failureReasons: [...cand.failureReasons],
  };
  if (layer !== undefined) {
    entry.primaryFailureLayer = layer;
  }
  if (remediation !== undefined) {
    entry.remediation = remediation;
  }
  return entry;
}

function computeDominantRegressionLayer(
  newlyBroken: ReadonlyArray<CaseRegressionEntry>,
): { dominantRegressionLayer: FailureLayer | null; topRemediation: string | null } {
  const counts = new Map<
    FailureLayer,
    { count: number; blockerCount: number; absDelta: number; remediation: string | null }
  >();

  for (const entry of newlyBroken) {
    if (!entry.primaryFailureLayer) continue;
    const prev = counts.get(entry.primaryFailureLayer) ?? {
      count: 0,
      blockerCount: 0,
      absDelta: 0,
      remediation: null,
    };
    prev.count += 1;
    if (entry.priority === 'blocker') prev.blockerCount += 1;
    prev.absDelta += Math.abs(entry.delta);
    if (!prev.remediation && entry.remediation) {
      prev.remediation = entry.remediation;
    }
    counts.set(entry.primaryFailureLayer, prev);
  }

  if (counts.size === 0) {
    return { dominantRegressionLayer: null, topRemediation: null };
  }

  const ranked = [...counts.entries()].sort((a, b) => {
    if (b[1].count !== a[1].count) return b[1].count - a[1].count;
    if (b[1].blockerCount !== a[1].blockerCount) return b[1].blockerCount - a[1].blockerCount;
    if (Math.abs(b[1].absDelta - a[1].absDelta) > EPS) return b[1].absDelta - a[1].absDelta;
    return a[0].localeCompare(b[0]);
  });

  const [layer, stats] = ranked[0]!;
  return {
    dominantRegressionLayer: layer,
    topRemediation: stats.remediation,
  };
}

/**
 * Compares a baseline `EvalSuiteReport` (e.g. `main`) against a candidate PR report
 * and produces a structured regression diff with actionable per-case blame attribution.
 */
export function compareReports(
  baseline: EvalSuiteReport,
  candidate: EvalSuiteReport,
  opts: PrRegressionDiffOptions = {},
): PrRegressionDiffReport {
  const regressionThresholdPts = opts.regressionThresholdPts ?? 0.05;
  const blockOnBlockerRegression = opts.blockOnBlockerRegression ?? true;
  const blockOnSuiteRateDropPts = opts.blockOnSuiteRateDropPts ?? 0.03;
  const blockOnKillRateDrop = opts.blockOnKillRateDrop ?? true;
  const maxAllowedKillRateDrop = opts.maxAllowedKillRateDrop ?? 0;

  if (!Number.isFinite(regressionThresholdPts) || regressionThresholdPts < 0) {
    throw new RangeError(
      `regressionThresholdPts must be a finite number >= 0, got ${regressionThresholdPts}`,
    );
  }
  if (!Number.isFinite(blockOnSuiteRateDropPts) || blockOnSuiteRateDropPts < 0) {
    throw new RangeError(
      `blockOnSuiteRateDropPts must be a finite number >= 0, got ${blockOnSuiteRateDropPts}`,
    );
  }

  const baselineById = new Map<string, EvalCaseReport>();
  for (const c of baseline.cases) {
    baselineById.set(c.id, c);
  }
  const candidateById = new Map<string, EvalCaseReport>();
  for (const c of candidate.cases) {
    candidateById.set(c.id, c);
  }

  const addedCases: string[] = [];
  const removedCases: string[] = [];
  const newlyBroken: CaseRegressionEntry[] = [];
  const newlyFixed: CaseRegressionEntry[] = [];
  const caseComparisons: CaseRegressionEntry[] = [];
  const newlyFlaky: string[] = [];
  const blockerRegressions: string[] = [];
  let sharedCases = 0;

  for (const base of baseline.cases) {
    if (!candidateById.has(base.id)) {
      removedCases.push(base.id);
    }
  }

  for (const cand of candidate.cases) {
    const base = baselineById.get(cand.id);
    if (!base) {
      addedCases.push(cand.id);
      continue;
    }

    sharedCases += 1;

    const wasFullPassNowFails =
      base.passRate >= 1 - EPS && cand.passRate < 1 - EPS;
    const droppedPastThreshold =
      base.passRate - cand.passRate >= regressionThresholdPts - EPS &&
      cand.passRate < base.passRate - EPS;

    const wasFailingNowFullPass =
      base.passRate < 1 - EPS && cand.passRate >= 1 - EPS;
    const improvedPastThreshold =
      cand.passRate - base.passRate >= regressionThresholdPts - EPS &&
      cand.passRate > base.passRate + EPS;

    const entry = toRegressionEntry(base, cand);
    caseComparisons.push(entry);

    if (wasFullPassNowFails || droppedPastThreshold) {
      newlyBroken.push(entry);
    } else if (wasFailingNowFullPass || improvedPastThreshold) {
      newlyFixed.push(entry);
    }

    if (
      cand.priority === 'blocker' &&
      (wasFullPassNowFails || droppedPastThreshold || cand.passRate < base.passRate - EPS)
    ) {
      blockerRegressions.push(cand.id);
    }

    if (base.triageLabel === 'consistent_pass' && cand.triageLabel === 'flaky') {
      newlyFlaky.push(cand.id);
    }
  }

  newlyBroken.sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    if (Math.abs(a.delta - b.delta) > EPS) return a.delta - b.delta;
    return a.id.localeCompare(b.id);
  });

  newlyFixed.sort((a, b) => {
    if (Math.abs(b.delta - a.delta) > EPS) return b.delta - a.delta;
    return a.id.localeCompare(b.id);
  });

  caseComparisons.sort((a, b) => {
    if (Math.abs(a.delta - b.delta) > EPS) return a.delta - b.delta;
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    return a.id.localeCompare(b.id);
  });

  const metricsDelta = {
    suiteRateDelta: candidate.totals.overallPassRate - baseline.totals.overallPassRate,
    rawRunRateDelta: candidate.totals.rawRunPassRate - baseline.totals.rawRunPassRate,
    passPowerKDelta: suitePassPowerK(candidate) - suitePassPowerK(baseline),
    costDeltaUsd: candidate.totals.costUsd - baseline.totals.costUsd,
    p95LatencyDeltaMs: candidate.totals.latencyMs.p95 - baseline.totals.latencyMs.p95,
  };

  const reasons: string[] = [];
  if (blockOnBlockerRegression && blockerRegressions.length > 0) {
    reasons.push(
      `Blocker regression(s) detected (${blockerRegressions.length}): ${blockerRegressions.join(', ')}`,
    );
  }
  if (
    metricsDelta.suiteRateDelta < -EPS &&
    -metricsDelta.suiteRateDelta >= blockOnSuiteRateDropPts - EPS
  ) {
    reasons.push(
      `Suite pass rate dropped by ${(-metricsDelta.suiteRateDelta * 100).toFixed(1)} pts (block threshold: ${(blockOnSuiteRateDropPts * 100).toFixed(1)} pts)`,
    );
  }

  let killRateRegressions: GateKillRateRegression[] | undefined;
  let removedMutationGates: string[] | undefined;
  const baselineGates = baseline.mutationSummary?.byGate;
  const candidateGates = candidate.mutationSummary?.byGate;
  if (baselineGates && candidateGates) {
    const cmp = compareMutationKillRates(baselineGates, candidateGates, {
      maxAllowedDrop: maxAllowedKillRateDrop,
    });
    if (cmp.regressions.length > 0) killRateRegressions = cmp.regressions;
    if (cmp.removedGates.length > 0) removedMutationGates = cmp.removedGates;
    if (blockOnKillRateDrop && !cmp.passed) {
      if (cmp.regressions.length > 0) {
        const list = cmp.regressions
          .map(
            (r) =>
              `${r.gateId} (${(r.baselineKillRate * 100).toFixed(1)}% -> ${(r.candidateKillRate * 100).toFixed(1)}%)`,
          )
          .join(', ');
        reasons.push(`Mutation gate kill-rate regression(s): ${list}`);
      }
      if (cmp.removedGates.length > 0) {
        reasons.push(`Mutation gate(s) removed: ${cmp.removedGates.join(', ')}`);
      }
    }
  }

  const verdict: 'PASS' | 'BLOCK' = reasons.length > 0 ? 'BLOCK' : 'PASS';
  const { dominantRegressionLayer, topRemediation } =
    computeDominantRegressionLayer(newlyBroken);

  return {
    verdict,
    reasons,
    baselineSuiteName: baseline.suiteName,
    candidateSuiteName: candidate.suiteName,
    sharedCases,
    addedCases,
    removedCases,
    newlyBroken,
    newlyFixed,
    caseComparisons,
    newlyFlaky,
    blockerRegressions,
    ...(killRateRegressions ? { killRateRegressions } : {}),
    ...(removedMutationGates ? { removedMutationGates } : {}),
    metricsDelta,
    dominantRegressionLayer,
    topRemediation,
  };
}

function normalizeStickyMarker(marker?: string): string {
  if (!marker || !marker.trim()) {
    return DEFAULT_STICKY_MARKER;
  }
  const trimmed = marker.trim();
  if (trimmed.startsWith('<!--') && trimmed.endsWith('-->')) {
    return trimmed;
  }
  const sanitized = trimmed.replaceAll('-->', '--&gt;');
  return `<!-- ${sanitized} -->`;
}

function escapeMarkdownInline(text: string): string {
  return text
    .replace(/\r?\n+/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

function escapeMarkdownCell(text: string): string {
  return escapeMarkdownInline(text).replace(/\|/g, '\\|');
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatSignedPts(delta: number): string {
  const pts = delta * 100;
  if (Math.abs(pts) < 0.05) return '0.0 pts';
  return `${pts > 0 ? '+' : ''}${pts.toFixed(1)} pts`;
}

function formatSignedUsd(deltaUsd: number): string {
  if (Math.abs(deltaUsd) < 1e-6) return '$0.0000';
  const sign = deltaUsd > 0 ? '+' : '-';
  return `${sign}$${Math.abs(deltaUsd).toFixed(4)}`;
}

function formatSignedMs(deltaMs: number): string {
  const rounded = Math.round(deltaMs);
  if (rounded === 0) return '0 ms';
  return `${rounded > 0 ? '+' : ''}${rounded} ms`;
}

function formatLayer(layer?: FailureLayer | null): string {
  if (!layer) return 'Unattributed';
  return `${LAYER_LABELS[layer]} (\`${layer}\`)`;
}

/**
 * Renders a GitHub PR sticky markdown comment with verdict banner, KPI delta table,
 * actionable regressed-case blame table, and lists of fixed/flaky/added/removed cases.
 */
export function renderPrDiffCommentMarkdown(
  diff: PrRegressionDiffReport,
  opts: RenderPrDiffMarkdownOptions = {},
): string {
  const marker = normalizeStickyMarker(opts.stickyMarker);
  const verdictBadge = diff.verdict === 'PASS' ? 'PASS' : 'BLOCK';
  const verdictIcon = diff.verdict === 'PASS' ? '✅' : '🛑';

  const lines: string[] = [
    marker,
    `## ${verdictIcon} Agent Eval PR Diff — **${verdictBadge}**`,
    '',
    `Comparing \`${escapeMarkdownInline(diff.baselineSuiteName)}\` → \`${escapeMarkdownInline(diff.candidateSuiteName)}\` (${diff.sharedCases} shared case${diff.sharedCases === 1 ? '' : 's'})`,
  ];

  if (opts.reportUrl && opts.reportUrl.trim()) {
    const safeUrl = opts.reportUrl
      .trim()
      .replace(/\s+/g, '%20')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');
    lines.push(`[View Full Evaluation Report](${safeUrl})`);
  }

  if (diff.reasons.length > 0) {
    lines.push('');
    lines.push('**Blocking Reasons:**');
    for (const reason of diff.reasons) {
      lines.push(`- ${escapeMarkdownInline(reason)}`);
    }
  }

  if (diff.dominantRegressionLayer) {
    lines.push('');
    lines.push(
      `**Dominant Regression Layer:** ${formatLayer(diff.dominantRegressionLayer)}` +
        (diff.topRemediation ? ` — ${escapeMarkdownInline(diff.topRemediation)}` : ''),
    );
  }

  lines.push('', '### Top 3 Regressions vs Baseline', '');

  if (diff.newlyBroken.length === 0) {
    lines.push('No regressions detected.');
  } else {
    const topRegressions = [...diff.newlyBroken]
      .sort((a, b) => {
        if (Math.abs(a.delta - b.delta) > EPS) return a.delta - b.delta;
        const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (pDiff !== 0) return pDiff;
        return a.id.localeCompare(b.id);
      })
      .slice(0, 3);

    topRegressions.forEach((entry, index) => {
      const label =
        entry.title && entry.title !== entry.id
          ? `\`${escapeMarkdownInline(entry.id)}\` — ${escapeMarkdownInline(entry.title)}`
          : `\`${escapeMarkdownInline(entry.id)}\``;
      const countsText =
        entry.baselinePasses !== undefined &&
        entry.baselineTotal !== undefined &&
        entry.candidatePasses !== undefined &&
        entry.candidateTotal !== undefined
          ? ` (${entry.baselinePasses}/${entry.baselineTotal} -> ${entry.candidatePasses}/${entry.candidateTotal})`
          : '';
      const reason = entry.failureReasons[0]
        ? escapeMarkdownInline(entry.failureReasons[0])
        : entry.remediation
          ? escapeMarkdownInline(entry.remediation)
          : 'Inspect failing trace and assertion output.';
      lines.push(
        `${index + 1}. **${label}** [\`${escapeMarkdownInline(entry.priority)}\`]: ${formatPct(entry.baselinePassRate)} -> ${formatPct(entry.candidatePassRate)} (**${formatSignedPts(entry.delta)}**)${countsText} — ${reason}`,
      );
    });
  }

  lines.push(
    '',
    '### KPI Deltas',
    '',
    '| Metric | Delta |',
    '| --- | ---: |',
    `| Suite Pass Rate | ${formatSignedPts(diff.metricsDelta.suiteRateDelta)} |`,
    `| Raw Run Pass Rate | ${formatSignedPts(diff.metricsDelta.rawRunRateDelta)} |`,
    `| Reliability (\`pass^k\`) | ${formatSignedPts(diff.metricsDelta.passPowerKDelta)} |`,
    `| Total Cost | ${formatSignedUsd(diff.metricsDelta.costDeltaUsd)} |`,
    `| p95 Latency | ${formatSignedMs(diff.metricsDelta.p95LatencyDeltaMs)} |`,
  );

  if (
    (diff.killRateRegressions && diff.killRateRegressions.length > 0) ||
    (diff.removedMutationGates && diff.removedMutationGates.length > 0)
  ) {
    lines.push('', '### Mutation Gate Kill-Rate Regressions', '');
    for (const r of diff.killRateRegressions ?? []) {
      lines.push(
        `- **\`${escapeMarkdownCell(r.gateId)}\`**: ${(r.baselineKillRate * 100).toFixed(1)}% (${r.baselineKilled}/${r.baselineTotal}) -> ${(r.candidateKillRate * 100).toFixed(1)}% (${r.candidateKilled}/${r.candidateTotal})`,
      );
    }
    for (const gateId of diff.removedMutationGates ?? []) {
      lines.push(`- **\`${escapeMarkdownCell(gateId)}\`**: removed from mutation suite`);
    }
  }

  const comparisonCases =
    diff.caseComparisons && diff.caseComparisons.length > 0
      ? diff.caseComparisons
      : [...diff.newlyBroken, ...diff.newlyFixed];
  const detailCount = diff.sharedCases > 0 ? diff.sharedCases : comparisonCases.length;

  lines.push(
    '',
    '<details>',
    `<summary>Full per-case comparison (${detailCount} ${detailCount === 1 ? 'case' : 'cases'})</summary>`,
    '',
    '### Regressed Cases (Actionable Blame)',
    '',
  );

  if (diff.newlyBroken.length === 0) {
    lines.push('No newly broken or regressed cases.');
  } else {
    lines.push(
      '| Case | Priority | Baseline -> PR | Root-Cause Layer | Next Fix |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const entry of diff.newlyBroken) {
      const caseLabel =
        entry.title && entry.title !== entry.id
          ? `\`${escapeMarkdownCell(entry.id)}\` — ${escapeMarkdownCell(entry.title)}`
          : `\`${escapeMarkdownCell(entry.id)}\``;
      const rateTransition = `${formatPct(entry.baselinePassRate)} -> ${formatPct(entry.candidatePassRate)} (${formatSignedPts(entry.delta)})`;
      const layerCell = escapeMarkdownCell(formatLayer(entry.primaryFailureLayer));
      const nextFix = entry.remediation
        ? escapeMarkdownCell(entry.remediation)
        : entry.failureReasons[0]
          ? escapeMarkdownCell(entry.failureReasons[0])
          : 'Inspect failing trace and assertion output.';
      lines.push(
        `| ${caseLabel} | ${escapeMarkdownCell(entry.priority)} | ${rateTransition} | ${layerCell} | ${nextFix} |`,
      );
    }
  }

  if (comparisonCases.length > 0) {
    lines.push(
      '',
      '### All Compared Cases',
      '',
      '| Case | Priority | Baseline | PR | Delta |',
      '| --- | --- | ---: | ---: | ---: |',
    );
    for (const entry of comparisonCases) {
      const caseLabel =
        entry.title && entry.title !== entry.id
          ? `\`${escapeMarkdownCell(entry.id)}\` — ${escapeMarkdownCell(entry.title)}`
          : `\`${escapeMarkdownCell(entry.id)}\``;
      const baseCell =
        entry.baselinePasses !== undefined && entry.baselineTotal !== undefined
          ? `${formatPct(entry.baselinePassRate)} (${entry.baselinePasses}/${entry.baselineTotal})`
          : formatPct(entry.baselinePassRate);
      const candCell =
        entry.candidatePasses !== undefined && entry.candidateTotal !== undefined
          ? `${formatPct(entry.candidatePassRate)} (${entry.candidatePasses}/${entry.candidateTotal})`
          : formatPct(entry.candidatePassRate);
      lines.push(
        `| ${caseLabel} | ${escapeMarkdownCell(entry.priority)} | ${baseCell} | ${candCell} | ${formatSignedPts(entry.delta)} |`,
      );
    }
  }

  lines.push('', '</details>');

  if (diff.newlyFixed.length > 0) {
    lines.push('', '### Newly Fixed / Improved Cases', '');
    for (const entry of diff.newlyFixed) {
      const label =
        entry.title && entry.title !== entry.id
          ? `\`${escapeMarkdownInline(entry.id)}\` (${escapeMarkdownInline(entry.title)})`
          : `\`${escapeMarkdownInline(entry.id)}\``;
      lines.push(
        `- ${label}: ${formatPct(entry.baselinePassRate)} -> ${formatPct(entry.candidatePassRate)} (${formatSignedPts(entry.delta)})`,
      );
    }
  }

  if (diff.newlyFlaky.length > 0) {
    lines.push('', '### Newly Flaky Cases', '');
    for (const id of diff.newlyFlaky) {
      lines.push(`- \`${escapeMarkdownInline(id)}\` (\`consistent_pass\` -> \`flaky\`)`);
    }
  }

  if (diff.addedCases.length > 0) {
    lines.push('', '### Added Cases', '');
    for (const id of diff.addedCases) {
      lines.push(`- \`${escapeMarkdownInline(id)}\``);
    }
  }

  if (diff.removedCases.length > 0) {
    lines.push('', '### Removed Cases', '');
    for (const id of diff.removedCases) {
      lines.push(`- \`${escapeMarkdownInline(id)}\``);
    }
  }

  return lines.join('\n') + '\n';
}

/** Convenience alias for `renderPrDiffCommentMarkdown`. */
export const renderPrDiffMarkdown = renderPrDiffCommentMarkdown;
