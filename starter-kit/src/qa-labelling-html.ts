// qa-labelling-html.ts: Standalone zero-CDN Dual-QA blind annotation web app renderer.
// Re-exported from judge.ts for 100% backward compatibility.

import { computeQaQueueHash, type QaLabellingQueueFile } from './judge.js';

export interface QaLabellingHtmlOptions {
  title?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Renders a self-contained, blind Dual-QA HTML labelling workstation.
 * Deliberately excludes all LLM judge verdicts/scores so human annotators never anchor on AI outputs.
 */
export function renderQaLabellingHtml(
  queue: QaLabellingQueueFile,
  opts: QaLabellingHtmlOptions = {},
): string {
  const title = opts.title ?? 'Blind Dual-QA Rubric Labelling Workstation';
  const queueHash = computeQaQueueHash(queue);
  const simulatedCount = queue.items.filter((i) => i.recordingSource === 'simulated').length;
  const liveCount = queue.items.length - simulatedCount;

  // Blind payload: strictly omits any judge score, rationale, or expected verdict.
  const blindPayload = {
    schemaVersion: queue.schemaVersion,
    queueHash,
    generatedAt: queue.generatedAt,
    agentModel: queue.agentModel,
    items: queue.items.map((i) => ({
      id: i.id,
      caseId: i.caseId,
      category: i.category,
      rubricId: i.rubricId,
      criteria: i.criteria,
      inputContext: i.inputContext,
      outputText: i.outputText,
      recordingHash: i.recordingHash,
      recordingSource: i.recordingSource,
      sampledAt: i.sampledAt,
    })),
  };

  const warningBannerHtml =
    simulatedCount > 0
      ? `<div class="banner warn" role="alert">
          <span class="verdict-pill warn-pill">SIMULATED RECORDINGS</span>
          <div class="banner-text">
            <strong>${simulatedCount} of ${queue.items.length}</strong> sampled outputs originate from
            <code>simulated</code> recordings (${liveCount} from <code>live</code> provider traffic).
            Labels on simulated items validate pipeline wiring; re-sample from live model recordings before production calibration sign-off.
          </div>
        </div>`
      : '';

  const initialCardsHtml = queue.items
    .map(
      (item, index) => `
      <article class="card item-card" id="item-card-${index}" data-index="${index}" data-item-id="${escapeHtml(item.id)}">
        <div class="item-head">
          <div>
            <span class="mono muted-sm">#${index + 1}</span>
            <strong class="case-id">${escapeHtml(item.caseId)}</strong>
            <span class="badge badge-cat">${escapeHtml(item.category)}</span>
            <span class="badge badge-rubric">${escapeHtml(item.rubricId)}</span>
            <span class="badge ${item.recordingSource === 'live' ? 'badge-live' : 'badge-sim'}">${escapeHtml(item.recordingSource)}</span>
          </div>
          <div class="mono muted-sm">id: ${escapeHtml(item.id)} · sha: ${escapeHtml(item.recordingHash.slice(0, 10))}</div>
        </div>
        <div class="field-block">
          <div class="field-label">Rubric Criteria</div>
          <div class="criteria-box">${escapeHtml(item.criteria)}</div>
        </div>
        <div class="grid-two">
          <div class="field-block">
            <div class="field-label">Task / Conversation Context</div>
            <pre class="code-box">${escapeHtml(item.inputContext || '(no additional context)')}</pre>
          </div>
          <div class="field-block">
            <div class="field-label">Candidate Agent Output</div>
            <pre class="code-box output-box">${escapeHtml(item.outputText)}</pre>
          </div>
        </div>
        <div class="controls-row">
          <div class="btn-group" role="group" aria-label="Label choices for ${escapeHtml(item.id)}">
            <button type="button" class="choice-btn pass-btn" data-action="label" data-index="${index}" data-choice="pass">Pass (P)</button>
            <button type="button" class="choice-btn fail-btn" data-action="label" data-index="${index}" data-choice="fail">Fail (F)</button>
            <button type="button" class="choice-btn unsure-btn" data-action="label" data-index="${index}" data-choice="unsure">Unsure (U)</button>
          </div>
          <input
            type="text"
            class="note-input"
            data-note-index="${index}"
            placeholder="Optional rationale / ambiguity note..."
            aria-label="Annotator rationale note for ${escapeHtml(item.id)}"
          />
        </div>
      </article>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root {
  --bg: #f7f9fc;
  --surface: #ffffff;
  --surface2: #f0f3f8;
  --border: #dde2ea;
  --text: #0d1424;
  --muted: #5a6578;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #059669;
  --ok-soft: rgba(5, 150, 105, 0.13);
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
    --accent-soft: rgba(77, 163, 255, 0.15);
    --ok: #34d399;
    --ok-soft: rgba(52, 211, 153, 0.15);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.16);
    --bad: #ff6b6b;
    --bad-soft: rgba(255, 107, 107, 0.16);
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
.wrap { max-width: 1180px; margin: 0 auto; padding: 28px 20px 64px; }
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 18px;
}
.eyebrow {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}
h1 { font-size: clamp(21px, 3vw, 29px); margin: 4px 0; letter-spacing: -0.02em; }
.meta, .mono { font-family: var(--mono); }
.meta { font-size: 12px; color: var(--muted); }
.muted-sm { color: var(--muted); font-size: 12px; }
.banner {
  border-radius: 12px;
  padding: 14px 18px;
  margin-bottom: 18px;
  border: 1px solid var(--warn);
  background: var(--warn-soft);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.verdict-pill {
  font-family: var(--mono);
  font-weight: 700;
  font-size: 11.5px;
  letter-spacing: 0.07em;
  padding: 4px 10px;
  border-radius: 6px;
  color: #fff;
}
.warn-pill { background: #c2740a; }
.banner-text { flex: 1; min-width: 240px; font-size: 13.5px; }
.toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin-bottom: 18px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.05);
}
.toolbar-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}
.annotator-box {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--mono);
  font-size: 12.5px;
}
.annotator-box input {
  font-family: var(--mono);
  font-size: 13px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  width: 150px;
}
.action-btns { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.btn {
  font-family: var(--mono);
  font-size: 12.5px;
  cursor: pointer;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  padding: 7px 13px;
  border-radius: 8px;
}
.btn:hover { border-color: var(--accent); color: var(--accent); }
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
  font-weight: 600;
}
.btn-primary:hover { opacity: 0.92; color: #ffffff; }
.progress-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 14px;
}
.progress-wrap { flex: 1; min-width: 220px; }
.progress-track {
  height: 9px;
  border-radius: 999px;
  background: var(--surface2);
  overflow: hidden;
  border: 1px solid var(--border);
  margin-top: 4px;
}
.progress-fill {
  height: 100%;
  width: 0%;
  background: var(--ok);
  transition: width 0.15s ease;
}
.filters { display: flex; flex-wrap: wrap; gap: 6px; }
.filter-btn {
  font-family: var(--mono);
  font-size: 11.5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--muted);
  cursor: pointer;
}
.filter-btn.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
  margin-bottom: 14px;
}
.item-card.focused {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.item-card.hidden { display: none; }
.item-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.case-id { font-family: var(--mono); font-size: 13.5px; margin: 0 6px; }
.badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  margin-right: 4px;
}
.badge-cat { background: var(--accent-soft); color: var(--accent); }
.badge-rubric { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
.badge-live { background: var(--ok-soft); color: var(--ok); }
.badge-sim { background: var(--warn-soft); color: var(--warn); }
.field-block { margin-bottom: 12px; }
.field-label {
  font-family: var(--mono);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin-bottom: 4px;
}
.criteria-box {
  background: var(--surface2);
  border-left: 3px solid var(--accent);
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 13.5px;
}
.grid-two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 12px;
}
.code-box {
  margin: 0;
  padding: 11px 12px;
  background: var(--surface2);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-family: var(--mono);
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
}
.controls-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
}
.btn-group { display: flex; gap: 6px; }
.choice-btn {
  font-family: var(--mono);
  font-size: 12.5px;
  font-weight: 600;
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
  cursor: pointer;
}
.choice-btn.selected-pass { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
.choice-btn.selected-fail { background: var(--bad-soft); border-color: var(--bad); color: var(--bad); }
.choice-btn.selected-unsure { background: var(--warn-soft); border-color: var(--warn); color: var(--warn); }
.note-input {
  flex: 1;
  min-width: 220px;
  font-size: 13px;
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface2);
  color: var(--text);
}
.kbd-hint {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 14px;
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">Blind Human Calibration · Zero AI Anchor</div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">
        Queue SHA-256: <code>${escapeHtml(queueHash.slice(0, 16))}</code> ·
        Agent Model: <code>${escapeHtml(queue.agentModel)}</code> ·
        Items: <strong>${queue.items.length}</strong> ·
        Generated: ${escapeHtml(queue.generatedAt)}
      </div>
    </div>
  </header>

  ${warningBannerHtml}

  <section class="toolbar" aria-label="Labelling controls">
    <div class="toolbar-top">
      <label class="annotator-box">
        <span>Annotator ID:</span>
        <input id="annotator-id" type="text" value="qa_1" placeholder="qa_1 or qa_2" />
      </label>
      <div class="action-btns">
        <input id="import-json-input" type="file" accept="application/json,.json" style="display:none" />
        <button type="button" class="btn" id="import-json-btn">Import JSON</button>
        <button type="button" class="btn btn-primary" id="download-json-btn">Download qa_labels_qa_1.json</button>
      </div>
    </div>
    <div class="progress-row">
      <div class="progress-wrap">
        <div class="mono muted-sm" id="progress-label">0 / ${queue.items.length} labelled (0%)</div>
        <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
      </div>
      <div class="filters" role="tablist" aria-label="Filter items">
        <button type="button" class="filter-btn active" data-filter="all">All</button>
        <button type="button" class="filter-btn" data-filter="unlabelled">Unlabelled</button>
        <button type="button" class="filter-btn" data-filter="pass">Pass</button>
        <button type="button" class="filter-btn" data-filter="fail">Fail</button>
        <button type="button" class="filter-btn" data-filter="unsure">Unsure</button>
      </div>
    </div>
  </section>

  <div class="kbd-hint">
    Shortcuts: <code>P</code> = Pass · <code>F</code> = Fail · <code>U</code> = Unsure ·
    <code>J</code> / <code>↓</code> = Next item · <code>K</code> / <code>↑</code> = Previous item · Auto-saved to localStorage.
  </div>

  <main id="items-container">
    ${initialCardsHtml}
  </main>
</div>

<script>
(function () {
  const QUEUE = ${safeJsonForInlineScript(blindPayload)};
  const annotatorInput = document.getElementById('annotator-id');
  const downloadBtn = document.getElementById('download-json-btn');
  const importBtn = document.getElementById('import-json-btn');
  const importInput = document.getElementById('import-json-input');
  const progressLabel = document.getElementById('progress-label');
  const progressFill = document.getElementById('progress-fill');
  const cards = Array.from(document.querySelectorAll('.item-card'));
  const filterBtns = Array.from(document.querySelectorAll('.filter-btn'));

  let activeIndex = 0;
  let activeFilter = 'all';
  let stateByItemId = {};

  function sanitizeAnnotatorId() {
    const raw = (annotatorInput.value || 'qa_1').trim();
    return raw.replace(/[^A-Za-z0-9_-]/g, '_') || 'qa_1';
  }

  function storageKey() {
    return 'agy_dual_qa_labels:' + QUEUE.queueHash + ':' + sanitizeAnnotatorId();
  }

  function loadFromStorage() {
    stateByItemId = {};
    try {
      const saved = localStorage.getItem(storageKey());
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') stateByItemId = parsed;
      }
    } catch (_) {}
  }

  function saveToStorage() {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(stateByItemId));
    } catch (_) {}
  }

  function setLabel(index, label) {
    const item = QUEUE.items[index];
    if (!item) return;
    const prev = stateByItemId[item.id] || {};
    stateByItemId[item.id] = {
      itemId: item.id,
      label: label,
      note: prev.note || '',
      labelledAt: new Date().toISOString(),
    };
    saveToStorage();
    renderState();
  }

  function setNote(index, note) {
    const item = QUEUE.items[index];
    if (!item) return;
    const prev = stateByItemId[item.id] || { itemId: item.id };
    stateByItemId[item.id] = {
      itemId: item.id,
      label: prev.label || undefined,
      note: note,
      labelledAt: prev.labelledAt || new Date().toISOString(),
    };
    saveToStorage();
  }

  function renderState() {
    const annotator = sanitizeAnnotatorId();
    downloadBtn.textContent = 'Download qa_labels_' + annotator + '.json';

    let labelledCount = 0;
    QUEUE.items.forEach(function (item, idx) {
      const entry = stateByItemId[item.id];
      const lbl = entry && entry.label;
      if (lbl === 'pass' || lbl === 'fail' || lbl === 'unsure') labelledCount += 1;

      const card = cards[idx];
      if (!card) return;
      card.classList.toggle('focused', idx === activeIndex);

      const passBtn = card.querySelector('.pass-btn');
      const failBtn = card.querySelector('.fail-btn');
      const unsureBtn = card.querySelector('.unsure-btn');
      const noteInput = card.querySelector('.note-input');

      passBtn.classList.toggle('selected-pass', lbl === 'pass');
      failBtn.classList.toggle('selected-fail', lbl === 'fail');
      unsureBtn.classList.toggle('selected-unsure', lbl === 'unsure');
      if (document.activeElement !== noteInput) {
        noteInput.value = (entry && entry.note) || '';
      }

      let visible = true;
      if (activeFilter === 'unlabelled') visible = !lbl;
      else if (activeFilter !== 'all') visible = lbl === activeFilter;
      card.classList.toggle('hidden', !visible);
    });

    const total = QUEUE.items.length;
    const pct = total > 0 ? Math.round((labelledCount / total) * 100) : 0;
    progressLabel.textContent = labelledCount + ' / ' + total + ' labelled (' + pct + '%)';
    progressFill.style.width = pct + '%';
  }

  function moveFocus(delta) {
    const visibleIndices = cards
      .map(function (c, i) { return c.classList.contains('hidden') ? -1 : i; })
      .filter(function (i) { return i >= 0; });
    if (visibleIndices.length === 0) return;
    const pos = visibleIndices.indexOf(activeIndex);
    const nextPos = pos === -1 ? 0 : Math.max(0, Math.min(visibleIndices.length - 1, pos + delta));
    activeIndex = visibleIndices[nextPos];
    renderState();
    cards[activeIndex].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  document.addEventListener('click', function (ev) {
    const btn = ev.target.closest('[data-action="label"]');
    if (btn) {
      const idx = Number(btn.getAttribute('data-index'));
      const choice = btn.getAttribute('data-choice');
      activeIndex = idx;
      setLabel(idx, choice);
      return;
    }
    const card = ev.target.closest('.item-card');
    if (card) {
      activeIndex = Number(card.getAttribute('data-index'));
      renderState();
    }
  });

  document.addEventListener('input', function (ev) {
    if (ev.target && ev.target.hasAttribute('data-note-index')) {
      const idx = Number(ev.target.getAttribute('data-note-index'));
      setNote(idx, ev.target.value);
    }
  });

  annotatorInput.addEventListener('change', function () {
    loadFromStorage();
    renderState();
  });

  filterBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      activeFilter = btn.getAttribute('data-filter') || 'all';
      filterBtns.forEach(function (b) { b.classList.toggle('active', b === btn); });
      renderState();
    });
  });

  document.addEventListener('keydown', function (ev) {
    const tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const key = ev.key.toLowerCase();
    if (key === 'p') { ev.preventDefault(); setLabel(activeIndex, 'pass'); moveFocus(1); }
    else if (key === 'f') { ev.preventDefault(); setLabel(activeIndex, 'fail'); moveFocus(1); }
    else if (key === 'u') { ev.preventDefault(); setLabel(activeIndex, 'unsure'); moveFocus(1); }
    else if (key === 'j' || ev.key === 'ArrowDown') { ev.preventDefault(); moveFocus(1); }
    else if (key === 'k' || ev.key === 'ArrowUp') { ev.preventDefault(); moveFocus(-1); }
  });

  importBtn.addEventListener('click', function () { importInput.click(); });
  importInput.addEventListener('change', function () {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (parsed.annotatorId) annotatorInput.value = parsed.annotatorId;
        stateByItemId = {};
        (parsed.labels || []).forEach(function (entry) {
          if (entry && entry.itemId) stateByItemId[entry.itemId] = entry;
        });
        saveToStorage();
        renderState();
      } catch (err) {
        alert('Invalid QA label JSON file: ' + err);
      }
    };
    reader.readAsText(file);
  });

  downloadBtn.addEventListener('click', function () {
    const annotatorId = sanitizeAnnotatorId();
    const labels = QUEUE.items
      .map(function (item) { return stateByItemId[item.id]; })
      .filter(function (e) {
        return e && (e.label === 'pass' || e.label === 'fail' || e.label === 'unsure');
      })
      .map(function (e) {
        const out = {
          itemId: e.itemId,
          label: e.label,
          labelledAt: e.labelledAt || new Date().toISOString(),
        };
        if (e.note && e.note.trim()) out.note = e.note.trim();
        return out;
      });

    const payload = {
      schemaVersion: 1,
      annotatorId: annotatorId,
      submittedAt: new Date().toISOString(),
      queueHash: QUEUE.queueHash,
      labels: labels,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'qa_labels_' + annotatorId + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  loadFromStorage();
  renderState();
})();
</script>
</body>
</html>`;
}
