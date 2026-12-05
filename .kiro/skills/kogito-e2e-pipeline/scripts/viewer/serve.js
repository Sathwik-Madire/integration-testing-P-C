#!/usr/bin/env node
/**
 * Kogito viewer -- generates a self-contained requirements viewer for Kogito projects.
 *
 * Usage:
 *   node .claude/skills/kogito-e2e-pipeline/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json
 *   node .claude/skills/kogito-e2e-pipeline/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open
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
  // <slug>-req-graph.json -> <slug>-requirements-graph.html, the name kogito-artifacts.md fixes
  const outPath = absPath.replace(/-req-graph\.json$/i, '-requirements-graph.html').replace(/\.json$/i, '.html');
  if (path.resolve(outPath) === absPath || path.extname(outPath).toLowerCase() !== '.html') throw new Error('Refusing to write the viewer over the input file; the graph must be a .json file');
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`Successfully generated Kogito Requirements Viewer:\n  ${outPath}`);

  if (!noOpen) safety.openInBrowser(outPath);
} catch (e) {
  console.error('Error rendering viewer:', e.message);
  process.exit(1);
}
