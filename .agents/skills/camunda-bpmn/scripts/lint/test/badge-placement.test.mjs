// Collision-aware badge placement (.claude/skills/view-process/scripts/viewer/implementation-badges.mjs) and compact label layout.
// Every diagram is generated in this file; no client data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVocabulary, diagramGeometry, implementationsOf, placeBadges } from '../../../../view-process/scripts/viewer/implementation-badges.mjs';
import { auditModel, expanded, intersects, loadConfig, parseDiagram, segmentHitsRect, segmentsOf } from '../../bpmn-layout-geometry.mjs';
import { relayoutXml } from '../bpmn-relayout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..', '..', '..');
const options = JSON.parse(fs.readFileSync(path.join(repo, 'configuration', 'connector-options.json'), 'utf8'));
const layout = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'skills', 'camunda-bpmn', 'scripts', 'layout-config.json'), 'utf8'));
const vocabulary = buildVocabulary(options, layout);
const placement = vocabulary.placement;
const TASK = layout.sizes.task;

const taskXml = (n) => `<bpmn:serviceTask id="${n.id}" name="${n.id}" camunda:delegateExpression="\${${n.id}Bean}"/>`;
const diagram = ({ tasks, edges = [], labels = [] }) => `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn"><bpmn:process id="p">${tasks.map(taskXml).join('')}</bpmn:process>
<bpmndi:BPMNDiagram id="d"><bpmndi:BPMNPlane id="pl" bpmnElement="p">
${tasks.map((t) => `<bpmndi:BPMNShape id="${t.id}_di" bpmnElement="${t.id}"><dc:Bounds x="${t.x}" y="${t.y}" width="${TASK.width}" height="${TASK.height}"/></bpmndi:BPMNShape>`).join('\n')}
${edges.map((e, i) => `<bpmndi:BPMNEdge id="e${i}_di" bpmnElement="e${i}">${e.map((p) => `<di:waypoint x="${p[0]}" y="${p[1]}"/>`).join('')}</bpmndi:BPMNEdge>`).join('\n')}
${labels.map((l, i) => `<bpmndi:BPMNEdge id="l${i}_di" bpmnElement="x${i}"><di:waypoint x="0" y="0"/><di:waypoint x="1" y="0"/><bpmndi:BPMNLabel><dc:Bounds x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}"/></bpmndi:BPMNLabel></bpmndi:BPMNEdge>`).join('\n')}
</bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>`;

/** No chosen slot touches a line, another shape, a label box or another badge (clearance included). */
function assertClear(xml) {
  const items = implementationsOf(xml, vocabulary);
  const placed = placeBadges(xml, items, placement);
  const geo = diagramGeometry(xml);
  const rects = [];
  for (const item of items) {
    const p = placed[item.id];
    assert.ok(p, `${item.id} has a slot`);
    assert.equal(p.conflicts, 0, `${item.id} slot ${p.slot}`);
    const zone = expanded(p.rect, placement.clearance - 1);
    for (const line of geo.edges) for (const s of segmentsOf(line)) assert.equal(segmentHitsRect(s.a, s.b, zone), false, `${item.id} badge touches a line`);
    for (const [id, s] of geo.shapes) if (id !== item.id) assert.equal(intersects(zone, s.rect), false, `${item.id} badge touches ${id}`);
    for (const l of geo.labels) assert.equal(intersects(zone, l), false, `${item.id} badge touches a label`);
    for (const r of rects) assert.equal(intersects(zone, r), false, `${item.id} badge touches another badge`);
    rects.push(p.rect);
  }
  return placed;
}

const midX = (x) => x + TASK.width / 2;

test('an arrow leaving the bottom of the task moves the badge off the line', () => {
  const placed = assertClear(diagram({ tasks: [{ id: 'A', x: 200, y: 100 }, { id: 'B', x: 200, y: 300 }], edges: [[[midX(200), 100 + TASK.height], [midX(200), 300]]] }));
  assert.ok(placed.A.slot.startsWith('above'), placed.A.slot);
});

test('an arrow entering the bottom of the task leaves the badge clear', () => {
  const bottom = 100 + TASK.height;
  const placed = assertClear(diagram({ tasks: [{ id: 'A', x: 200, y: 100 }], edges: [[[250, bottom + 120], [250, bottom]]] }));
  assert.notEqual(placed.A.slot, 'below-left');
});

test('arrows at both bottom corners push the badge above the task', () => {
  const bottom = 100 + TASK.height;
  const placed = assertClear(diagram({ tasks: [{ id: 'A', x: 200, y: 100 }], edges: [[[215, bottom + 100], [215, bottom]], [[285, bottom], [285, bottom + 100]], [[250, bottom + 100], [250, bottom]]] }));
  assert.ok(placed.A.slot.startsWith('above'), placed.A.slot);
});

test('two adjacent tasks never share a badge slot or touch each other', () => {
  const gap = 5;
  const placed = assertClear(diagram({ tasks: [{ id: 'A', x: 100, y: 100 }, { id: 'B', x: 100 + TASK.width + gap, y: 100 }], edges: [[[100 + TASK.width, 140], [100 + TASK.width + gap, 140]]] }));
  assert.ok(placed.A && placed.B);
});

test('a gateway with three labelled exits keeps every badge clear of lines and labels', () => {
  const gx = 100, tx = 300;
  const rows = [40, 200, 360];
  const edges = rows.map((y) => [[gx, 100], [gx, y + 40], [tx, y + 40]]);
  const labels = rows.map((y) => ({ x: 150, y: y + 20, width: 60, height: 18 }));
  assertClear(diagram({ tasks: rows.map((y, i) => ({ id: 'T' + i, x: tx, y })), edges, labels }));
});

test('with every slot blocked the least-overlapping slot is used and its conflicts are reported', () => {
  const task = { id: 'A', x: 200, y: 100 };
  const span = (y) => [[160, y], [340, y]];
  const { gap, height } = placement;
  const rows = [100 - gap - height / 2, 100 + TASK.height + gap + height / 2];
  const xml = diagram({ tasks: [task], edges: [...rows.map(span), [[170, 40], [170, 240]], [[330, 40], [330, 240]]] });
  const placed = placeBadges(xml, implementationsOf(xml, vocabulary), placement).A;
  assert.ok(placed.conflicts > 0 && placement.slots.includes(placed.slot));
});

test('a boundary-event-like shape under the task is an obstacle (shapes count)', () => {
  const xml = diagram({ tasks: [{ id: 'A', x: 200, y: 100 }, { id: 'B', x: 200, y: 100 + TASK.height + placement.gap }] });
  const placed = assertClear(xml);
  assert.ok(placed.A.slot.startsWith('above'));
});

test('crowded flow and gateway labels: zero label conflicts after the layout step, each close to its own line', async () => {
  const names = ['Details Mismatch', 'Invalid', 'Amount over the approval limit', 'Valid and complete request'];
  const flows = names.map((n, i) => `<bpmn:sequenceFlow id="f${i}" name="${n}" sourceRef="g" targetRef="t${i}"/>`).join('');
  const tasks = names.map((_, i) => `<bpmn:serviceTask id="t${i}" name="Step ${i}" camunda:delegateExpression="\${b${i}}"/>`).join('');
  const ends = names.map((_, i) => `<bpmn:endEvent id="e${i}" name="Done ${i}"/><bpmn:sequenceFlow id="o${i}" sourceRef="t${i}" targetRef="e${i}"/>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" id="defs"><bpmn:process id="p" isExecutable="true"><bpmn:startEvent id="s"/><bpmn:exclusiveGateway id="g" name="Request correct?"/><bpmn:sequenceFlow id="f" sourceRef="s" targetRef="g"/>${tasks}${flows}${ends}</bpmn:process></bpmn:definitions>`;
  const cfg = loadConfig();
  const after = await relayoutXml(xml);
  const model = parseDiagram(after);
  const conflicts = auditModel(model, cfg).filter((i) => /LABEL|OVERLAP|PARALLEL|EDGE_THROUGH/.test(i.code));
  assert.deepEqual(conflicts, []);
  const limit = cfg.label.sideGap + cfg.label.alongGap + cfg.label.maxWidth;
  for (const [id, edge] of model.planes[0].edges) {
    if (!edge.explicitLabel) continue;
    const r = edge.explicitLabel, cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const distance = Math.min(...segmentsOf(edge.points).map(({ a, b }) => Math.hypot(Math.max(Math.min(a.x, b.x) - cx, 0, cx - Math.max(a.x, b.x)), Math.max(Math.min(a.y, b.y) - cy, 0, cy - Math.max(a.y, b.y)))));
    assert.ok(distance <= limit, `${id} label is ${distance}px from its line`);
  }
});

