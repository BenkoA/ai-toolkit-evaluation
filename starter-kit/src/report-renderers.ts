// report-renderers.ts: JSON, JUnit XML, HTML dashboard, and Markdown summary renderers.
// Re-exported from report.ts for 100% backward compatibility.

import {
  analyzeCaseFlakiness,
  type CaseStability,
  type ResultsHistoryFile,
} from './history-and-budgeting.js';
import type { FailureLayer } from './pipeline.js';
import type { EvalCaseReport, EvalSuiteReport, ReportRenderOptions, TriageLabel } from './report.js';
import type { Trace } from './schemas.js';
import { wilson } from './stats.js';

/* ------------------------------------------------------------------ */
/* Format Renderers: JSON, JUnit XML, HTML Dashboard, Job Summary MD  */
/* ------------------------------------------------------------------ */

export function renderReportJson(report: EvalSuiteReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function escapeXml(raw: string): string {
  // Strip invalid XML 1.0 control chars (except \t, \n, \r) then escape the 5 XML entities.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderJUnitXml(report: EvalSuiteReport): string {
  const failedCases = report.cases.filter((c) => c.passes < c.total || c.budgetTrips.length > 0);
  const suiteTimeSec = (report.totals.latencyMs.total / 1000).toFixed(3);

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(report.suiteName)}" tests="${report.cases.length}" failures="${failedCases.length}" time="${suiteTimeSec}">`,
    `  <testsuite name="${escapeXml(report.suiteName)}" tests="${report.cases.length}" failures="${failedCases.length}" time="${suiteTimeSec}" timestamp="${escapeXml(report.generatedAt)}">`,
    '    <properties>',
    `      <property name="gate.verdict" value="${escapeXml(report.gate.verdict)}"/>`,
    `      <property name="gate.target" value="${report.gate.target.toFixed(4)}"/>`,
    `      <property name="gate.suiteCi.low" value="${report.gate.suiteCi.low.toFixed(4)}"/>`,
    `      <property name="gate.suiteCi.high" value="${report.gate.suiteCi.high.toFixed(4)}"/>`,
    `      <property name="wilson.pooled.low" value="${report.totals.pooledWilson.low.toFixed(4)}"/>`,
    `      <property name="wilson.pooled.high" value="${report.totals.pooledWilson.high.toFixed(4)}"/>`,
    `      <property name="cost.totalUsd" value="${report.totals.costUsd.toFixed(6)}"/>`,
    `      <property name="tokens.total" value="${report.totals.tokens.total}"/>`,
    `      <property name="mode" value="${escapeXml(report.mode)}"/>`,
    '    </properties>',
  ];

  for (const c of report.cases) {
    const caseTimeSec = (c.latencyMs.total / 1000).toFixed(3);
    const className = `${report.suiteName}.${c.category}`;
    const hasFailure = c.passes < c.total || c.budgetTrips.length > 0;

    lines.push(
      `    <testcase classname="${escapeXml(className)}" name="${escapeXml(`${c.id}: ${c.title}`)}" time="${caseTimeSec}">`,
    );
    lines.push('      <properties>');
    lines.push(`        <property name="priority" value="${escapeXml(c.priority)}"/>`);
    lines.push(`        <property name="passes" value="${c.passes}"/>`);
    lines.push(`        <property name="total" value="${c.total}"/>`);
    lines.push(`        <property name="wilson.low" value="${c.wilson.low.toFixed(4)}"/>`);
    lines.push(`        <property name="wilson.high" value="${c.wilson.high.toFixed(4)}"/>`);
    lines.push(`        <property name="triage" value="${escapeXml(c.triageLabel)}"/>`);
    lines.push(`        <property name="costUsd" value="${c.costUsd.toFixed(6)}"/>`);
    lines.push('      </properties>');

    if (hasFailure) {
      const summaryMsg =
        c.failureReasons[0] ??
        (c.budgetTrips.length > 0
          ? `Budget tripped: ${c.budgetTrips.join(', ')}`
          : `Passed ${c.passes}/${c.total} runs (Wilson 95% CI [${(c.wilson.low * 100).toFixed(1)}%, ${(c.wilson.high * 100).toFixed(1)}%])`);
      const detailLines = [
        `Case: ${c.id} (${c.priority})`,
        `Pass Rate: ${c.passes}/${c.total} (${(c.passRate * 100).toFixed(1)}%)`,
        `Wilson 95% CI: [${(c.wilson.low * 100).toFixed(1)}%, ${(c.wilson.high * 100).toFixed(1)}%]`,
        `Triage: ${c.triageLabel}`,
        ...(c.budgetTrips.length > 0 ? [`Budget Trips: ${c.budgetTrips.join(', ')}`] : []),
        ...(c.failureReasons.length > 0 ? ['Reasons:', ...c.failureReasons.map((r) => `  - ${r}`)] : []),
      ].join('\n');
      lines.push(
        `      <failure type="${escapeXml(c.priority === 'blocker' ? 'BlockerEvalFailure' : 'EvalFailure')}" message="${escapeXml(summaryMsg)}">${escapeXml(detailLines)}</failure>`,
      );
    }

    lines.push('    </testcase>');
  }

  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitizes URLs placed in HTML `href` attributes or Markdown links.
 * Blocks `javascript:`, `data:`, and `vbscript:` (case-insensitive, stripping whitespace/control chars).
 * Allows relative paths (`./`, `../`, `/`, `#`, plain filenames) and `http:`/`https:`, returning `'#'` otherwise.
 */
export function sanitizeHref(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const compact = raw.replace(/[\u0000-\u0020\u007F]+/g, '');
  if (!compact) return '#';
  const trimmed = raw.trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === 'http' || scheme === 'https') return trimmed;
    return '#';
  }
  return trimmed;
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatTriageDisplay(label: TriageLabel): string {
  switch (label) {
    case 'consistent_pass':
      return 'Consistent Pass';
    case 'consistent_fail':
      return 'Consistent Fail';
    default:
      return 'Flaky';
  }
}

