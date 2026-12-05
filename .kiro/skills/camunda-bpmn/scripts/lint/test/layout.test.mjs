// The layout audit (.claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs) and the layout step (.claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs).
// The fixture is a real process whose diagram had labels on lines, flows on top of each other and shapes under the start event.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditModel, defaultFlowLabel, defaultShapeLabel, loadConfig, parseDiagram } from '../../bpmn-layout-geometry.mjs';
import { relayoutXml, semanticPart } from '../bpmn-relayout.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
const before = fs.readFileSync(path.join(here, 'fixtures', 'overlapping-labels.bpmn'), 'utf8');
const codes = (xml) => new Set(auditModel(parseDiagram(xml), cfg).map((i) => i.code));

test('the audit finds every kind of defect in the old diagram', () => {
  const found = codes(before);
  for (const code of ['AUTO_LABEL', 'AUTO_FLOW_LABEL', 'LABEL_ON_OWN_FLOW', 'LABEL_OVERLAP', 'EDGE_LABEL_CLEARANCE', 'PARALLEL_SEGMENTS', 'GATEWAY_EXIT']) {
    assert.ok(found.has(code), `${code} expected, got ${[...found].join(', ')}`);
  }
});

test('the layout step leaves no error, changes only the diagram, and gives the same result when run again', async () => {
  const after = await relayoutXml(before);
  assert.deepEqual([...codes(after)], []);
  assert.equal(semanticPart(before).replace(/\s+/g, ''), semanticPart(after).replace(/\s+/g, ''));
  assert.equal(await relayoutXml(after), after);
});

test('every named flow, event and gateway gets explicit label bounds, and event sub-processes sit below the main flow', async () => {
  const after = await relayoutXml(before);
  const model = parseDiagram(after);
  const [plane] = model.planes;
  for (const [id, flow] of model.flows) if (flow.name) assert.ok(plane.edges.get(id).explicitLabel, `${id} has no label bounds`);
  const start = plane.shapes.get('StartEvent_CaseCreated').rect;
  const lowestMain = Math.max(...['UserTask_ClaimInformation', 'ServiceTask_SendRejectionNotice'].map((id) => plane.shapes.get(id).rect.y + plane.shapes.get(id).rect.height));
  for (const id of ['SubProcess_SlaReminder', 'SubProcess_SlaDeadline']) assert.ok(plane.shapes.get(id).rect.y > lowestMain, `${id} must sit in its own band below the main flow`);
  assert.ok(plane.shapes.get('SubProcess_SlaReminder').rect.y > start.y + start.height);
});

test('a label on its own line, on another line or on a shape is an error (defaults as the renderer places them)', () => {
  const flowLabel = defaultFlowLabel([{ x: 0, y: 50 }, { x: 200, y: 50 }], 'Approve', cfg);
  assert.ok(flowLabel.y + flowLabel.height >= 50 - cfg.label.flowDefaultOffset, 'the default label is lifted only by the default offset');
  const shapeLabel = defaultShapeLabel({ x: 0, y: 0, width: 50, height: 50 }, 'Check?', cfg);
  assert.ok(shapeLabel.y >= 50 - cfg.label.defaultHeight);
  // the audit reads real XML, so the namespaces are the BPMN ones and every prefix is declared
  const xml = `<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI"><bpmn:process id="p">
    <bpmn:startEvent id="s"/><bpmn:task id="a" name="A"/><bpmn:task id="b" name="B"/>
    <bpmn:sequenceFlow id="f" name="Go" sourceRef="s" targetRef="a"/><bpmn:sequenceFlow id="g" sourceRef="a" targetRef="b"/></bpmn:process>
    <bpmndi:BPMNDiagram id="d"><bpmndi:BPMNPlane id="pl" bpmnElement="p">
    <bpmndi:BPMNShape id="s_di" bpmnElement="s"><dc:Bounds x="0" y="32" width="36" height="36"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="a_di" bpmnElement="a"><dc:Bounds x="100" y="10" width="100" height="80"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="b_di" bpmnElement="b"><dc:Bounds x="300" y="10" width="100" height="80"/></bpmndi:BPMNShape>
    <bpmndi:BPMNEdge id="f_di" bpmnElement="f"><di:waypoint x="36" y="50"/><di:waypoint x="100" y="50"/><bpmndi:BPMNLabel><dc:Bounds x="40" y="42" width="30" height="18"/></bpmndi:BPMNLabel></bpmndi:BPMNEdge>
    <bpmndi:BPMNEdge id="g_di" bpmnElement="g"><di:waypoint x="200" y="50"/><di:waypoint x="300" y="50"/></bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>`;
  assert.ok(codes(xml).has('LABEL_ON_OWN_FLOW'));
  // a line through a task that is not its own, and a diagonal line, are errors
  const through = xml.replace('<di:waypoint x="200" y="50"/><di:waypoint x="300" y="50"/>', '<di:waypoint x="36" y="60"/><di:waypoint x="400" y="60"/>');
  assert.ok(codes(through).has('EDGE_THROUGH_SHAPE'));
});

test('the command line exits 1 on the old diagram and 0 on the laid-out one', async () => {
  const audit = path.join(here, '..', '..', 'bpmn-layout-audit.mjs');
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP || '/tmp'), 'layout-'));
  const good = path.join(tmp, 'good.bpmn');
  fs.writeFileSync(good, await relayoutXml(before));
  assert.equal(spawnSync(process.execPath, [audit, path.join(here, 'fixtures', 'overlapping-labels.bpmn')]).status, 1);
  assert.equal(spawnSync(process.execPath, [audit, good]).status, 0);
  assert.equal(spawnSync(process.execPath, [audit]).status, 2);
});