test('every Camunda 7 option has a glyph in connector-options.json and the badge HTML carries it before the label', async () => {
  const { badgeInnerHtml } = await import('../../../../view-process/scripts/viewer/implementation-badges.mjs');
  for (const option of options.profiles.camunda7.options) {
    assert.match(option.icon || '', /^<svg[\s\S]*<\/svg>$/, `${option.id} has no icon`);
    const item = vocabulary.options.find((o) => o.id === option.id);
    assert.equal(item.icon, option.icon);
    const html = badgeInnerHtml(item);
    assert.ok(html.startsWith(option.icon) && html.endsWith(option.shortLabel), option.id);
  }
  assert.equal(new Set(options.profiles.camunda7.options.map((o) => o.icon)).size, options.profiles.camunda7.options.length, 'glyphs are distinct');
});

test('the glyph is counted in the estimated badge width', async () => {
  const { badgeWidth } = await import('../../../../view-process/scripts/viewer/implementation-badges.mjs');
  assert.equal(badgeWidth('Delegate', placement, '<svg/>') - badgeWidth('Delegate', placement), placement.iconWidth);
});

test('a task entered from above and left from below (centre line through every slot above and below) gets a side slot', () => {
  const top = 100, bottom = top + TASK.height, x = midX(200);
  const placed = assertClear(diagram({ tasks: [{ id: 'A', x: 200, y: top }], edges: [[[x, top - 80], [x, top]], [[x, bottom], [x, bottom + 80]]] }));
  assert.match(placed.A.slot, /^(right|left)-/);
});
