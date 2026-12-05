#!/usr/bin/env node
/**
 * Temporal viewer -- generates self-contained requirements and architecture viewers for Temporal projects.
 *
 * Usage:
 *   node .claude/skills/temporal-e2e-pipeline/scripts/req-graph-viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json
 *   node .claude/skills/temporal-e2e-pipeline/scripts/req-graph-viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open
 */

const fs = require('fs');
const path = require('path');
const safety = require('../../../orkest-core/scripts/viewer-safety');
const { renderRequirementsGraphHtml } = require('./req-graph-template');

const args = process.argv.slice(2);
const filePath = args.find(a => !a.startsWith('--'));
const noOpen = args.includes('--no-open') || args.includes('--generate-only');

if (!filePath) {
  console.error('Usage: node serve.js <path-to-req-graph.json> [--no-open]');
  process.exit(1);
}

const absPath = path.resolve(filePath);
if (!fs.existsSync(absPath)) {
  console.error('File not found:', absPath);
  process.exit(1);
}

try {
  const content = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  const html = renderRequirementsGraphHtml(content);
  const outPath = absPath.replace(/\.json$/i, '.html');
  if (path.resolve(outPath) === absPath || path.extname(outPath).toLowerCase() !== '.html') throw new Error('Refusing to write the viewer over the input file; the graph must be a .json file');
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`Successfully generated Temporal Architecture Viewer:\n  ${outPath}`);

  if (!noOpen) safety.openInBrowser(outPath);
} catch (e) {
  console.error('Error rendering viewer:', e.message);
  process.exit(1);
}