export function renderReportHtml(
  report: EvalSuiteReport,
  options: ReportRenderOptions = {},
): string {
  const pageTitle = options.title ?? report.suiteName;
  const baseCalcUrl = options.calculatorUrl ?? '../tools/wilson-calculator.html';
  const calcSep = baseCalcUrl.includes('#') ? '&' : '#';
  const deepCalcUrl = `${baseCalcUrl}${calcSep}k=${report.totals.passes}&n=${report.totals.runs}&t=${Math.round(report.gate.target * 100)}`;

  const isShip = report.gate.verdict === 'SHIP';
  const targetPct = Math.min(100, Math.max(0, report.gate.target * 100));

  const caseRowsHtml = report.cases
    .map((c) => {
      const lowPct = Math.min(100, Math.max(0, c.wilson.low * 100));
      const highPct = Math.min(100, Math.max(lowPct, c.wilson.high * 100));
      const widthPct = Math.max(1.5, highPct - lowPct);
      const ratePct = Math.min(100, Math.max(0, c.passRate * 100));

      const priorityClass =
        c.priority === 'blocker'
          ? 'badge-blocker'
          : c.priority === 'standard'
            ? 'badge-standard'
            : 'badge-exploratory';

      const triageClass =
        c.triageLabel === 'consistent_pass'
          ? 'triage-pass'
          : c.triageLabel === 'flaky'
            ? 'triage-flaky'
            : 'triage-fail';

      const barClass =
        c.passes === c.total ? 'ci-fill-ok' : c.passes === 0 ? 'ci-fill-bad' : 'ci-fill-warn';

      const layerBadge = c.primaryFailureLayer
        ? `<div style="margin-bottom:4px"><span class="early-tag" title="${escapeHtml(c.failureAttributions[0]?.remediation ?? '')}">layer: ${escapeHtml(c.primaryFailureLayer)}</span></div>`
        : '';

      const traceInspectorHtml = c.sampleTrace
        ? `<details style="margin-top:6px"><summary style="cursor:pointer;font-size:12px;color:#0f4c81;font-weight:600">Inspect Trace Waterfall &amp; Graph (${c.sampleTrace.events.length} events)</summary><div style="margin-top:6px">${renderTraceWaterfallHtml(c.sampleTrace, { pivotEventSeq: c.pivotEventSeq, title: c.id })}<div style="margin-top:8px">${renderAgentGraphSvg(c.sampleTrace)}</div></div></details>`
        : '';

      const reasonsHtml =
        c.failureReasons.length === 0 && c.budgetTrips.length === 0 && !c.primaryFailureLayer && !c.sampleTrace
          ? '<span class="muted">—</span>'
          : `${layerBadge}${
              c.failureReasons.length > 0 || c.budgetTrips.length > 0
                ? `<ul class="reasons-list">${[
                    ...c.budgetTrips.map((t) => `<li>Budget tripped: <code>${escapeHtml(t)}</code></li>`),
                    ...c.failureReasons.map((r) => `<li>${escapeHtml(r)}</li>`),
                  ].join('')}</ul>`
                : ''
            }${traceInspectorHtml}`;

      const passKHtml =
        c.passPowerK.unbiased !== null
          ? `pass^${c.passPowerK.k}: ${formatPct(c.passPowerK.unbiased)}`
          : `pass^${c.passPowerK.k}: N/A (n=${c.total})`;

      return `
        <tr>
          <td>
            <div class="case-id">${escapeHtml(c.id)} ${c.isSimulated ? '<span class="badge triage-flaky">[SIMULATED]</span>' : ''} <span class="early-tag">${escapeHtml(c.split)}</span></div>
            <div class="case-title">${escapeHtml(c.title)}</div>
            <div class="case-cat">${escapeHtml(c.category)}</div>
          </td>
          <td><span class="badge ${priorityClass}">${escapeHtml(c.priority)}</span></td>
          <td class="mono">
            <strong>${c.passes}/${c.total}</strong> (${formatPct(c.passRate)})
            ${c.stoppedEarly ? '<span class="early-tag" title="Sequential 3-or-N early stop">3-stop</span>' : ''}
            <div class="muted-sm">${passKHtml}</div>
          </td>
          <td>
            <div class="ci-cell">
              <div class="ci-numbers mono">[${formatPct(c.wilson.low)}, ${formatPct(c.wilson.high)}]</div>
              <div class="ci-track" title="Wilson 95% CI: ${formatPct(c.wilson.low)} to ${formatPct(c.wilson.high)}">
                <div class="ci-fill ${barClass}" style="left:${lowPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
                <div class="ci-dot" style="left:${ratePct.toFixed(1)}%"></div>
                <div class="ci-target" style="left:${targetPct.toFixed(1)}%"></div>
              </div>
            </div>
          </td>
          <td><span class="badge ${triageClass}">${escapeHtml(formatTriageDisplay(c.triageLabel))}</span></td>
          <td class="mono">
            <div>$${c.costUsd.toFixed(4)}</div>
            <div class="muted-sm">${c.tokens.total.toLocaleString('en-US')} tok · p95 ${Math.round(c.latencyMs.p95)}ms</div>
          </td>
          <td>${reasonsHtml}</td>
        </tr>`;
    })
    .join('\n');

  let baselineSectionHtml = '';
  if (report.baselineComparison) {
    const cmp = report.baselineComparison;
    const verdictClass =
      cmp.verdict === 'improved' || cmp.verdict === 'non_inferior'
        ? 'triage-pass'
        : cmp.verdict === 'regressed'
          ? 'triage-fail'
          : 'triage-flaky';
    const sign = cmp.delta >= 0 ? '+' : '';
    const perTaskRows = cmp.perTask
      .map((t) => {
        const dSign = t.delta >= 0 ? '+' : '';
        return `<tr>
          <td class="mono">${escapeHtml(t.id)}</td>
          <td class="mono">${formatPct(t.rateA)}</td>
          <td class="mono">${formatPct(t.rateB)}</td>
          <td class="mono">${dSign}${(t.delta * 100).toFixed(1)} pts</td>
        </tr>`;
      })
      .join('\n');

    baselineSectionHtml = `
      <section class="card full">
        <div class="section-head">
          <h2>Baseline Paired Comparison</h2>
          <span class="badge ${verdictClass}">${escapeHtml(cmp.verdict.toUpperCase())}</span>
        </div>
        <p class="summary-copy">
          Baseline <strong>${formatPct(cmp.rateA)}</strong> (${cmp.runsA} runs) &rarr;
          Candidate <strong>${formatPct(cmp.rateB)}</strong> (${cmp.runsB} runs) &middot;
          Delta <strong>${sign}${(cmp.delta * 100).toFixed(1)} pts</strong>
          (95% CI [${(cmp.ci.low * 100).toFixed(1)}%, ${(cmp.ci.high * 100).toFixed(1)}%])
          ${cmp.mcnemar ? `&middot; McNemar p=${cmp.mcnemar.p.toFixed(4)}` : ''}
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Task ID</th><th>Baseline</th><th>Candidate</th><th>Delta</th></tr>
            </thead>
            <tbody>${perTaskRows}</tbody>
          </table>
        </div>
        ${
          cmp.notes.length > 0
            ? `<ul class="notes-list">${cmp.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`
            : ''
        }
      </section>`;
  }

  const simulatedWarningText =
    report.evidenceMode !== 'real'
      ? `[SIMULATED EVIDENCE] ${report.totals.simulatedRuns} of ${report.totals.runs} runs used simulated bootstrap recordings or deterministic fixtures ($0 live API spend). Confidence intervals on 1-run deterministic replays carry no stochastic model variance. Set an API key (GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY) and run 'npm run record -- --live' to record real model traces.`
      : '';

  const simulatedBannerHtml = simulatedWarningText
    ? `<div class="banner" style="border-color:var(--warn);background:var(--warn-soft)">
        <span class="verdict-pill" style="background:#c2740a">[SIMULATED]</span>
        <div class="banner-reasons"><p style="margin:0;font-weight:600">${escapeHtml(simulatedWarningText)}</p>${
          report.placeholderPricingNotice
            ? `<p style="margin:6px 0 0;font-size:12.5px">${escapeHtml(report.placeholderPricingNotice)}</p>`
            : ''
        }</div>
      </div>`
    : report.placeholderPricingNotice
      ? `<div class="banner" style="border-color:var(--warn);background:var(--warn-soft)">
          <span class="verdict-pill" style="background:#c2740a">[PRICING]</span>
          <div class="banner-reasons"><p style="margin:0">${escapeHtml(report.placeholderPricingNotice)}</p></div>
        </div>`
      : '';

  const extraSectionsHtml: string[] = [];

  if (report.judgeSummary || report.splitSummary || report.calibrationSummary) {
    const cards: string[] = [];
    if (report.judgeSummary) {
      const js = report.judgeSummary;
      const simInfo =
        js.simulatedJudgeCalls > 0
          ? `${js.simulatedJudgeCalls} simulated heuristic checks [SIMULATED] (not real LLM judge verdicts)`
          : `${js.cheapJudgeCalls} cheap / ${js.strongJudgeCalls} strong`;
      cards.push(`<div class="card">
        <div class="kpi-label">Tiered Judge Calls / Run</div>
        <div class="kpi-value">${js.judgeCallsPerRun.toFixed(2)} real/run</div>
        <div class="kpi-sub">${js.totalJudgeCalls} real calls (${escapeHtml(simInfo)}) &middot; ${js.skippedRubricAssertions} skipped by free checks</div>
      </div>`);
    }
    if (report.splitSummary) {
      const sp = report.splitSummary;
      cards.push(`<div class="card">
        <div class="kpi-label">Dev vs Held-Out Split</div>
        <div class="kpi-value">${sp.overfitDetected ? 'OVERFIT ALERT' : 'BALANCED'}</div>
        <div class="kpi-sub">Dev (${sp.devCases}): ${formatPct(sp.devRate)} [${formatPct(sp.devCi95.low)}, ${formatPct(sp.devCi95.high)}] &middot; Held-out (${sp.heldoutCases}): ${formatPct(sp.heldoutRate)} [${formatPct(sp.heldoutCi95.low)}, ${formatPct(sp.heldoutCi95.high)}]</div>
      </div>`);
    }
    if (report.calibrationSummary) {
      const cal = report.calibrationSummary;
      const statusDisplay =
        cal.status === 'pending_human_labels'
          ? 'PENDING_HUMAN_LABELS'
          : cal.status.toUpperCase();
      const kappaLine =
        cal.status === 'calibrated' &&
        cal.humanCeilingKappa !== undefined &&
        cal.judgeConsensusKappa !== undefined
          ? `Human ceiling κ=${cal.humanCeilingKappa.toFixed(3)} &middot; Judge κ=${cal.judgeConsensusKappa.toFixed(3)}${
              cal.ceilingAttainmentRatio != null
                ? ` (${(cal.ceilingAttainmentRatio * 100).toFixed(0)}% of ceiling)`
                : ''
            }`
          : escapeHtml(cal.note);
      const linkHtml = cal.labellingHtmlPath
        ? ` &middot; <a href="${escapeHtml(sanitizeHref(cal.labellingHtmlPath))}">Open QA Labelling UI (${cal.itemCount} items)</a>`
        : '';
      cards.push(`<div class="card">
        <div class="kpi-label">Dual-QA Judge Calibration</div>
        <div class="kpi-value">${escapeHtml(statusDisplay)}</div>
        <div class="kpi-sub">${kappaLine}${linkHtml}</div>
      </div>`);
    }
    extraSectionsHtml.push(
      `<section class="kpis" style="grid-template-columns:repeat(${Math.max(1, cards.length)},minmax(0,1fr))">${cards.join('')}</section>`,
    );
  }

  if (report.mutationSummary) {
    const ms = report.mutationSummary;
    const auth = ms.byProvenance.author_synthetic;
    const tmpl = ms.byProvenance.placeholder_template;
    const prod = ms.byProvenance.production_incident;
    const ext = ms.byProvenance.frozen_external_model;
    const fmtBucket = (label: string, b: typeof prod | null, tag: string) =>
      b
        ? `<tr>
            <td><strong>${escapeHtml(label)}</strong> <span class="early-tag">${escapeHtml(tag)}</span></td>
            <td class="mono">${b.totalMutants}</td>
            <td class="mono">${b.totalMutants > 0 ? `${b.killedDeterministic}/${b.totalMutants} (${formatPct(b.deterministicKillScore)})` : '0/0 (empty)'}</td>
            <td class="mono">${b.totalMutants > 0 ? `${b.killedTiered}/${b.totalMutants} (${formatPct(b.tieredKillScore)})` : '0/0 (empty)'}</td>
            <td class="mono">${b.falsePositives}/${b.healthyBaselineRuns}</td>
          </tr>`
        : '';
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Stratified Broken-Agent Mutation Kill Score</h2>
          <span class="badge ${ms.realExternalCorpusEmpty ? 'triage-flaky' : 'triage-pass'}">${
            ms.realExternalCorpusEmpty
              ? '0 REAL EXTERNAL MUTANTS'
              : `External ${ms.killedExternalTiered}/${ms.totalExternalMutants}`
          }</span>
        </div>
        <p class="summary-copy">${escapeHtml(ms.honestyNote)}</p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Provenance Bucket</th><th>Mutants</th><th>Deterministic Kill</th><th>Tiered Kill</th><th>Healthy False Positives</th></tr>
            </thead>
            <tbody>
              ${fmtBucket('Author Synthetic (examples/refund-agent)', auth, 'author-coupled')}
              ${fmtBucket('Placeholder Templates (external_broken_agents.frozen.json)', tmpl, 'author-coupled')}
              ${fmtBucket('Production Incidents', prod, 'independent')}
              ${fmtBucket('Frozen External Model', ext, 'independent')}
            </tbody>
          </table>
        </div>
      </section>`);
  }

  if (report.selectionSummary || report.driftSummary) {
    const sel = report.selectionSummary;
    const dr = report.driftSummary;
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Change-Impact Selection &amp; Nightly Provider Drift</h2>
          <span class="meta">${dr ? `Drift: ${escapeHtml(dr.status.toUpperCase())}` : 'History Tracking'}</span>
        </div>
        ${
          sel
            ? `<p class="summary-copy">Selection mode: <code>${escapeHtml(sel.mode)}</code> &middot; Selected <strong>${sel.selectedCases}</strong> case(s), skipped <strong>${sel.skippedUnchangedCases}</strong> unchanged &middot; Changed components: <code>${escapeHtml(sel.changedComponents.join(', ') || 'none')}</code></p>`
            : ''
        }
        ${
          dr
            ? `<p class="summary-copy">Provider drift status: <strong>${escapeHtml(dr.status)}</strong>${
                dr.passRateDelta !== undefined
                  ? ` &middot; Pass-rate delta ${(dr.passRateDelta * 100).toFixed(1)} pts (z=${(dr.suiteZScore ?? 0).toFixed(2)})`
                  : ''
              }${dr.simulatedWarning ? ` &middot; <em>${escapeHtml(dr.simulatedWarning)}</em>` : ''}</p>`
            : ''
        }
      </section>`);
  }

  if (report.failureAttributionSummary.totalAttributedFailures > 0) {
    const fa = report.failureAttributionSummary;
    const rows = fa.byLayer
      .map(
        (b) => `<tr>
          <td class="mono"><strong>${escapeHtml(b.layer)}</strong></td>
          <td class="mono">${b.failedRuns} (${formatPct(b.shareOfFailures)})</td>
          <td class="mono">${escapeHtml(b.affectedCaseIds.join(', '))}</td>
          <td>${escapeHtml(b.remediation)}</td>
        </tr>`,
      )
      .join('\n');
    extraSectionsHtml.push(`
      <section class="card full">
        <div class="section-head">
          <h2>Root-Cause Failure Attribution (Actionability Breakdown)</h2>
          <span class="meta">Dominant layer: ${escapeHtml(fa.dominantLayer ?? 'none')} (${fa.totalAttributedFailures} failed run(s))</span>
        </div>
        ${fa.topRemediation ? `<p class="summary-copy"><strong>Next action:</strong> ${escapeHtml(fa.topRemediation)}</p>` : ''}
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Failure Layer</th><th>Failed Runs</th><th>Affected Cases</th><th>Recommended Fix</th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </section>`);
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(pageTitle)} &middot; Eval Report</title>
<style>
:root {
  --bg: #f5f7fa;
  --surface: #ffffff;
  --surface2: #f0f3f8;
  --border: #dde2ea;
  --text: #0d1424;
  --muted: #5a6578;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #059669;
  --ok-soft: rgba(5, 150, 105, 0.12);
  --warn: #c2740a;
  --warn-soft: rgba(194, 116, 10, 0.14);
  --bad: #d92d3a;
  --bad-soft: rgba(217, 45, 58, 0.12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #080b10;
    --surface: #0f141b;
    --surface2: #151b24;
    --border: #222b38;
    --text: #e8eef6;
    --muted: #8794a7;
    --accent: #4da3ff;
    --accent-soft: rgba(77, 163, 255, 0.14);
    --ok: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.14);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.15);
    --bad: #ff6b6b;
    --bad-soft: rgba(255, 107, 107, 0.15);
  }
}
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.5;
}
.wrap { max-width: 1180px; margin: 0 auto; padding: 32px 20px 56px; }
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 22px;
}
.eyebrow {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}
h1 { font-size: clamp(22px, 3.2vw, 32px); margin: 6px 0; letter-spacing: -0.02em; }
.meta { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.cta {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--text);
  text-decoration: none;
  border: 1px solid var(--border);
  background: var(--surface);
  padding: 9px 14px;
  border-radius: 8px;
  display: inline-block;
}
.cta:hover { border-color: var(--accent); color: var(--accent); }
.banner {
  border-radius: 12px;
  padding: 16px 20px;
  margin-bottom: 20px;
  border: 1px solid;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
}
.banner.ship { border-color: var(--ok); background: var(--ok-soft); }
.banner.block { border-color: var(--bad); background: var(--bad-soft); }
.verdict-pill {
  font-family: var(--mono);
  font-weight: 700;
  font-size: 13px;
  letter-spacing: 0.08em;
  padding: 5px 12px;
  border-radius: 6px;
  color: #fff;
}
.banner.ship .verdict-pill { background: #059669; }
.banner.block .verdict-pill { background: #d92d3a; }
.banner-reasons { flex: 1; min-width: 240px; }
.banner-reasons ul { margin: 0; padding-left: 18px; }
.kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 22px;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
}
.card.full { margin-bottom: 20px; }
.kpi-label {
  font-family: var(--mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}
.kpi-value {
  font-family: var(--mono);
  font-size: 24px;
  font-weight: 700;
  margin: 6px 0 4px;
  letter-spacing: -0.02em;
}
.kpi-sub { font-size: 12.5px; color: var(--muted); font-family: var(--mono); }
.section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
h2 { font-size: 16px; margin: 0; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th, td {
  text-align: left;
  padding: 11px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
th {
  font-family: var(--mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  background: var(--surface2);
}
.case-id { font-family: var(--mono); font-weight: 600; font-size: 13px; }
.case-title { color: var(--text); margin-top: 2px; }
.case-cat { font-family: var(--mono); font-size: 11.5px; color: var(--muted); margin-top: 2px; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }
.muted-sm { color: var(--muted); font-size: 11.5px; margin-top: 2px; }
.badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
}
.badge-blocker { background: var(--bad-soft); color: var(--bad); border-color: var(--bad); }
.badge-standard { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
.badge-exploratory { background: var(--surface2); color: var(--muted); border-color: var(--border); }
.triage-pass { background: var(--ok-soft); color: var(--ok); border-color: var(--ok); }
.triage-flaky { background: var(--warn-soft); color: var(--warn); border-color: var(--warn); }
.triage-fail { background: var(--bad-soft); color: var(--bad); border-color: var(--bad); }
.early-tag {
  display: inline-block;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--surface2);
  border: 1px solid var(--border);
  color: var(--muted);
  margin-left: 4px;
}
.ci-cell { min-width: 155px; }
.ci-numbers { font-size: 12px; margin-bottom: 5px; }
.ci-track {
  position: relative;
  height: 8px;
  border-radius: 5px;
  background: var(--surface2);
  border: 1px solid var(--border);
}
.ci-fill { position: absolute; top: 0; bottom: 0; border-radius: 4px; }
.ci-fill-ok { background: var(--ok); }
.ci-fill-warn { background: var(--warn); }
.ci-fill-bad { background: var(--bad); }
.ci-dot {
  position: absolute;
  top: -3px;
  width: 12px;
  height: 12px;
  margin-left: -6px;
  border-radius: 50%;
  background: var(--surface);
  border: 2px solid var(--text);
}
.ci-target {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 0;
  border-left: 2px dashed var(--warn);
}
.reasons-list { margin: 0; padding-left: 16px; font-size: 12.5px; }
.summary-copy { margin: 0 0 12px; font-size: 13.5px; }
.notes-list { margin: 10px 0 0; padding-left: 18px; font-size: 12.5px; color: var(--muted); }
footer {
  margin-top: 22px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--muted);
}
footer a { color: var(--accent); text-decoration: none; }
@media (max-width: 860px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 520px) {
  .kpis { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">Production Agent Testing Kit &middot; Mode: ${escapeHtml(report.mode.toUpperCase())}</div>
      <h1>${escapeHtml(pageTitle)}</h1>
      <div class="meta">Generated ${escapeHtml(report.generatedAt)} &middot; Gate Target ${formatPct(report.gate.target)} lower bound</div>
    </div>
    <div>
      <a class="cta" href="${escapeHtml(sanitizeHref(deepCalcUrl))}">Open Wilson Sample-Size Calculator &rarr;</a>
    </div>
  </header>

  ${simulatedBannerHtml}

  <div class="banner ${isShip ? 'ship' : 'block'}">
    <span class="verdict-pill">${escapeHtml(report.gate.verdict)}</span>
    <div class="banner-reasons">
      <ul>
        ${report.gate.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
      </ul>
    </div>
  </div>

  <section class="kpis">
    <div class="card">
      <div class="kpi-label">Cases &amp; Runs</div>
      <div class="kpi-value">${report.totals.cases} cases</div>
      <div class="kpi-sub">${report.totals.passes}/${report.totals.runs} runs passed &middot; ${report.gate.blockerCases} blocker</div>
    </div>
    <div class="card">
      <div class="kpi-label">Suite / Pooled Wilson 95% CI</div>
      <div class="kpi-value">[${formatPct(report.gate.suiteCi.low)}, ${formatPct(report.gate.suiteCi.high)}]</div>
      <div class="kpi-sub">Pooled [${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}] &middot; ${report.totals.passPowerK.unbiasedMean !== null ? `pass^${report.totals.passPowerK.k} ${formatPct(report.totals.passPowerK.unbiasedMean)}` : `pass^${report.totals.passPowerK.k}: N/A (1-run mode)`}</div>
    </div>
    <div class="card">
      <div class="kpi-label">3+2 Flaky Triage</div>
      <div class="kpi-value">${report.totals.triageCounts.flaky} flaky</div>
      <div class="kpi-sub">${report.totals.triageCounts.consistentPass} pass &middot; ${report.totals.triageCounts.consistentFail} fail</div>
    </div>
    <div class="card">
      <div class="kpi-label">Total Cost, Tokens &amp; Latency</div>
      <div class="kpi-value">$${report.totals.costUsd.toFixed(4)}${report.totals.placeholderPricingUsed ? ' <span class="early-tag" title="Uses unpublished placeholder model rates">placeholder*</span>' : ''}</div>
      <div class="kpi-sub">$${report.totals.costPerRunUsd.toFixed(4)}/run &middot; ${report.totals.tokens.total.toLocaleString('en-US')} tok &middot; p50 ${Math.round(report.totals.latencyMs.p50)}ms / p95 ${Math.round(report.totals.latencyMs.p95)}ms</div>
    </div>
  </section>

  ${extraSectionsHtml.join('\n')}

  <section class="card full">
    <div class="section-head">
      <h2>Per-Case Trajectory &amp; Statistical Breakdown</h2>
      <span class="meta">Dashed marker = ${formatPct(report.gate.target)} Wilson lower-bound target</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Case</th>
            <th>Priority</th>
            <th>Pass / Total</th>
            <th>Wilson 95% CI</th>
            <th>3+2 Triage</th>
            <th>Cost &amp; Latency</th>
            <th>Failure Reasons</th>
          </tr>
        </thead>
        <tbody>
          ${caseRowsHtml}
        </tbody>
      </table>
    </div>
  </section>

  ${baselineSectionHtml}

  <footer>
    <span>production-agent-testing-kit &middot; Statistical Release Gate</span>
    <a href="${escapeHtml(sanitizeHref(deepCalcUrl))}">Interactive Wilson Score Calculator (${escapeHtml(baseCalcUrl)})</a>
  </footer>
</div>
</body>
</html>
`;
}

function sanitizeMdCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function renderMarkdownSummary(report: EvalSuiteReport): string {
  const badge = report.gate.verdict === 'SHIP' ? 'SHIP (PASS)' : 'BLOCK (FAIL)';
  const lines: string[] = [
    `## Agent Eval Gate: **${badge}** — ${report.suiteName}`,
    '',
  ];

  if (report.evidenceMode !== 'real') {
    lines.push(
      `> **[SIMULATED EVIDENCE]** ${report.totals.simulatedRuns} of ${report.totals.runs} runs used simulated bootstrap recordings or deterministic fixtures ($0 live API spend). Confidence intervals on 1-run deterministic replays carry no stochastic model variance. Set an API key (GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY) and run 'npm run record -- --live' to record real model traces.`,
      '',
    );
  }
  if (report.placeholderPricingNotice) {
    lines.push(`> ${report.placeholderPricingNotice}`, '');
  }

  const passPowerKLine =
    report.totals.passPowerK.unbiasedMean !== null
      ? `- **pass^${report.totals.passPowerK.k} Reliability:** \`${formatPct(report.totals.passPowerK.unbiasedMean)}\` (unbiased across ${report.totals.passPowerK.eligibleTasksForUnbiased} task(s), conservative Wilson-low^${report.totals.passPowerK.k} \`${formatPct(report.totals.passPowerK.wilsonLowMean)}\`)`
      : `- **pass^${report.totals.passPowerK.k} Reliability:** \`N/A\` (requires >= ${report.totals.passPowerK.k} stochastic runs/case; 1-run deterministic mode)`;

  lines.push(
    `- **Mode:** \`${report.mode}\` | **Evidence:** \`${report.evidenceMode}\` | **Cases:** ${report.totals.cases} (${report.gate.blockerCases} blocker) | **Runs:** ${report.totals.passes}/${report.totals.runs} (${formatPct(report.totals.rawRunPassRate)})`,
    `- **Suite 95% CI:** \`[${formatPct(report.gate.suiteCi.low)}, ${formatPct(report.gate.suiteCi.high)}]\` (target lower bound \`>= ${formatPct(report.gate.target)}\`) | **Pooled Wilson 95% CI:** \`[${formatPct(report.totals.pooledWilson.low)}, ${formatPct(report.totals.pooledWilson.high)}]\``,
    passPowerKLine,
    `- **3+2 Triage:** ${report.totals.triageCounts.consistentPass} consistent pass, ${report.totals.triageCounts.flaky} flaky, ${report.totals.triageCounts.consistentFail} consistent fail`,
    `- **Spend & Latency:** \`$${report.totals.costUsd.toFixed(4)}\` (\`$${report.totals.costPerRunUsd.toFixed(4)}/run\`) | \`${report.totals.tokens.total}\` tokens | p50 \`${Math.round(report.totals.latencyMs.p50)}ms\` / p95 \`${Math.round(report.totals.latencyMs.p95)}ms\``,
  );

  if (report.judgeSummary) {
    const js = report.judgeSummary;
    const simNote =
      js.simulatedJudgeCalls > 0
        ? `, \`${js.simulatedJudgeCalls}\` simulated heuristic checks \`[SIMULATED]\` (not real judge verdicts)`
        : '';
    lines.push(
      `- **Tiered Judge:** \`${js.judgeCallsPerRun.toFixed(2)}\` real calls/run (\`${js.cheapJudgeCalls}\` cheap, \`${js.strongJudgeCalls}\` strong${simNote}, \`${js.skippedRubricAssertions}\` skipped by free deterministic checks)`,
    );
  }
  if (report.splitSummary) {
    const sp = report.splitSummary;
    lines.push(
      `- **Dev vs Held-Out Split:** Dev (${sp.devCases}) \`${formatPct(sp.devRate)}\` \`[${formatPct(sp.devCi95.low)}, ${formatPct(sp.devCi95.high)}]\` vs Held-out (${sp.heldoutCases}) \`${formatPct(sp.heldoutRate)}\` \`[${formatPct(sp.heldoutCi95.low)}, ${formatPct(sp.heldoutCi95.high)}]\` — overfit: \`${sp.overfitDetected}\``,
    );
  }
  if (report.calibrationSummary) {
    const cal = report.calibrationSummary;
    if (
      cal.status === 'calibrated' &&
      cal.humanCeilingKappa !== undefined &&
      cal.judgeConsensusKappa !== undefined
    ) {
      lines.push(
        `- **Judge Calibration:** \`CALIBRATED\` — Human ceiling κ=\`${cal.humanCeilingKappa.toFixed(3)}\`, Judge consensus κ=\`${cal.judgeConsensusKappa.toFixed(3)}\`${cal.labellingHtmlPath ? ` ([QA Labelling UI](${sanitizeHref(cal.labellingHtmlPath)}))` : ''}`,
      );
    } else {
      lines.push(
        `- **Judge Calibration:** \`${cal.status === 'pending_human_labels' ? 'PENDING_HUMAN_LABELS' : cal.status.toUpperCase()}\` — ${cal.note}${cal.labellingHtmlPath ? ` ([QA Labelling UI](${sanitizeHref(cal.labellingHtmlPath)}))` : ''}`,
      );
    }
  }
  if (report.mutationSummary) {
    const ms = report.mutationSummary;
    const auth = ms.byProvenance.author_synthetic;
    const tmpl = ms.byProvenance.placeholder_template;
    const prod = ms.byProvenance.production_incident;
    const ext = ms.byProvenance.frozen_external_model;
    lines.push(
      `- **Stratified Mutations:** Author Synthetic \`${auth ? `${auth.killedTiered}/${auth.totalMutants}` : 'n/a'}\` (author-coupled) | Placeholder Templates \`${tmpl.killedDeterministic}/${tmpl.totalMutants}\` det / \`${tmpl.killedTiered}/${tmpl.totalMutants}\` tiered (author-coupled) | Production Incidents \`${prod.killedTiered}/${prod.totalMutants}\` | Frozen External Model \`${ext.killedTiered}/${ext.totalMutants}\` — ${ms.honestyNote}`,
    );
  }
  if (report.selectionSummary) {
    const sel = report.selectionSummary;
    lines.push(
      `- **Change Selection:** mode=\`${sel.mode}\`, selected=${sel.selectedCases}, skipped=${sel.skippedUnchangedCases} (changed: \`${sel.changedComponents.join(', ') || 'none'}\`)`,
    );
  }
  if (report.driftSummary) {
    const dr = report.driftSummary;
    lines.push(
      `- **Nightly Provider Drift:** \`${dr.status}\`${dr.simulatedWarning ? ` (${dr.simulatedWarning})` : ''}`,
    );
  }
  if (report.failureAttributionSummary.totalAttributedFailures > 0) {
    const fa = report.failureAttributionSummary;
    const breakdown = fa.byLayer.map((b) => `\`${b.layer}\`: ${b.failedRuns}`).join(', ');
    lines.push(
      `- **Failure Attribution:** ${breakdown} — **Next fix:** ${fa.topRemediation ?? 'n/a'}`,
    );
  }

  lines.push(
    '',
    ...report.gate.reasons.map((r) => `> ${r}`),
    '',
    '| Case | Priority | Pass/Total | Wilson 95% CI | Triage | Cost | Notes |',
    '|---|---|---|---|---|---|---|',
  );

  for (const c of report.cases) {
    const notes =
      c.failureReasons.length > 0
        ? sanitizeMdCell(c.failureReasons.join('; '))
        : c.budgetTrips.length > 0
          ? sanitizeMdCell(`Budget trip: ${c.budgetTrips.join(', ')}`)
          : c.stoppedEarly
            ? '3-run early stop'
            : 'OK';
    const caseCell = c.isSimulated
      ? `\`${sanitizeMdCell(c.id)}\` \`[SIMULATED]\``
      : `\`${sanitizeMdCell(c.id)}\``;
    lines.push(
      `| ${caseCell} | ${c.priority} | ${c.passes}/${c.total} (${formatPct(c.passRate)}) | [${formatPct(c.wilson.low)}, ${formatPct(c.wilson.high)}] | ${formatTriageDisplay(c.triageLabel)} | $${c.costUsd.toFixed(4)} | ${notes} |`,
    );
  }

  if (report.baselineComparison) {
    const cmp = report.baselineComparison;
    const sign = cmp.delta >= 0 ? '+' : '';
    lines.push(
      '',
      `### Baseline Comparison: **${cmp.verdict.toUpperCase()}**`,
      `Baseline ${formatPct(cmp.rateA)} -> Candidate ${formatPct(cmp.rateB)} (${sign}${(cmp.delta * 100).toFixed(1)} pts, 95% CI [${(cmp.ci.low * 100).toFixed(1)}%, ${(cmp.ci.high * 100).toFixed(1)}%]).`,
    );
  }

  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* Standalone Trend Dashboard HTML (History + Flakiness + Sparkline)  */
/* ------------------------------------------------------------------ */

interface SuiteTrendPoint {
  runAt: string;
  mode: 'pr' | 'nightly';
  passes: number;
  runs: number;
  passRate: number;
  wilsonLow: number;
  wilsonHigh: number;
}

function buildSuiteTrendPoints(history: ResultsHistoryFile, maxPoints = 30): SuiteTrendPoint[] {
  const buckets = new Map<string, { mode: 'pr' | 'nightly'; passes: number; runs: number }>();

  for (const record of Object.values(history.cases)) {
    for (const entry of record.history) {
      if (entry.runs <= 0) continue;
      const prev = buckets.get(entry.runAt) ?? { mode: entry.mode, passes: 0, runs: 0 };
      prev.passes += entry.passes;
      prev.runs += entry.runs;
      buckets.set(entry.runAt, prev);
    }
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-maxPoints)
    .map(([runAt, agg]) => {
      const ci = wilson(agg.passes, agg.runs);
      return {
        runAt,
        mode: agg.mode,
        passes: agg.passes,
        runs: agg.runs,
        passRate: agg.runs > 0 ? agg.passes / agg.runs : 0,
        wilsonLow: ci.low,
        wilsonHigh: ci.high,
      };
    });
}

function renderTrendSparklineSvg(points: ReadonlyArray<SuiteTrendPoint>): string {
  if (points.length === 0) {
    return '<div class="empty-note">No historical runs recorded yet. Run evaluations across commits to populate trend telemetry.</div>';
  }

  const width = 640;
  const height = 200;
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const xFor = (idx: number): number =>
    points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
  const yFor = (rate: number): number => padT + (1 - Math.max(0, Math.min(1, rate))) * plotH;

  const upperPts = points.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.wilsonHigh).toFixed(1)}`);
  const lowerPts = [...points]
    .reverse()
    .map((p, revIdx) => {
      const origIdx = points.length - 1 - revIdx;
      return `${xFor(origIdx).toFixed(1)},${yFor(p.wilsonLow).toFixed(1)}`;
    });
  const bandPolygon = [...upperPts, ...lowerPts].join(' ');
  const linePoints = points.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.passRate).toFixed(1)}`).join(' ');

  const gridLines = [0, 0.5, 0.8, 1.0]
    .map((tick) => {
      const y = yFor(tick).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#273244" stroke-dasharray="${tick === 0.8 ? '4 3' : '2 2'}" /><text x="${padL - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#94a3b8">${Math.round(tick * 100)}%</text>`;
    })
    .join('');

  const dots = points
    .map((p, i) => {
      const cx = xFor(i).toFixed(1);
      const cy = yFor(p.passRate).toFixed(1);
      const tip = `${p.runAt} (${p.mode}): ${p.passes}/${p.runs} (${formatPct(p.passRate)}), Wilson 95% CI [${formatPct(p.wilsonLow)}, ${formatPct(p.wilsonHigh)}]`;
      return `<circle cx="${cx}" cy="${cy}" r="4" fill="#38bdf8" stroke="#0f172a" stroke-width="1.5"><title>${escapeHtml(tip)}</title></circle>`;
    })
    .join('');

  const firstLabel = escapeHtml(points[0]!.runAt.slice(0, 10));
  const lastLabel = escapeHtml(points[points.length - 1]!.runAt.slice(0, 10));

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Suite pass rate and Wilson 95% confidence interval trend">
    ${gridLines}
    ${points.length > 1 ? `<polygon points="${bandPolygon}" fill="rgba(56, 189, 248, 0.18)" />` : ''}
    ${points.length > 1 ? `<polyline points="${linePoints}" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />` : ''}
    ${dots}
    <text x="${padL}" y="${height - 6}" font-size="11" fill="#94a3b8">${firstLabel}</text>
    <text x="${width - padR}" y="${height - 6}" text-anchor="end" font-size="11" fill="#94a3b8">${lastLabel}</text>
  </svg>`;
}

function stabilityBadgeClass(stability: CaseStability): string {
  switch (stability) {
    case 'stable_pass':
      return 'badge-pass';
    case 'stable_fail':
      return 'badge-fail';
    case 'flaky':
      return 'badge-flaky';
    case 'new':
      return 'badge-new';
  }
}

/**
 * Renders a standalone, zero-CDN HTML trend dashboard from rolling `ResultsHistoryFile`
 * data (and optional latest `EvalSuiteReport` for latency/cost/verdict enrichment).
 */
export function renderHistoryDashboardHtml(
  history: ResultsHistoryFile,
  latestReport?: EvalSuiteReport,
): string {
  const trendPoints = buildSuiteTrendPoints(history);
  const latestPoint = trendPoints[trendPoints.length - 1];
  const latestCaseById = new Map<string, EvalCaseReport>(
    (latestReport?.cases ?? []).map((c) => [c.id, c]),
  );

  const analyses = Object.values(history.cases)
    .map((record) => {
      const analysis = analyzeCaseFlakiness(record);
      const lastEntry = record.history[record.history.length - 1];
      const latestRate =
        lastEntry && lastEntry.runs > 0 ? lastEntry.passes / lastEntry.runs : analysis.passRate;
      const latestPasses = lastEntry?.passes ?? 0;
      const latestRuns = lastEntry?.runs ?? 0;
      return {
        record,
        analysis,
        latestRate,
        latestPasses,
        latestRuns,
        reportCase: latestCaseById.get(record.caseId),
      };
    })
    .sort((a, b) => a.record.caseId.localeCompare(b.record.caseId));

  const flakyLeaderboard = [...analyses]
    .filter((item) => item.analysis.stability === 'flaky' || item.analysis.outcomeFlips > 0)
    .sort((a, b) => {
      if (b.analysis.outcomeFlips !== a.analysis.outcomeFlips) {
        return b.analysis.outcomeFlips - a.analysis.outcomeFlips;
      }
      if (b.analysis.flakinessScore !== a.analysis.flakinessScore) {
        return b.analysis.flakinessScore - a.analysis.flakinessScore;
      }
      return a.record.caseId.localeCompare(b.record.caseId);
    });

  const flakyCount = analyses.filter((item) => item.analysis.stability === 'flaky').length;
  const suiteTitle = latestReport ? latestReport.suiteName : 'Agent Evaluation Trend Dashboard';

  const leaderboardHtml =
    flakyLeaderboard.length === 0
      ? '<p class="empty-note">No flaky cases detected across the rolling window.</p>'
      : `<table>
          <thead>
            <tr>
              <th>Case ID</th>
              <th>Stability</th>
              <th>Outcome Flips</th>
              <th>Flakiness Score</th>
              <th>Window Pass Rate</th>
            </tr>
          </thead>
          <tbody>
            ${flakyLeaderboard
              .map(
                (item) => `<tr>
              <td><code>${escapeHtml(item.record.caseId)}</code></td>
              <td><span class="badge ${stabilityBadgeClass(item.analysis.stability)}">${escapeHtml(item.analysis.stability)}</span></td>
              <td>${item.analysis.outcomeFlips}</td>
              <td>${item.analysis.flakinessScore.toFixed(2)}</td>
              <td>${formatPct(item.analysis.passRate)} (${item.analysis.totalPasses}/${item.analysis.totalRuns})</td>
            </tr>`,
              )
              .join('\n')}
          </tbody>
        </table>`;

  const caseRowsHtml =
    analyses.length === 0
      ? '<tr><td colspan="7" class="empty-note">No cases recorded in history yet.</td></tr>'
      : analyses
          .map((item) => {
            const latCell = item.reportCase
              ? `${Math.round(item.reportCase.latencyMs.mean)} ms (p95 ${Math.round(item.reportCase.latencyMs.p95)} ms)`
              : '—';
            const costCell = item.reportCase ? `$${item.reportCase.costUsd.toFixed(4)}` : '—';
            return `<tr>
              <td><code>${escapeHtml(item.record.caseId)}</code></td>
              <td><span class="badge ${stabilityBadgeClass(item.analysis.stability)}">${escapeHtml(item.analysis.stability)}</span></td>
              <td>${formatPct(item.latestRate)} (${item.latestPasses}/${item.latestRuns})</td>
              <td>${item.analysis.outcomeFlips}</td>
              <td>${item.record.history.length}</td>
              <td>${escapeHtml(latCell)}</td>
              <td>${escapeHtml(costCell)}</td>
            </tr>`;
          })
          .join('\n');

  const latestSummaryCards = latestReport
    ? `<div class="kpi-card">
        <div class="kpi-label">Latest Gate Verdict</div>
        <div class="kpi-value ${latestReport.gate.passed ? 'text-pass' : 'text-fail'}">${escapeHtml(latestReport.gate.verdict)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Latest Total Cost</div>
        <div class="kpi-value">$${latestReport.totals.costUsd.toFixed(4)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Latest p95 Latency</div>
        <div class="kpi-value">${Math.round(latestReport.totals.latencyMs.p95)} ms</div>
      </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(suiteTitle)} — Trend Dashboard</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1120; color: #e2e8f0; margin: 0; padding: 24px; line-height: 1.5; }
    .container { max-width: 1080px; margin: 0 auto; }
    h1 { margin: 0 0 4px; font-size: 1.6rem; }
    h2 { margin: 28px 0 12px; font-size: 1.15rem; color: #f8fafc; border-bottom: 1px solid #1e293b; padding-bottom: 6px; }
    .subtitle { color: #94a3b8; font-size: 0.9rem; margin-bottom: 20px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 24px; }
    .kpi-card { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 14px 16px; }
    .kpi-label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; }
    .kpi-value { font-size: 1.35rem; font-weight: 700; margin-top: 4px; color: #f8fafc; }
    .text-pass { color: #4ade80; }
    .text-fail { color: #f87171; }
    .chart-card { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 16px; }
    table { width: 100%; border-collapse: collapse; background: #111827; border: 1px solid #1e293b; border-radius: 10px; overflow: hidden; font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #1e293b; }
    th { background: #162033; color: #cbd5e1; font-weight: 600; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.03em; }
    tr:last-child td { border-bottom: none; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85em; background: #1e293b; padding: 2px 6px; border-radius: 4px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
    .badge-pass { background: rgba(74, 222, 128, 0.16); color: #4ade80; }
    .badge-fail { background: rgba(248, 113, 113, 0.16); color: #f87171; }
    .badge-flaky { background: rgba(251, 191, 36, 0.18); color: #fbbf24; }
    .badge-new { background: rgba(148, 163, 184, 0.18); color: #cbd5e1; }
    .empty-note { color: #94a3b8; font-style: italic; padding: 12px 0; }
  </style>
</head>
<body>
  <div class="container">
    <h1>${escapeHtml(suiteTitle)} — Trend Dashboard</h1>
    <div class="subtitle">Updated ${escapeHtml(history.updatedAt)} &middot; ${analyses.length} tracked case(s) &middot; ${trendPoints.length} historical run(s)</div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Latest Suite Pass Rate</div>
        <div class="kpi-value">${latestPoint ? formatPct(latestPoint.passRate) : '—'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Latest Wilson 95% CI</div>
        <div class="kpi-value">${latestPoint ? `[${formatPct(latestPoint.wilsonLow)}, ${formatPct(latestPoint.wilsonHigh)}]` : '—'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Flaky Cases</div>
        <div class="kpi-value">${flakyCount}</div>
      </div>
      ${latestSummaryCards}
    </div>

    <h2>Suite Pass Rate &amp; Wilson 95% CI Trend</h2>
    <div class="chart-card">
      ${renderTrendSparklineSvg(trendPoints)}
    </div>

    <h2>Flaky-Case Leaderboard</h2>
    ${leaderboardHtml}

    <h2>Per-Case Trend &amp; Stability</h2>
    <table>
      <thead>
        <tr>
          <th>Case ID</th>
          <th>Stability</th>
          <th>Latest Pass Rate</th>
          <th>Flips</th>
          <th>History Entries</th>
          <th>Latest Latency</th>
          <th>Latest Cost</th>
        </tr>
      </thead>
      <tbody>
        ${caseRowsHtml}
      </tbody>
    </table>
  </div>
</body>
</html>
`;
}

/* ------------------------------------------------------------------ */
/* Per-Trace Waterfall & Agent Call-Graph SVG (Zero-CDN)               */
/* ------------------------------------------------------------------ */

export interface TraceWaterfallOptions {
  pivotEventSeq?: number;
  title?: string;
}

/**
 * Renders a self-contained zero-CDN HTML waterfall of every trace event
 * (user/model/tool/guardrail/handoff) with relative latency bars, fault badges,
 * and an optional highlighted causal pivot event.
 */
export function renderTraceWaterfallHtml(
  trace: Trace,
  opts: TraceWaterfallOptions = {},
): string {
  const maxLatency = Math.max(
    1,
    ...trace.events.map((e) => {
      if (e.type === 'model_turn') return e.latencyMs;
      if (e.type === 'tool_call') return e.durationMs;
      if (e.type === 'handoff') return e.durationMs ?? 0;
      return 0;
    }),
  );

  const rows = trace.events
    .map((ev) => {
      const isPivot = opts.pivotEventSeq !== undefined && ev.seq === opts.pivotEventSeq;
      const rowBg = isPivot ? 'background:#fef2f2;border-left:3px solid #dc2626;' : 'border-left:3px solid transparent;';
      let label = '';
      let durMs = 0;
      let badges = '';
      let barColor = '#64748b';

      if (ev.type === 'user_turn') {
        label = `user: ${ev.content.slice(0, 80)}`;
        barColor = '#0ea5e9';
      } else if (ev.type === 'model_turn') {
        durMs = ev.latencyMs;
        label = `model(${ev.returnedModel}) ${ev.finishReason}`;
        barColor = ev.finishReason === 'length' || ev.finishReason === 'error' ? '#dc2626' : '#2563eb';
        const tok = ev.usage.inputTokens + ev.usage.outputTokens + (ev.usage.reasoningTokens ?? 0);
        badges += ` <span class="early-tag">${tok} tok</span> <span class="early-tag">$${ev.costUsd.toFixed(4)}</span>`;
        if (ev.ttftMs !== undefined) badges += ` <span class="early-tag">ttft ${Math.round(ev.ttftMs)}ms</span>`;
        if (ev.agentId) badges += ` <span class="early-tag">@${escapeHtml(ev.agentId)}</span>`;
        if (ev.contextTrimmed) badges += ` <span class="badge triage-flaky">TRIMMED</span>`;
      } else if (ev.type === 'tool_call') {
        durMs = ev.durationMs;
        label = `tool(${ev.tool}) [${ev.status}]`;
        barColor = ev.status === 'ok' ? '#16a34a' : ev.status === 'empty' ? '#d97706' : '#dc2626';
        if (ev.injectedFault) badges += ` <span class="badge priority-blocker">FAULT:${escapeHtml(ev.injectedFault)}</span>`;
        if (ev.attempt > 1) badges += ` <span class="early-tag">attempt ${ev.attempt}</span>`;
        if (ev.agentId) badges += ` <span class="early-tag">@${escapeHtml(ev.agentId)}</span>`;
      } else if (ev.type === 'guardrail') {
        label = `guardrail(${ev.kind}): ${ev.limit ?? ''} ${ev.detail ?? ''}`;
        barColor = '#dc2626';
        badges += ` <span class="badge priority-blocker">${escapeHtml(ev.kind)}</span>`;
      } else if (ev.type === 'handoff') {
        durMs = ev.durationMs ?? 0;
        label = `handoff ${ev.fromAgent} -> ${ev.toAgent} [${ev.status}]`;
        barColor = ev.status === 'ok' ? '#7c3aed' : '#dc2626';
      }

      if (isPivot) {
        badges += ` <span class="badge priority-blocker">CAUSAL PIVOT</span>`;
      }
      const widthPct = Math.max(durMs > 0 ? 4 : 0, (durMs / maxLatency) * 100);
      return `<div style="display:grid;grid-template-columns:46px 1fr 120px 64px;gap:8px;align-items:center;padding:4px 6px;font-size:11.5px;border-bottom:1px solid #e2e8f0;${rowBg}">
        <span class="mono muted">#${ev.seq}</span>
        <span><span class="mono">${escapeHtml(label)}</span>${badges}</span>
        <span style="background:#f1f5f9;height:8px;border-radius:4px;overflow:hidden"><span style="display:block;height:100%;width:${widthPct.toFixed(1)}%;background:${barColor}"></span></span>
        <span class="mono muted" style="text-align:right">${Math.round(durMs)}ms</span>
      </div>`;
    })
    .join('');

  const heading = opts.title ? `Trace Waterfall — ${escapeHtml(opts.title)}` : `Trace Waterfall (${escapeHtml(trace.traceId)})`;
  return `<div style="border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;overflow:hidden">
    <div style="padding:6px 10px;background:#f8fafc;border-bottom:1px solid #cbd5e1;font-size:12px;font-weight:600">${heading}</div>
    ${rows || '<div style="padding:8px;font-size:12px" class="muted">No events recorded.</div>'}
  </div>`;
}

/**
 * Renders a compact inline SVG call graph of tool calls, repeated-call counts,
 * error statuses, and multi-agent handoff edges (zero external dependencies).
 */
export function renderAgentGraphSvg(trace: Trace): string {
  const nodes: string[] = [];
  const counts = new Map<string, number>();
  const errors = new Set<string>();
  const edges: Array<{ from: string; to: string; kind: 'seq' | 'error' | 'handoff' }> = [];

  let prevNode: string | undefined;
  for (const ev of trace.events) {
    if (ev.type === 'tool_call') {
      const id = ev.tool;
      if (!nodes.includes(id)) nodes.push(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (ev.status !== 'ok') errors.add(id);
      if (prevNode) {
        edges.push({ from: prevNode, to: id, kind: ev.status !== 'ok' ? 'error' : 'seq' });
      }
      prevNode = id;
    } else if (ev.type === 'handoff') {
      if (!nodes.includes(ev.fromAgent)) nodes.push(ev.fromAgent);
      if (!nodes.includes(ev.toAgent)) nodes.push(ev.toAgent);
      edges.push({ from: ev.fromAgent, to: ev.toAgent, kind: 'handoff' });
      prevNode = ev.toAgent;
    }
  }

  if (nodes.length === 0) {
    return `<svg viewBox="0 0 260 40" width="260" height="40" role="img" aria-label="Empty agent call graph"><text x="10" y="24" font-size="11" fill="#64748b">No tool or handoff nodes in trace.</text></svg>`;
  }

  const nodeW = 128;
  const nodeH = 34;
  const gap = 36;
  const width = Math.max(260, nodes.length * (nodeW + gap) + 20);
  const height = 74;
  const pos = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, idx) => {
    pos.set(n, { x: 14 + idx * (nodeW + gap), y: 20 });
  });

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return '';
      const stroke = e.kind === 'error' ? '#dc2626' : e.kind === 'handoff' ? '#7c3aed' : '#475569';
      const dash = e.kind === 'handoff' ? ' stroke-dasharray="4 2"' : '';
      if (e.from === e.to) {
        return `<path d="M ${a.x + nodeW / 2 - 14} ${a.y} C ${a.x + nodeW / 2 - 20} 2, ${a.x + nodeW / 2 + 20} 2, ${a.x + nodeW / 2 + 14} ${a.y}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`;
      }
      const x1 = a.x + nodeW;
      const x2 = b.x;
      const y = a.y + nodeH / 2;
      return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${stroke}" stroke-width="1.5"${dash}/>`;
    })
    .join('');

  const nodeSvg = nodes
    .map((n) => {
      const p = pos.get(n)!;
      const count = counts.get(n) ?? 0;
      const fill = errors.has(n) ? '#fee2e2' : count > 1 ? '#fef9c3' : '#eff6ff';
      const stroke = errors.has(n) ? '#dc2626' : count > 1 ? '#ca8a04' : '#2563eb';
      const label = n.length > 15 ? `${n.slice(0, 14)}…` : n;
      const badge = count > 0 ? ` ×${count}` : '';
      return `<g><rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/><text x="${p.x + nodeW / 2}" y="${p.y + 21}" text-anchor="middle" font-size="11" font-family="ui-monospace,monospace" fill="#0f172a">${escapeHtml(label + badge)}</text></g>`;
    })
    .join('');

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Agent tool and handoff call graph" style="max-width:${width}px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px">${edgeSvg}${nodeSvg}</svg>`;
}
