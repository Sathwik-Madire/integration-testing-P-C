#!/usr/bin/env node
/**
 * Layout audit for a BPMN file (Camunda 7 and Camunda 8): deterministic geometric checks; any namespace prefix.
 *   usage: node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file.bpmn>
 * ERRORS (rules and numbers: layout-config.json; the geometry is in bpmn-layout-geometry.mjs):
 *   diagram     one shape or edge per element, none for a missing element; sensible shape sizes; boundary events on their task;
 *               nodes inside their lane, pool or sub-process and on the right plane; no overlapping shapes or boxes
 *   labels      explicit bounds on every named flow, event and gateway; no label on a line, a shape or another label;
 *               a label sits beside its own line, never on it; the box is big enough for the text; it stays inside its container
 *   lines       orthogonal; start and end on the border of their shapes; never through a shape (their own ends included);
 *               two parallel lines neither overlap nor run closer than the minimum
 *   gateways    each outgoing flow leaves from its own exit
 * WARNING: lines that cross. Exit code 1 on any error (an unreadable file is one), 2 when the audit cannot run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { auditModel, loadConfig, parseDiagram, parserAvailable } from './bpmn-layout-geometry.mjs';

const file = process.argv[2];
if (!file) {
  console.error('Usage: bpmn-layout-audit.mjs <file.bpmn>');
  process.exit(2);
}

let xml;
try {
  xml = fs.readFileSync(file, 'utf8');
  if (!parserAvailable()) throw new Error('No XML parser: run `npm install` in .claude/skills/camunda-bpmn/scripts/lint.');
} catch (error) {
  console.error(`The layout audit could not run: ${error.message}`);
  process.exit(2);
}

console.log(`BPMN layout audit: ${path.basename(file)}`);
let issues;
try {
  const model = parseDiagram(xml);
  issues = auditModel(model, loadConfig());
  const shapeCount = model.planes.reduce((n, p) => n + p.shapes.size, 0);
  const edgeCount = model.planes.reduce((n, p) => n + p.edges.size, 0);
  console.log(`Nodes ${model.elements.size} | Flows ${model.flows.size} | Shapes ${shapeCount} | Edges ${edgeCount} | Diagrams ${model.planes.length}`);
} catch (error) {
  issues = [{ severity: 'ERROR', code: 'UNREADABLE', message: error.message }];
}
for (const item of issues) console.log(`${item.severity} ${item.code}: ${item.message}`);
const errors = issues.filter((i) => i.severity === 'ERROR').length;
console.log(`Result: ${errors} error(s), ${issues.length - errors} warning(s)`);
process.exit(errors > 0 ? 1 : 0);
