#!/usr/bin/env node
/**
 * Camunda file viewer — serves BPMN, DMN, and Form files in a browser using
 * bpmn-js, dmn-js, or @bpmn-io/form-js loaded from CDN. Also generates a
 * standalone, self-contained requirements-graph HTML viewer for
 * `*-req-graph.json` files (schema v1.2) — no server or CDN needed to view it.
 *
 * Usage:
 *   node .claude/skills/view-process/scripts/viewer/serve.js <path-to-file.bpmn|.dmn|.form>
 *   node .claude/skills/view-process/scripts/viewer/serve.js projects/<project-slug>/resources/<process-id>.bpmn
 *
 *   node .claude/skills/view-process/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json
 *     Generates the HTML beside the graph and opens it in the browser.
 *   node .claude/skills/view-process/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --output <path.html> --no-open
 *     Overrides the output path and skips launching a browser (for automated/CI use).
 *
 *   A .bpmn, .dmn or .form viewer is a server. With --no-open (an automated run: nobody is there to close it) it
 *   stops by itself after AUTO_EXIT_SECONDS, so it can never keep an agent's run open. Pass --keep-alive to keep it.
 */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { renderRequirementsGraphHtml } = require('./req-graph-template');
const { logoHtml, LOGO_CSS } = require('./brand');
const safety = require('../../../orkest-core/scripts/viewer-safety');

const args = process.argv.slice(2);
const filePath = args.find(a => !a.startsWith('--'));
const noOpen = args.includes('--no-open') || args.includes('--generate-only');
const outputIdx = args.indexOf('--output');
const outputOverride = outputIdx !== -1 ? args[outputIdx + 1] : null;

if (!filePath) {
  console.error('Usage: node serve.js <file.bpmn|file.dmn|file.form|*-req-graph.json> [--output <path.html>] [--no-open]');
  process.exit(1);
}

const absPath = path.resolve(filePath);
if (!fs.existsSync(absPath)) {
  console.error('File not found:', absPath);
  process.exit(1);
}

const ext      = path.extname(absPath).toLowerCase();
const fileName = path.basename(absPath);

if (fileName.toLowerCase().endsWith('-req-graph.json')) {
  generateRequirementsGraphViewer(absPath, outputOverride, noOpen);
  return;
}

// Detect file type
const type = ext === '.bpmn' ? 'bpmn' : ext === '.dmn' ? 'dmn' : ext === '.form' ? 'form' : null;
if (!type) {
  console.error('Unsupported file type:', ext, '— expected .bpmn, .dmn, .form, or *-req-graph.json');
  process.exit(1);
}

const PORT = Number(process.env.VIEWER_PORT) || 9999;
const AUTO_EXIT_SECONDS = 60;

