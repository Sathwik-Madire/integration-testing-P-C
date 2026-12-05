// The small "how it runs" badges under Camunda 7 steps (.claude/skills/view-process/scripts/viewer/implementation-badges.mjs): the words come from
// configuration/connector-options.json, the placement from layout-config.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { badgePosition, buildVocabulary, implementationsOf, legendOf } from '../../../../view-process/scripts/viewer/implementation-badges.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..', '..', '..');
const options = JSON.parse(fs.readFileSync(path.join(repo, 'configuration', 'connector-options.json'), 'utf8'));
const layout = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'skills', 'camunda-bpmn', 'scripts', 'layout-config.json'), 'utf8'));
const vocabulary = buildVocabulary(options, layout);
const xml = fs.readFileSync(path.join(here, 'fixtures', 'overlapping-labels.bpmn'), 'utf8');

test('every Camunda 7 option has a short label in the options file, and the vocabulary uses exactly those words', () => {
  for (const option of options.profiles.camunda7.options) assert.ok(option.shortLabel, `${option.id} has no shortLabel`);
  assert.deepEqual(vocabulary.options.map((o) => o.label), options.profiles.camunda7.options.map((o) => o.shortLabel));
});

test('the mail tasks are Mail connector, the other service tasks are Delegate', () => {
  const byId = new Map(implementationsOf(xml, vocabulary).map((i) => [i.id, i.label]));
  const mail = options.profiles.camunda7.options.find((o) => o.id === 'c7-mail').shortLabel;
  const delegate = options.profiles.camunda7.options.find((o) => o.id === 'delegate').shortLabel;
  assert.equal(byId.get('ServiceTask_SendApprovalNotice'), mail);
  assert.equal(byId.get('ServiceTask_SendRejectionNotice'), mail);
  for (const id of ['ServiceTask_AiPrefill', 'ServiceTask_LookupPayment', 'ServiceTask_SlaReminder', 'ServiceTask_SlaEscalate']) assert.equal(byId.get(id), delegate, id);
  assert.equal(byId.has('UserTask_MakerReview'), false);
});

test('connect, SOAP, external task and a plain expression', () => {
  const doc = (inner, attrs = '') => `<bpmn:serviceTask id="t" name="T" ${attrs}>${inner}</bpmn:serviceTask>`;
  const connector = (id) => doc(`<bpmn:extensionElements><camunda:connector><camunda:connectorId>${id}</camunda:connectorId></camunda:connector></bpmn:extensionElements>`);
  const label = (x) => implementationsOf(x, vocabulary)[0]?.label;
  const short = (id) => options.profiles.camunda7.options.find((o) => o.id === id).shortLabel;
  assert.equal(label(connector('http-connector')), short('c7-http-connect'));
  assert.equal(label(connector('soap-http-connector')), short('c7-soap-connect'));
  assert.equal(label(connector('acme-custom')), short('c7-custom-connect'));
  assert.equal(label(doc('', 'camunda:type="external" camunda:topic="x"')), short('external-task'));
  assert.equal(label(doc('', 'camunda:expression="${a.b()}"')), undefined);
});

test('a task with a boundary event gets its badge above, clear of the event flow; others under the task; the legend names each kind once', () => {
  const items = implementationsOf(xml, vocabulary);
  assert.equal(items.find((i) => i.id === 'ServiceTask_AiPrefill').hasBoundary, true);
  assert.deepEqual(badgePosition(true, vocabulary.placement), { top: -layout.badge.gapAboveWhenBoundaryEvent, left: 0 });
  assert.deepEqual(badgePosition(false, vocabulary.placement), { bottom: -layout.badge.gapBelow, left: 0 });
  assert.equal(legendOf(items, vocabulary).length, 2);
});

test('Camunda 8: an agent, a REST and an e-mail connector, a generic connector, a job worker; each with its glyph from the options file', () => {
  const v8 = buildVocabulary(options, layout, ['camunda7', 'camunda8']);
  const short = (id) => options.badgeProfiles.camunda8.options.find((o) => o.id === id).shortLabel;
  const step = (tag, attrs, type) => `<bpmn:${tag} id="t" name="T" ${attrs}><bpmn:extensionElements><zeebe:taskDefinition type="${type}"/></bpmn:extensionElements></bpmn:${tag}>`;
  const one = (x) => implementationsOf(x, v8)[0];
  assert.equal(one(step('serviceTask', 'zeebe:modelerTemplate="io.camunda.connectors.HttpJson.v2"', 'io.camunda:http-json:1')).label, short('c8-rest'));
  assert.equal(one(step('serviceTask', '', 'io.camunda:email:1')).label, short('c8-email'));
  assert.equal(one(step('serviceTask', '', 'io.camunda:slack:1')).label, short('c8-connector'));
  assert.equal(one(step('serviceTask', 'zeebe:modelerTemplate="acme.Custom.v1"', 'acme:custom:1')).label, short('c8-connector'));
  assert.equal(one(step('adHocSubProcess', 'zeebe:modelerTemplate="io.camunda.connectors.agenticai.aiagent.v1"', 'io.camunda.agenticai:aiagent:1')).label, short('c8-agent'));
  assert.equal(one(step('serviceTask', '', 'orders.reserve-stock')).label, short('c8-worker'));
  for (const item of ['c8-rest', 'c8-worker', 'c8-agent']) assert.match(v8.options.find((o) => o.id === item).icon, /^<svg/);
  // a child's job type is never the parent's
  assert.equal(implementationsOf('<bpmn:adHocSubProcess id="a"><bpmn:serviceTask id="c"><bpmn:extensionElements><zeebe:taskDefinition type="x.y"/></bpmn:extensionElements></bpmn:serviceTask></bpmn:adHocSubProcess>', v8).map((i) => i.id).join(), 'c');
});
