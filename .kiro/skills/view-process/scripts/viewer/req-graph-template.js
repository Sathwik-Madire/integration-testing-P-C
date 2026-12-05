/**
 * req-graph-template.js — renders a standalone, self-contained HTML viewer for a
 * BRD requirements graph (schema v1.2). No CDN, no server: the graph data is
 * embedded as JSON and the whole client is vanilla JS + inline SVG.
 *
 * Security: the graph is untrusted document-derived text (labels, fragments,
 * summaries extracted from a client's BRD). It is embedded as escaped JSON
 * inside a non-executing <script type="application/json"> block, and every
 * value the client renders is set via textContent/DOM APIs — never innerHTML
 * concatenation — so no fragment content can execute as HTML/JS regardless
 * of what the source document contains.
 */

'use strict';

const { logoHtml, LOGO_CSS } = require('./brand');
const { cspMeta } = require('../../../orkest-core/scripts/viewer-safety');

/** Escape a string for safe placement inside a <script> block's text content. */
function escapeForScriptBlock(jsonString) {
  // The only way untrusted JSON content can break out of a <script> block is the
  // literal sequence "</script" (case-insensitive) — the HTML parser looks for
  // that regardless of the script's `type`. Escaping the "/" via the JSON "\/"
  // escape (valid per the JSON spec) neutralizes it without altering the parsed value.
  // Also neutralise "<!--" (script-data escape states), "&" and the JS line separators.
  return jsonString.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function renderRequirementsGraphHtml(graph, opts) {
  opts = opts || {};
  const slug = opts.slug || (graph.meta && graph.meta.slug) || 'requirements';
  const projectName = (graph.meta && graph.meta.projectName) || opts.projectName || slug;
  const title = `${projectName} — Requirements Graph`;
  const payload = escapeForScriptBlock(JSON.stringify(graph));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${cspMeta()}
<title>${escapeHtmlForTitleOnly(title)}</title>
<style>
${CSS}
</style>
</head>
<body>
  <header id="app-header">
    <h1></h1>
    <span class="badge" id="schema-badge"></span>
    ${logoHtml()}
  </header>

  <div id="layout">
    <aside id="sidebar">
      <section id="summary-panel">
        <h2>Summary</h2>
        <div id="summary-counts"></div>
      </section>

      <section id="filters-panel">
        <h2>Filters</h2>
        <div id="search-box">
          <input type="text" id="search-input" placeholder="Search labels, text, fragments...">
        </div>
        <div id="type-filters"></div>
        <div class="filter-row">
          <label for="confidence-range">Min confidence: <span id="confidence-value">0.0</span></label>
          <input type="range" id="confidence-range" min="0" max="1" step="0.05" value="0">
        </div>
        <div id="status-filters"></div>
        <button id="reset-filters">Reset filters</button>
      </section>

      <section id="legend-panel">
        <h2>Legend</h2>
        <div id="legend"></div>
      </section>
    </aside>

    <main id="canvas-wrap">
      <div id="toolbar">
        <button id="zoom-in" title="Zoom in">+</button>
        <button id="zoom-out" title="Zoom out">-</button>
        <button id="zoom-reset" class="wide" title="Fit graph">Fit graph</button>
        <span id="hint">Wheel/trackpad to zoom · drag anywhere to pan · click a node for details</span>
      </div>
      <svg id="graph-svg" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#94a3b8"></path>
          </marker>
        </defs>
        <g id="viewport">
          <g id="edges-layer"></g>
          <g id="nodes-layer"></g>
        </g>
      </svg>
    </main>

    <aside id="details-panel">
      <h2>Details</h2>
      <div id="details-empty">Click a node to see its evidence, provenance, and connections.</div>
      <div id="details-content" hidden></div>
    </aside>
  </div>

  <script type="application/json" id="graph-data">${payload}</script>
  <script>
${CLIENT_JS}
  </script>
</body>
</html>
`;
}

/** Title text is also safe via textContent at runtime; this only affects the
 * literal <title> tag text, which cannot contain markup, only needs '<' '&' escaped. */
function escapeHtmlForTitleOnly(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const CSS = `
  :root {
    --actor: #2563eb; --step: #16a34a; --decision: #7c3aed; --connector: #ea580c; --question: #6b7280;
    --blocking: #dc2626; --unverified: #ca8a04; --conflict: #f97316; --dmn-required: #7c3aed;
    --bg: #f4f5f7; --panel: #ffffff; --border: #d1d5db; --text: #1f2937;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; }
  #app-header { background: #1a2b5e; color: #fff; padding: 6px 18px; display: flex; align-items: center; gap: 10px; }
  #app-header h1 { font-size: 15px; font-weight: 600; margin: 0; }
  ${LOGO_CSS}
  .badge { font-size: 11px; background: rgba(255,255,255,.15); padding: 2px 8px; border-radius: 3px;
    text-transform: uppercase; letter-spacing: .05em; }
  #layout { display: grid; grid-template-columns: 280px minmax(0, 1fr) 340px; height: calc(100vh - 62px); }
  #sidebar, #details-panel { background: var(--panel); border-right: 1px solid var(--border); overflow-y: auto; padding: 12px; }
  #details-panel { border-right: none; border-left: 1px solid var(--border); }
  #sidebar h2, #details-panel h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .05em;
    color: #6b7280; margin: 14px 0 6px; }
  #sidebar section:first-child h2 { margin-top: 0; }
  #summary-counts .row, .legend-row { display: flex; justify-content: space-between; align-items: center;
    font-size: 12px; padding: 3px 0; }
  #search-input { width: 100%; padding: 6px 8px; font-size: 12px; border: 1px solid var(--border); border-radius: 4px; }
  .filter-row { margin: 8px 0; font-size: 12px; }
  .filter-row input[type="range"] { width: 100%; }
  #type-filters label, #status-filters label { display: flex; align-items: center; gap: 6px; font-size: 12px; padding: 2px 0; }
  #reset-filters { margin-top: 10px; width: 100%; padding: 6px; font-size: 12px; border: 1px solid var(--border);
    background: #fff; border-radius: 4px; cursor: pointer; }
  #reset-filters:hover { background: #f3f4f6; }
  .swatch { display: inline-block; width: 12px; height: 12px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
  #canvas-wrap { position: relative; overflow: hidden; background: #fff; overscroll-behavior: contain; }
  #toolbar { position: absolute; top: 8px; left: 8px; z-index: 5; display: flex; gap: 6px; align-items: center;
    background: rgba(255,255,255,.9); padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); }
  #toolbar button { font-size: 13px; width: 30px; height: 28px; border: 1px solid var(--border); background: #fff;
    border-radius: 4px; cursor: pointer; }
  #toolbar button.wide { width: auto; padding: 0 10px; }
  #toolbar button:hover { background: #f3f4f6; }
  #hint { font-size: 11px; color: #6b7280; margin-left: 6px; }
  #graph-svg { width: 100%; height: 100%; cursor: grab; touch-action: none; user-select: none; }
  #graph-svg.panning { cursor: grabbing; }
  .node-shape { stroke-width: 2; cursor: pointer; }
  .node-label { font-size: 10px; pointer-events: none; fill: #111827; }
  .node.dim { opacity: 0.15; }
  .node.match .node-shape { stroke: #f59e0b; stroke-width: 3; }
  .node.selected .node-shape { stroke: #111827; stroke-width: 3; }
  .badge-icon { font-size: 10px; font-weight: 700; pointer-events: none; }
  .edge-line { stroke: #94a3b8; stroke-width: 1.25; fill: none; marker-end: url(#arrow); opacity: .62; }
  .edge-line:hover { stroke: #475569; stroke-width: 2; opacity: 1; }
  .edge-line.dim { opacity: 0.1; }
  .edge-label, .edge-label-bg { display: none; }
  #details-content h3 { font-size: 13px; margin: 0 0 4px; }
  #details-content .field { margin: 8px 0; font-size: 12px; }
  #details-content .field-label { font-weight: 600; color: #4b5563; display: block; margin-bottom: 2px; }
  #details-content .source-entry, .connected-entry { border: 1px solid var(--border); border-radius: 4px;
    padding: 6px; margin: 6px 0; font-size: 11px; background: #f9fafb; }
  #details-empty { font-size: 12px; color: #6b7280; padding: 8px 0; }
  .tag { display: inline-block; font-size: 10px; padding: 1px 6px; border-radius: 10px; margin-right: 4px;
    background: #e5e7eb; color: #374151; }
  .tag.blocking { background: #fee2e2; color: #991b1b; }
  .tag.unverified { background: #fef3c7; color: #92400e; }
  .tag.conflict { background: #ffedd5; color: #9a3412; }
  .tag.dmn-required { background: #ede9fe; color: #5b21b6; }
`;

const CLIENT_JS = `
(function () {
  'use strict';
  var GRAPH = JSON.parse(document.getElementById('graph-data').textContent);
  var NODES = GRAPH.nodes || [];
  var EDGES = GRAPH.edges || [];
  var NODE_BY_ID = {};
  NODES.forEach(function (n) { NODE_BY_ID[n.id] = n; });

  var TYPE_ORDER = ['actor', 'step', 'decision', 'connector', 'open-question'];
  var TYPE_LABEL = { actor: 'Actor', step: 'Step', decision: 'Decision', connector: 'Connector', 'open-question': 'Open Question' };
  var TYPE_COLOR = { actor: '#2563eb', step: '#16a34a', decision: '#7c3aed', connector: '#ea580c', 'open-question': '#6b7280' };

  // ---------------------------------------------------------------- header / title (safe: textContent only)
  document.querySelector('#app-header h1').textContent = (GRAPH.meta && (GRAPH.meta.projectName || GRAPH.meta.slug) || 'Requirements') + ' — Requirements Graph';
  document.getElementById('schema-badge').textContent = 'schema v' + ((GRAPH.meta && GRAPH.meta.schemaVersion) || '?');

  // ---------------------------------------------------------------- node classification helpers
  function nodeText(n) {
    return [n.label, n.summary, n.text].filter(Boolean).join(' ') + ' ' + (n.sourceTerms || []).join(' ');
  }
  function nodeMaxConfidence(n) {
    var srcs = n.sources || [];
    if (!srcs.length) return 1;
    return srcs.reduce(function (m, s) { return Math.max(m, typeof s.confidence === 'number' ? s.confidence : 1); }, 0);
  }
  function isBlockingUnresolved(n) {
    return n.type === 'open-question' && n.severity === 'blocking' && n.resolutionStatus === 'unresolved';
  }
  function isConflicting(n) { return n.relationship === 'conflicting'; }
  function isUnverified(n) { return n.resolutionStatus === 'unverified'; }
  function isDmnRequired(n) { return n.type === 'decision' && n.classification === 'required'; }

  // ---------------------------------------------------------------- workflow-centred deterministic layout
  // Steps form the readable process spine. Supporting nodes are aligned near
  // the steps they connect to instead of being stacked independently into a
  // very tall five-column poster.
  var ROW_HEIGHT = 82, MARGIN_X = 110, MARGIN_Y = 80, NODE_W = 190, NODE_H = 50;
  var byType = {};
  TYPE_ORDER.forEach(function (t) { byType[t] = []; });
  NODES.forEach(function (n) { (byType[n.type] || (byType[n.type] = [])).push(n); });
  Object.keys(byType).forEach(function (t) {
    byType[t].sort(function (a, b) {
      if (t === 'step') return (a.seq || 0) - (b.seq || 0);
      return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
    });
  });
  var POS = {}, X_BY_TYPE = { actor: 150, step: 460, decision: 770, connector: 1060, 'open-question': 1350 };
  (byType.step || []).forEach(function (n, i) {
    POS[n.id] = { x: X_BY_TYPE.step, y: MARGIN_Y + i * ROW_HEIGHT };
  });
  function connectedStepY(id) {
    var ys = [];
    EDGES.forEach(function (e) {
      var other = e.from === id ? e.to : (e.to === id ? e.from : null);
      if (other && POS[other]) ys.push(POS[other].y);
    });
    if (!ys.length) return null;
    ys.sort(function (a, b) { return a - b; });
    return ys[Math.floor(ys.length / 2)];
  }
  ['actor', 'decision', 'connector', 'open-question'].forEach(function (t) {
    var nextY = MARGIN_Y;
    (byType[t] || []).forEach(function (n, i) {
      var preferred = connectedStepY(n.id);
      var y = preferred == null ? MARGIN_Y + i * ROW_HEIGHT : preferred;
      y = Math.max(y, nextY);
      POS[n.id] = { x: X_BY_TYPE[t], y: y };
      nextY = y + 64;
    });
  });
  var maxY = Object.keys(POS).reduce(function (m, id) { return Math.max(m, POS[id].y); }, MARGIN_Y);
  var svgWidth = 1510;
  var svgHeight = maxY + MARGIN_Y;

  // ---------------------------------------------------------------- SVG helpers (DOM only, no innerHTML of untrusted text)
  var SVG_NS = 'http://www.w3.org/2000/svg';
  function el(tag, attrs) {
    var e = document.createElementNS(SVG_NS, tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    return e;
  }
  function textEl(x, y, str, cls) {
    var t = el('text', { x: x, y: y, class: cls || 'node-label' });
    t.textContent = str == null ? '' : String(str);
    return t;
  }

  var svg = document.getElementById('graph-svg');
  var viewport = document.getElementById('viewport');
  var edgesLayer = document.getElementById('edges-layer');
  var nodesLayer = document.getElementById('nodes-layer');
  svg.setAttribute('viewBox', '0 0 ' + svgWidth + ' ' + svgHeight);

  // ---------------------------------------------------------------- shapes per node type
  function shapeFor(n, cx, cy) {
    var color = TYPE_COLOR[n.type] || '#6b7280';
    var fillOpacity = 0.15;
    var extraStroke = null;
    if (isBlockingUnresolved(n)) { color = '#dc2626'; fillOpacity = 0.25; }
    else if (isDmnRequired(n)) { color = '#7c3aed'; fillOpacity = 0.25; }
    if (isConflicting(n)) extraStroke = '#f97316';

    var group = el('g', { class: 'node-shape-group' });
    var w = NODE_W, h = NODE_H;
    var shape;
    if (n.type === 'actor') {
      shape = el('rect', { x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: h / 2, ry: h / 2 });
    } else if (n.type === 'step') {
      shape = el('rect', { x: cx - w / 2, y: cy - h / 2, width: w, height: h, rx: 6, ry: 6 });
    } else if (n.type === 'decision') {
      var hw = w / 2, hh = h / 2;
      shape = el('polygon', { points: [
        (cx) + ',' + (cy - hh), (cx + hw) + ',' + cy, (cx) + ',' + (cy + hh), (cx - hw) + ',' + cy
      ].join(' ') });
    } else if (n.type === 'connector') {
      var hx = w / 2, k = w * 0.18;
      shape = el('polygon', { points: [
        (cx - hx + k) + ',' + (cy - h / 2), (cx + hx - k) + ',' + (cy - h / 2), (cx + hx) + ',' + cy,
        (cx + hx - k) + ',' + (cy + h / 2), (cx - hx + k) + ',' + (cy + h / 2), (cx - hx) + ',' + cy
      ].join(' ') });
    } else {
      shape = el('circle', { cx: cx, cy: cy, r: Math.min(w, h) / 2 });
    }
    shape.setAttribute('class', 'node-shape');
    shape.setAttribute('fill', color);
    shape.setAttribute('fill-opacity', String(fillOpacity));
    shape.setAttribute('stroke', extraStroke || color);
    if (extraStroke) shape.setAttribute('stroke-dasharray', '5,3');
    group.appendChild(shape);
    return group;
  }

  function badgeIcon(n, cx, cy) {
    var icons = [];
    if (isBlockingUnresolved(n)) icons.push({ ch: '!', color: '#dc2626' });
    if (isUnverified(n)) icons.push({ ch: '?', color: '#ca8a04' });
    if (isConflicting(n)) icons.push({ ch: '×', color: '#f97316' });
    if (isDmnRequired(n)) icons.push({ ch: '★', color: '#7c3aed' });
    var g = el('g');
    icons.forEach(function (ic, i) {
      var bx = cx + NODE_W / 2 - 10 - i * 14, by = cy - NODE_H / 2 + 10;
      var c = el('circle', { cx: bx, cy: by, r: 7, fill: '#fff', stroke: ic.color, 'stroke-width': 1.4 });
      var t = el('text', { x: bx, y: by + 3, class: 'badge-icon', 'text-anchor': 'middle', fill: ic.color });
      t.textContent = ic.ch;
      g.appendChild(c); g.appendChild(t);
    });
    return g;
  }

  function labelFor(n) {
    if (n.type === 'actor') return n.label || n.id;
    if (n.type === 'step') return n.summary || n.id;
    if (n.type === 'decision') return n.label || n.id;
    if (n.type === 'connector') return (n.targetSystem || n.protocol || n.id);
    if (n.type === 'open-question') return n.text || n.id;
    return n.id;
  }
  function truncate(s, max) {
    s = String(s || '');
    return s.length > max ? s.slice(0, max - 1) + '\\u2026' : s;
  }

  // ---------------------------------------------------------------- render nodes
  var nodeGroups = {};
  NODES.forEach(function (n) {
    var pos = POS[n.id]; if (!pos) return;
    var g = el('g', { class: 'node', 'data-id': n.id, 'data-type': n.type, transform: 'translate(0,0)' });
    g.appendChild(shapeFor(n, pos.x, pos.y));
    var idLabel = textEl(pos.x, pos.y - NODE_H / 2 - 4, n.id + ' · ' + TYPE_LABEL[n.type]);
    idLabel.setAttribute('text-anchor', 'middle');
    idLabel.setAttribute('font-weight', '600');
    g.appendChild(idLabel);
    var main = textEl(pos.x, pos.y + 4, truncate(labelFor(n), 26));
    main.setAttribute('text-anchor', 'middle');
    g.appendChild(main);
    g.appendChild(badgeIcon(n, pos.x, pos.y));
    g.addEventListener('click', function (evt) { evt.stopPropagation(); selectNode(n.id); });
    nodesLayer.appendChild(g);
    nodeGroups[n.id] = g;
  });

  // ---------------------------------------------------------------- render edges
  var edgeGroups = [];
  EDGES.forEach(function (e) {
    var a = POS[e.from], b = POS[e.to];
    if (!a || !b) return;
    var bend = Math.max(55, Math.abs(b.x - a.x) * 0.42);
    var c1x = a.x + (b.x >= a.x ? bend : -bend);
    var c2x = b.x - (b.x >= a.x ? bend : -bend);
    var line = el('path', {
      class: 'edge-line',
      d: 'M ' + a.x + ' ' + a.y + ' C ' + c1x + ' ' + a.y + ', ' + c2x + ' ' + b.y + ', ' + b.x + ' ' + b.y,
      'data-from': e.from, 'data-to': e.to
    });
    edgesLayer.appendChild(line);
    var mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    var lbl = textEl(mx, my - 3, e.rel, 'edge-label');
    lbl.setAttribute('text-anchor', 'middle');
    var bg = el('rect', { class: 'edge-label-bg', x: mx - (String(e.rel).length * 3), y: my - 12, width: String(e.rel).length * 6, height: 12, fill: '#ffffff', opacity: 0.85 });
    edgesLayer.appendChild(bg);
    edgesLayer.appendChild(lbl);
    edgeGroups.push({ from: e.from, to: e.to, rel: e.rel, line: line });
  });

  // ---------------------------------------------------------------- pan & zoom
  var scale = 1, tx = 0, ty = 0, framePending = false;
  function applyTransform() {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(function () {
      viewport.setAttribute('transform', 'translate(' + tx + ',' + ty + ') scale(' + scale + ')');
      framePending = false;
    });
  }
  function fitToView() {
    var wrap = document.getElementById('canvas-wrap').getBoundingClientRect();
    // Guard against a zero-size container (e.g. hidden tab, not-yet-laid-out
    // iframe): a zero scale here would make the wheel-zoom handler below divide
    // by zero and produce Infinity/NaN transforms.
    var raw = Math.min((wrap.width || 0) / svgWidth, (wrap.height || 0) / svgHeight, 1) * 0.92;
    scale = raw > 0 ? raw : 1;
    tx = ((wrap.width || svgWidth) - svgWidth * scale) / 2;
    ty = ((wrap.height || svgHeight) - svgHeight * scale) / 2;
    applyTransform();
  }
  fitToView();
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer); resizeTimer = setTimeout(fitToView, 100);
  });

  function zoomAt(factor, x, y) {
    var before = scale;
    scale = Math.max(0.16, Math.min(before * factor, 4));
    var actual = scale / before;
    tx = x - actual * (x - tx); ty = y - actual * (y - ty);
    applyTransform();
  }
  document.getElementById('zoom-in').addEventListener('click', function () {
    var r = svg.getBoundingClientRect(); zoomAt(1.22, r.width / 2, r.height / 2);
  });
  document.getElementById('zoom-out').addEventListener('click', function () {
    var r = svg.getBoundingClientRect(); zoomAt(1 / 1.22, r.width / 2, r.height / 2);
  });
  document.getElementById('zoom-reset').addEventListener('click', fitToView);

  svg.addEventListener('wheel', function (evt) {
    evt.preventDefault();
    var rect = svg.getBoundingClientRect();
    var mx = evt.clientX - rect.left, my = evt.clientY - rect.top;
    var delta = Math.max(-120, Math.min(120, evt.deltaY));
    zoomAt(Math.exp(-delta * 0.0018), mx, my);
  }, { passive: false });

  var panning = false, panStart = null, moved = false;
  svg.addEventListener('pointerdown', function (evt) {
    if (evt.button !== 0) return;
    panning = true; moved = false;
    panStart = { x: evt.clientX - tx, y: evt.clientY - ty, sx: evt.clientX, sy: evt.clientY };
    svg.setPointerCapture(evt.pointerId);
    svg.classList.add('panning');
  });
  svg.addEventListener('pointermove', function (evt) {
    if (!panning) return;
    if (Math.abs(evt.clientX - panStart.sx) + Math.abs(evt.clientY - panStart.sy) > 3) moved = true;
    tx = evt.clientX - panStart.x; ty = evt.clientY - panStart.y;
    applyTransform();
  });
  function endPan(evt) {
    if (!panning) return;
    panning = false; svg.classList.remove('panning');
    if (evt && svg.hasPointerCapture(evt.pointerId)) svg.releasePointerCapture(evt.pointerId);
  }
  svg.addEventListener('pointerup', endPan);
  svg.addEventListener('pointercancel', endPan);
  svg.addEventListener('dblclick', fitToView);
  svg.addEventListener('click', function () { if (!moved) selectNode(null); });

  // ---------------------------------------------------------------- summary counts
  var summaryEl = document.getElementById('summary-counts');
  function addRow(container, labelText, value) {
    var row = document.createElement('div'); row.className = 'row';
    var l = document.createElement('span'); l.textContent = labelText;
    var v = document.createElement('span'); v.textContent = String(value);
    v.style.fontWeight = '600';
    row.appendChild(l); row.appendChild(v);
    container.appendChild(row);
  }
  TYPE_ORDER.forEach(function (t) { addRow(summaryEl, TYPE_LABEL[t] + 's', (byType[t] || []).length); });
  addRow(summaryEl, 'Edges', EDGES.length);
  addRow(summaryEl, 'Blocking (unresolved)', NODES.filter(isBlockingUnresolved).length);
  addRow(summaryEl, 'Conflicts', NODES.filter(isConflicting).length);
  addRow(summaryEl, 'Unverified', NODES.filter(isUnverified).length);
  addRow(summaryEl, 'DMN required', NODES.filter(isDmnRequired).length);

  // ---------------------------------------------------------------- legend
  var legendEl = document.getElementById('legend');
  function legendRow(color, label, shapeDesc) {
    var row = document.createElement('div'); row.className = 'legend-row';
    var left = document.createElement('span');
    var sw = document.createElement('span'); sw.className = 'swatch'; sw.style.background = color;
    left.appendChild(sw);
    var t = document.createElement('span'); t.textContent = label + (shapeDesc ? ' (' + shapeDesc + ')' : '');
    left.appendChild(t);
    row.appendChild(left);
    legendEl.appendChild(row);
  }
  legendRow(TYPE_COLOR.actor, 'Actor', 'pill');
  legendRow(TYPE_COLOR.step, 'Step', 'rounded rect');
  legendRow(TYPE_COLOR.decision, 'Decision', 'diamond');
  legendRow(TYPE_COLOR.connector, 'Connector', 'hexagon');
  legendRow(TYPE_COLOR['open-question'], 'Open question', 'circle');
  legendRow('#dc2626', 'Blocking (unresolved)', '! badge');
  legendRow('#ca8a04', 'Unverified', '? badge');
  legendRow('#f97316', 'Conflicting', '\\u00d7 badge, dashed border');
  legendRow('#7c3aed', 'DMN required', '\\u2605 badge');

  // ---------------------------------------------------------------- filters
  var activeTypes = {}; TYPE_ORDER.forEach(function (t) { activeTypes[t] = true; });
  var activeStatuses = {};
  var STATUS_OPTIONS = ['clean', 'unresolved', 'unverified', 'resolved'];
  STATUS_OPTIONS.forEach(function (s) { activeStatuses[s] = true; });
  var minConfidence = 0;
  var searchQuery = '';

  var typeFiltersEl = document.getElementById('type-filters');
  TYPE_ORDER.forEach(function (t) {
    var label = document.createElement('label');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
    cb.addEventListener('change', function () { activeTypes[t] = cb.checked; applyFilters(); });
    var sw = document.createElement('span'); sw.className = 'swatch'; sw.style.background = TYPE_COLOR[t];
    var txt = document.createElement('span'); txt.textContent = TYPE_LABEL[t] + 's (' + (byType[t] || []).length + ')';
    label.appendChild(cb); label.appendChild(sw); label.appendChild(txt);
    typeFiltersEl.appendChild(label);
  });

  var statusFiltersEl = document.getElementById('status-filters');
  var statusTitle = document.createElement('div'); statusTitle.className = 'field-label'; statusTitle.textContent = 'Resolution status';
  statusFiltersEl.appendChild(statusTitle);
  STATUS_OPTIONS.forEach(function (s) {
    var label = document.createElement('label');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
    cb.addEventListener('change', function () { activeStatuses[s] = cb.checked; applyFilters(); });
    var txt = document.createElement('span'); txt.textContent = s;
    label.appendChild(cb); label.appendChild(txt);
    statusFiltersEl.appendChild(label);
  });

  function statusBucket(n) {
    var rs = n.resolutionStatus || '';
    if (rs === 'clean') return 'clean';
    if (rs === 'unresolved') return 'unresolved';
    if (rs === 'unverified') return 'unverified';
    if (rs.indexOf('resolved-by:') === 0) return 'resolved';
    return 'clean';
  }

  document.getElementById('confidence-range').addEventListener('input', function (evt) {
    minConfidence = parseFloat(evt.target.value);
    document.getElementById('confidence-value').textContent = minConfidence.toFixed(2);
    applyFilters();
  });
  document.getElementById('search-input').addEventListener('input', function (evt) {
    searchQuery = evt.target.value.trim().toLowerCase();
    applyFilters();
  });
  document.getElementById('reset-filters').addEventListener('click', function () {
    TYPE_ORDER.forEach(function (t) { activeTypes[t] = true; });
    STATUS_OPTIONS.forEach(function (s) { activeStatuses[s] = true; });
    minConfidence = 0; searchQuery = '';
    document.getElementById('search-input').value = '';
    document.getElementById('confidence-range').value = 0;
    document.getElementById('confidence-value').textContent = '0.00';
    typeFiltersEl.querySelectorAll('input[type=checkbox]').forEach(function (cb) { cb.checked = true; });
    statusFiltersEl.querySelectorAll('input[type=checkbox]').forEach(function (cb) { cb.checked = true; });
    applyFilters();
  });

  function applyFilters() {
    var visible = {};
    NODES.forEach(function (n) {
      var ok = activeTypes[n.type] && activeStatuses[statusBucket(n)] && nodeMaxConfidence(n) >= minConfidence;
      visible[n.id] = ok;
      var g = nodeGroups[n.id]; if (!g) return;
      g.classList.toggle('dim', !ok);
      var isMatch = searchQuery && nodeText(n).toLowerCase().indexOf(searchQuery) !== -1;
      g.classList.toggle('match', !!isMatch && ok);
      if (searchQuery && ok && !isMatch) g.classList.add('dim');
    });
    edgeGroups.forEach(function (eg) {
      var ok = visible[eg.from] && visible[eg.to];
      eg.line.classList.toggle('dim', !ok);
    });
  }

  // ---------------------------------------------------------------- details panel
  var selectedId = null;
  function clearChildren(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function field(container, labelText, valueText) {
    var wrap = document.createElement('div'); wrap.className = 'field';
    var l = document.createElement('span'); l.className = 'field-label'; l.textContent = labelText;
    var v = document.createElement('div'); v.textContent = valueText == null || valueText === '' ? '\\u2014' : valueText;
    wrap.appendChild(l); wrap.appendChild(v);
    container.appendChild(wrap);
    return wrap;
  }
  function tag(container, text, cls) {
    var t = document.createElement('span'); t.className = 'tag' + (cls ? ' ' + cls : '');
    t.textContent = text;
    container.appendChild(t);
  }

  function selectNode(id) {
    if (selectedId && nodeGroups[selectedId]) nodeGroups[selectedId].classList.remove('selected');
    selectedId = id;
    var emptyEl = document.getElementById('details-empty');
    var contentEl = document.getElementById('details-content');
    if (!id) { emptyEl.hidden = false; contentEl.hidden = true; clearChildren(contentEl); return; }
    var n = NODE_BY_ID[id];
    if (!n) return;
    if (nodeGroups[id]) nodeGroups[id].classList.add('selected');
    emptyEl.hidden = true; contentEl.hidden = false;
    clearChildren(contentEl);

    var h3 = document.createElement('h3'); h3.textContent = n.id + ' \\u00b7 ' + TYPE_LABEL[n.type];
    contentEl.appendChild(h3);

    var tagsRow = document.createElement('div');
    if (isBlockingUnresolved(n)) tag(tagsRow, 'blocking', 'blocking');
    if (isUnverified(n)) tag(tagsRow, 'unverified', 'unverified');
    if (isConflicting(n)) tag(tagsRow, 'conflicting', 'conflict');
    if (isDmnRequired(n)) tag(tagsRow, 'DMN required', 'dmn-required');
    if (tagsRow.childNodes.length) contentEl.appendChild(tagsRow);

    field(contentEl, 'Label / text', labelFor(n));
    if (n.type === 'decision') field(contentEl, 'Classification', n.classification);
    if (n.type === 'connector') { field(contentEl, 'Protocol', n.protocol); field(contentEl, 'Path hint', n.pathHint); }
    if (n.type === 'open-question') field(contentEl, 'Severity', n.severity);
    field(contentEl, 'Relationship', n.relationship || '\\u2014');
    field(contentEl, 'Resolution status', n.resolutionStatus);

    if (n.sources && n.sources.length) {
      var srcLabel = document.createElement('div'); srcLabel.className = 'field-label'; srcLabel.textContent = 'Sources';
      contentEl.appendChild(srcLabel);
      n.sources.forEach(function (s) {
        var box = document.createElement('div'); box.className = 'source-entry';
        var l1 = document.createElement('div'); l1.textContent = 'File ref: ' + s.ref + (s.page != null ? ' \\u00b7 page ' + s.page : '') + (s.line != null ? ' \\u00b7 line ' + s.line : '');
        var l2 = document.createElement('div'); l2.textContent = 'Fragment: ' + (s.fragment || '');
        var l3 = document.createElement('div'); l3.textContent = 'Confidence: ' + s.confidence + '  \\u00b7  Model: ' + s.extractionModel + ' (' + s.extractionModelVersion + ')';
        box.appendChild(l1); box.appendChild(l2); box.appendChild(l3);
        contentEl.appendChild(box);
      });
    }

    var connected = EDGES.filter(function (e) { return e.from === id || e.to === id; });
    if (connected.length) {
      var cLabel = document.createElement('div'); cLabel.className = 'field-label'; cLabel.textContent = 'Connected nodes';
      contentEl.appendChild(cLabel);
      connected.forEach(function (e) {
        var otherId = e.from === id ? e.to : e.from;
        var other = NODE_BY_ID[otherId];
        var box = document.createElement('div'); box.className = 'connected-entry';
        box.textContent = (e.from === id ? '\\u2192 ' : '\\u2190 ') + e.rel + '  ' + otherId + (other ? ' (' + TYPE_LABEL[other.type] + ': ' + truncate(labelFor(other), 40) + ')' : '');
        box.style.cursor = 'pointer';
        box.addEventListener('click', function () { if (other) selectNode(otherId); });
        contentEl.appendChild(box);
      });
    }
  }

  applyFilters();
})();
`;

module.exports = { renderRequirementsGraphHtml: renderRequirementsGraphHtml };