const server = http.createServer((req, res) => {
  // DNS-rebinding defence: only the loopback names with this server's own port are served.
  if (!safety.isAllowedHost(req.headers.host, PORT)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  if (req.url === '/file') {
    const content = fs.readFileSync(absPath, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    res.end(content);
    return;
  }

  if (req.url === '/implementation-badges.mjs') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'implementation-badges.mjs'), 'utf8'));
    return;
  }
  if (req.url === '/badge-vocabulary.json') {
    // The words come from configuration/connector-options.json, the placement from .claude/skills/camunda-bpmn/scripts/layout-config.json: one source each.
    import('./implementation-badges.mjs').then(({ buildVocabulary }) => {
      const repo = path.resolve(__dirname, '..', '..', '..', '..', '..');
      const options = JSON.parse(fs.readFileSync(path.join(repo, 'configuration', 'connector-options.json'), 'utf8'));
      const layout = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'skills', 'camunda-bpmn', 'scripts', 'layout-config.json'), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(buildVocabulary(options, layout, [...(options.badgeChoiceProfiles || []), ...Object.keys(options.badgeProfiles || {})])));
    }).catch(() => { res.writeHead(500); res.end('{}'); });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buildHtml(type, fileName));
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\nCamunda Viewer running at ${url}`);
  console.log(`File : ${absPath}`);
  console.log(`Type : ${type.toUpperCase()}`);
  if (!noOpen) console.log('\nOpening browser...\n');

  // Open browser (Windows / Mac / Linux)
  if (!noOpen) safety.openInBrowser(url);
  else if (!args.includes('--keep-alive')) {
    console.log(`No browser was opened; this viewer stops by itself in ${AUTO_EXIT_SECONDS} s (pass --keep-alive to keep it).`);
    setTimeout(() => server.close(() => process.exit(0)), AUTO_EXIT_SECONDS * 1000);
    setTimeout(() => process.exit(0), (AUTO_EXIT_SECONDS + 5) * 1000).unref();
  }
});

function buildHtml(type, fileName) {
  const loaderScript = {
    bpmn: `
      <link rel="stylesheet" href="https://unpkg.com/bpmn-js@17/dist/assets/bpmn-js.css">
      <link rel="stylesheet" href="https://unpkg.com/bpmn-js@17/dist/assets/diagram-js.css">
      <link rel="stylesheet" href="https://unpkg.com/bpmn-js@17/dist/assets/bpmn-font/css/bpmn.css">
      <script src="https://unpkg.com/bpmn-js@17/dist/bpmn-navigated-viewer.production.min.js"></script>
      <script>
        window.activeViewer = null;
        async function load() {
          const xml = await fetch('/file').then(r => r.text());
          const viewer = new BpmnJS({ container: '#canvas' });
          try {
            await viewer.importXML(xml);
            window.activeViewer = viewer;
            fitReadable();
            window.dispatchEvent(new CustomEvent('bpmn-ready', { detail: xml }));
          } catch(e) {
            document.getElementById('error').textContent = 'Parse error: ' + e.message;
          }
        }
        load();
      </script>
      <script type="module">
        // A small badge under each step that runs a connector, a delegate or an external task, and a legend of the kinds that occur.
        import { addBadges, badgeInnerHtml } from '/implementation-badges.mjs';
        window.addEventListener('bpmn-ready', async (event) => {
          try {
            const vocabulary = await fetch('/badge-vocabulary.json').then(r => r.json());
            const legend = addBadges(window.activeViewer, event.detail, vocabulary, (item) => {
              const badge = document.createElement('span');
              badge.className = 'impl-badge';
              badge.innerHTML = badgeInnerHtml(item);
              badge.title = item.name ? item.name + ': ' + item.label : item.label;
              return badge;
            });
            document.getElementById('legend').textContent = legend.length ? 'Badges under a step show how it runs: ' + legend.join(', ') + '.' : '';
          } catch (e) { /* the diagram stays readable without badges */ }
        });
      </script>`,

    dmn: `
      <link rel="stylesheet" href="https://unpkg.com/dmn-js@16/dist/assets/dmn-js-shared.css">
      <link rel="stylesheet" href="https://unpkg.com/dmn-js@16/dist/assets/dmn-js-decision-table.css">
      <link rel="stylesheet" href="https://unpkg.com/dmn-js@16/dist/assets/dmn-js-drd.css">
      <link rel="stylesheet" href="https://unpkg.com/dmn-js@16/dist/assets/dmn-font/css/dmn.css">
      <script src="https://unpkg.com/dmn-js@16/dist/dmn-viewer.development.js"></script>
      <script>
        async function load() {
          const xml = await fetch('/file').then(r => r.text());
          const viewer = new DmnJS({ container: '#canvas' });
          try {
            await viewer.importXML(xml);
            const views = viewer.getViews();
            if (views.length) viewer.open(views[0]);
          } catch(e) {
            document.getElementById('error').textContent = 'Parse error: ' + e.message;
          }
        }
        load();
      </script>`,

    form: `
      <link rel="stylesheet" href="https://unpkg.com/@bpmn-io/form-js@1/dist/assets/form-js.css">
      <script src="https://unpkg.com/@bpmn-io/form-js@1/dist/form-viewer.umd.js"></script>
      <script>
        async function load() {
          const schema = await fetch('/file').then(r => r.json());
          const viewer = new FormViewer({ container: document.getElementById('canvas') });
          try {
            await viewer.importSchema(schema);
          } catch(e) {
            document.getElementById('error').textContent = 'Parse error: ' + e.message;
          }
        }
        load();
      </script>`
  }[type];

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${safety.escapeHtml(fileName)} — Camunda Viewer</title>
  ${loaderScript}
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f5f7; }
    header {
      background: #1a2b5e; color: #fff; padding: 12px 20px;
      display: flex; align-items: center; gap: 12px;
    }
    header h1 { font-size: 15px; font-weight: 600; }
    ${LOGO_CSS}
    .brand-logo { margin-left: ${type === 'bpmn' ? '12px' : 'auto'}; }
    header span { font-size: 11px; background: rgba(255,255,255,.15);
      padding: 2px 8px; border-radius: 3px; text-transform: uppercase; letter-spacing: .05em; }
    .viewer-controls { margin-left: auto; display: ${type === 'bpmn' ? 'flex' : 'none'}; gap: 6px; }
    .viewer-controls button { border: 1px solid rgba(255,255,255,.35); background: rgba(255,255,255,.12);
      color: #fff; border-radius: 4px; min-width: 34px; height: 28px; cursor: pointer; }
    .viewer-controls button:hover { background: rgba(255,255,255,.22); }
    .impl-badge { display: inline-block; font: 600 10px/16px -apple-system, 'Segoe UI', sans-serif; padding: 0 6px; border: 1px solid #1a2b5e; border-radius: 8px; background: #eef1fa; color: #1a2b5e; white-space: nowrap; }
    #legend { font-size: 12px; color: #444; padding: 4px 20px; }
    #legend:empty { display: none; }
    #error { color: #c00; padding: 16px; font-size: 13px; }
    #canvas { width: 100%; height: calc(100vh - 92px); background: #fff; }
    .djs-container { height: 100%; }
  </style>
</head>
<body>
  <header>
    <h1>${safety.escapeHtml(fileName)}</h1>
    <span>${type}</span>
    <div class="viewer-controls">
      <button type="button" onclick="zoomBy(1.2)" aria-label="Zoom in">+</button>
      <button type="button" onclick="zoomBy(0.8)" aria-label="Zoom out">−</button>
      <button type="button" onclick="fitReadable()">Reset</button>
    </div>
    ${logoHtml()}
  </header>
  <div id="error"></div>
  <div id="legend"></div>
  <div id="canvas"></div>
  <script>
    function zoomBy(factor) {
      if (!window.activeViewer) return;
      const canvas = window.activeViewer.get('canvas');
      canvas.zoom(Math.max(0.2, Math.min(4, canvas.zoom() * factor)));
    }
    function fitReadable() {
      if (!window.activeViewer) return;
      const canvas = window.activeViewer.get('canvas');
      canvas.zoom('fit-viewport', 'auto');
      if (canvas.zoom() < 0.55) canvas.zoom(0.55);
    }
  </script>
</body>
</html>`;
}

