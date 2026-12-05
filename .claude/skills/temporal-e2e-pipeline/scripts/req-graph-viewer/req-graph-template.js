/**
 * req-graph-template.js -- standalone HTML viewer for the Temporal requirements graph (schema v1.0).
 * Self-contained: no network, no build step. All dynamic text is escaped before it reaches innerHTML.
 */

const { cspMeta } = require('../../../orkest-core/scripts/viewer-safety');

const NODE_LABELS = {
  actor: 'Actors', step: 'Steps', activity: 'Activities', interaction: 'Interactions', timer: 'Timers',
  compensation: 'Compensations', decision: 'Decisions', entity: 'Entities', 'open-question': 'Open questions',
};

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** JSON that is safe to embed inside a <script> element. */
function toScriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function renderRequirementsGraphHtml(graphData) {
  const title = (graphData.meta && graphData.meta.projectName) || 'Temporal Workflow Requirements';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${cspMeta()}
  <title>${escapeHtml(title)} — Temporal Requirements Graph</title>
  <style>
    :root { --bg:#0f172a; --surface:#1e293b; --border:#334155; --text:#f8fafc; --muted:#94a3b8; --primary:#6366f1; --accent:#06b6d4; --ok:#10b981; --warn:#f59e0b; --bad:#ef4444; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); display: flex; height: 100vh; overflow: hidden; }
    #sidebar { width: 380px; background: var(--surface); border-right: 1px solid var(--border); display: flex; flex-direction: column; }
    #header { padding: 1.1rem 1.25rem; border-bottom: 1px solid var(--border); }
    #header h1 { font-size: 1.1rem; }
    #header p { font-size: .8rem; color: var(--muted); margin-top: .2rem; }
    #search { margin: .75rem 1.25rem 0; padding: .5rem .7rem; border-radius: .4rem; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
    #filters { padding: .75rem 1.25rem; display: flex; gap: .4rem; flex-wrap: wrap; border-bottom: 1px solid var(--border); }
    .badge { font-size: .72rem; padding: .25rem .55rem; border-radius: 9999px; background: var(--border); color: #cbd5e1; cursor: pointer; border: 0; }
    .badge.active { background: var(--primary); color: #fff; }
    #list { flex: 1; overflow-y: auto; padding: .75rem; }
    .card { background: var(--bg); border: 1px solid var(--border); border-radius: .5rem; padding: .65rem .75rem; margin-bottom: .45rem; cursor: pointer; }
    .card:hover { border-color: var(--accent); }
    .card.selected { border-color: var(--primary); background: #1e1e38; }
    .card-title { display: flex; justify-content: space-between; gap: .5rem; font-weight: 600; font-size: .85rem; }
    .type { font-size: .65rem; text-transform: uppercase; padding: .1rem .4rem; border-radius: .25rem; background: var(--border); white-space: nowrap; }
    .card-desc { font-size: .78rem; color: var(--muted); margin-top: .3rem; }
    #main { flex: 1; overflow-y: auto; padding: 2rem; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: .75rem; padding: 1.25rem 1.5rem; margin-bottom: 1.25rem; }
    .panel h2 { font-size: 1rem; color: var(--accent); margin-bottom: .8rem; }
    table { width: 100%; border-collapse: collapse; font-size: .85rem; }
    td { padding: .35rem .5rem; border-bottom: 1px solid var(--border); vertical-align: top; }
    td:first-child { color: var(--muted); width: 190px; }
    .tag { display: inline-block; padding: .15rem .5rem; border-radius: .25rem; font-size: .72rem; margin: 0 .4rem .4rem 0; background: rgba(16,185,129,.18); color: #34d399; border: 1px solid var(--ok); }
    .tag.blocking { background: rgba(239,68,68,.18); color: #f87171; border-color: var(--bad); }
    .link { color: #a5b4fc; cursor: pointer; text-decoration: underline; }
    blockquote { border-left: 3px solid var(--primary); padding-left: .8rem; margin: .5rem 0; color: #cbd5e1; font-size: .85rem; }
    .meta { color: var(--muted); font-size: .75rem; }
  </style>
</head>
<body>
  <div id="sidebar">
    <div id="header"><h1 id="title"></h1><p>Temporal requirements &amp; traceability graph</p></div>
    <input id="search" type="search" placeholder="Search nodes…" aria-label="Search nodes">
    <div id="filters"></div>
    <div id="list"></div>
  </div>
  <div id="main"><div id="details"></div></div>

  <script>
    const graph = ${toScriptJson(graphData)};
    const LABELS = ${toScriptJson(NODE_LABELS)};
    const nodes = graph.nodes || [];
    const edges = graph.edges || [];
    const byId = new Map(nodes.map(n => [n.id, n]));
    const HIDDEN_FIELDS = new Set(['id', 'type', 'sources', 'relationship', 'relatedNodes', 'resolutionStatus']);
    let filter = 'all', query = '', selected = null;

    function esc(s) {
      return s === null || s === undefined ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    const nodeName = n => n.label || n.summary || n.text || n.id;
    const nodeText = n => (n.id + ' ' + nodeName(n) + ' ' + (n.targetSystem || '') + ' ' + (n.summary || '')).toLowerCase();

    function renderFilters() {
      const counts = {};
      nodes.forEach(n => { counts[n.type] = (counts[n.type] || 0) + 1; });
      const items = [['all', 'All (' + nodes.length + ')']].concat(Object.keys(LABELS).filter(t => counts[t]).map(t => [t, LABELS[t] + ' (' + counts[t] + ')']));
      const box = document.getElementById('filters');
      box.innerHTML = '';
      items.forEach(([key, label]) => {
        const b = document.createElement('button');
        b.className = 'badge' + (filter === key ? ' active' : '');
        b.textContent = label;
        b.onclick = () => { filter = key; renderFilters(); renderList(); };
        box.appendChild(b);
      });
    }

    function renderList() {
      const box = document.getElementById('list');
      box.innerHTML = '';
      nodes.filter(n => (filter === 'all' || n.type === filter) && nodeText(n).includes(query)).forEach(n => {
        const d = document.createElement('div');
        d.className = 'card' + (n.id === selected ? ' selected' : '');
        d.onclick = () => select(n.id);
        d.innerHTML = '<div class="card-title"><span>' + esc(n.id) + ': ' + esc(nodeName(n).slice(0, 40)) + '</span><span class="type">' + esc(n.type) + '</span></div>'
          + '<div class="card-desc">' + esc((n.summary || n.targetSystem || n.classification || n.interactionKind || n.timerKind || n.severity || '').slice(0, 70)) + '</div>';
        box.appendChild(d);
      });
    }

    function fieldRows(n) {
      return Object.keys(n).filter(k => !HIDDEN_FIELDS.has(k)).map(k => {
        const v = n[k];
        const text = Array.isArray(v) ? (v.length ? v.map(x => typeof x === 'object' ? JSON.stringify(x) : x).join(', ') : '—') : (v === '' ? '—' : String(v));
        const linked = Array.isArray(v) ? v.map(x => byId.has(x) ? '<span class="link" data-id="' + esc(x) + '">' + esc(x) + '</span>' : esc(typeof x === 'object' ? JSON.stringify(x) : x)).join(', ') : esc(text);
        return '<tr><td>' + esc(k) + '</td><td>' + (Array.isArray(v) && v.length ? linked : esc(text)) + '</td></tr>';
      }).join('');
    }

    function connections(n) {
      const out = edges.filter(e => e.from === n.id).map(e => [e.rel + ' →', e.to]);
      const inc = edges.filter(e => e.to === n.id).map(e => ['← ' + e.rel, e.from]);
      const rows = out.concat(inc).map(([rel, id]) => {
        const other = byId.get(id);
        return '<tr><td>' + esc(rel) + '</td><td><span class="link" data-id="' + esc(id) + '">' + esc(id) + '</span> ' + esc(other ? nodeName(other).slice(0, 70) : '') + '</td></tr>';
      });
      return rows.length ? '<table>' + rows.join('') + '</table>' : '<p class="meta">No connections.</p>';
    }

    function provenance(n) {
      return (n.sources || []).map(s => '<blockquote>' + esc(s.fragment) + '<div class="meta">'
        + esc(s.ref) + (s.page ? ' · page ' + esc(s.page) : '') + (s.line ? ' · line ' + esc(s.line) : '')
        + ' · confidence ' + esc(s.confidence) + ' · ' + esc(s.extractionModel) + '</div></blockquote>').join('') || '<p class="meta">No source evidence.</p>';
    }

    function select(id) {
      selected = id;
      renderList();
      const n = byId.get(id);
      if (!n) return;
      const status = n.resolutionStatus ? '<span class="tag' + (n.severity === 'blocking' && n.resolutionStatus === 'unresolved' ? ' blocking' : '') + '">' + esc(n.resolutionStatus) + '</span>' : '';
      document.getElementById('details').innerHTML =
        '<div class="panel"><h2>[' + esc(n.id) + '] ' + esc(nodeName(n)) + '</h2><span class="tag">' + esc(n.type) + '</span>' + status
        + '<table>' + fieldRows(n) + '</table></div>'
        + '<div class="panel"><h2>Connections</h2>' + connections(n) + '</div>'
        + '<div class="panel"><h2>Source evidence</h2>' + provenance(n) + '</div>';
      bindLinks();
    }

    function bindLinks() {
      document.querySelectorAll('[data-id]').forEach(el => { el.onclick = () => select(el.dataset.id); });
    }

    function overview() {
      const flags = Object.entries(graph.capabilityFlags || {}).filter(([, v]) => v).map(([k]) => '<span class="tag">' + esc(k) + '</span>').join('') || '<span class="meta">None</span>';
      const blocking = nodes.filter(n => n.type === 'open-question' && n.severity === 'blocking' && n.resolutionStatus === 'unresolved');
      document.getElementById('details').innerHTML =
        '<div class="panel"><h2>Overview</h2><p>' + nodes.length + ' nodes · ' + edges.length + ' edges · AI tier: ' + esc((graph.aiHints || {}).tier) + '</p>'
        + '<p class="meta">Select a node to see its fields, connections and source evidence.</p></div>'
        + '<div class="panel"><h2>Active capabilities</h2>' + flags + '</div>'
        + '<div class="panel"><h2>Blocking open questions (' + blocking.length + ')</h2>'
        + (blocking.map(q => '<p><span class="link" data-id="' + esc(q.id) + '">' + esc(q.id) + '</span> ' + esc(q.text) + '</p>').join('') || '<p class="meta">None.</p>') + '</div>';
      bindLinks();
    }

    document.getElementById('title').textContent = ${toScriptJson(title)};
    document.getElementById('search').addEventListener('input', e => { query = e.target.value.toLowerCase(); renderList(); });
    renderFilters(); renderList(); overview();
  </script>
</body>
</html>`;
}

module.exports = { renderRequirementsGraphHtml, escapeHtml, toScriptJson };