function openInBrowser(targetPath) {
  safety.openInBrowser(targetPath);
}

function generateRequirementsGraphViewer(reqGraphPath, outputOverride, skipOpen) {
  let graph;
  try {
    graph = JSON.parse(fs.readFileSync(reqGraphPath, 'utf8'));
  } catch (e) {
    console.error('Cannot read/parse requirements graph:', reqGraphPath, '-', e.message);
    process.exit(1);
  }
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    console.error('Not a valid requirements graph (missing nodes[]/edges[]):', reqGraphPath);
    process.exit(1);
  }

  const slug = (graph.meta && graph.meta.slug) ||
    path.basename(reqGraphPath).replace(/-req-graph\.json$/i, '');
  if (!safety.isSafeSlug(slug)) {
    console.error('Unsafe project slug (expected lowercase kebab-case):', JSON.stringify(String(slug)));
    process.exit(1);
  }

  const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
  let outPath;
  try {
    if (outputOverride) {
      // An explicit output must stay inside the projects folder (symlinks and junctions resolved).
      if (path.extname(outputOverride).toLowerCase() !== '.html') throw new Error('Output must be an .html file');
      outPath = safety.resolveInside(safety.projectsDir(repoRoot), outputOverride);
    } else {
      const graphDir = path.dirname(reqGraphPath);
      outPath = safety.resolveInside(graphDir, path.join(graphDir, `${slug}-requirements-graph.html`));
    }
  } catch (e) {
    console.error('Refusing output path:', e.message);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  // The folder now exists: re-check against symlinks or junctions created inside it.
  if (!safety.isInside(outputOverride ? safety.projectsDir(repoRoot) : path.dirname(reqGraphPath), outPath)) {
    console.error('Refusing output path: resolves outside the allowed folder');
    process.exit(1);
  }

  const html = renderRequirementsGraphHtml(graph, { slug });
  fs.writeFileSync(outPath, html, 'utf8');

  console.log(`Requirements graph viewer written: ${outPath}`);
  console.log(`  Nodes: ${graph.nodes.length}  Edges: ${graph.edges.length}`);

  if (!skipOpen) {
    console.log('Opening in browser...');
    openInBrowser(outPath);
  }
}
