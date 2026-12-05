// The lint runner: the camunda-compat rules follow the project's recorded Camunda version, and no rule carries state from
// one file of a run into the next. Every project and model here is generated in a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..', '..', '..', '..');
const runner = path.join(here, '..', 'run-lint.mjs');
const table = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf8'));
const { stateDir } = JSON.parse(fs.readFileSync(path.join(repo, 'configuration', 'paths.json'), 'utf8'));
const ruleset = (id) => `plugin:camunda-compat/camunda-cloud-${id.replace('.', '-')}`;

const MODEL = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"';
const document = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions ${MODEL} id="D" targetNamespace="x"><bpmn:process id="p" isExecutable="true">${body}</bpmn:process></bpmn:definitions>`;
/** A user task with a task listener: Camunda 8.8 and later know it, 8.6 does not. */
const LISTENER = document(`<bpmn:startEvent id="S" /><bpmn:userTask id="T" name="Review"><bpmn:extensionElements><zeebe:userTask />
<zeebe:taskListeners><zeebe:taskListener eventType="completing" type="check" /></zeebe:taskListeners></bpmn:extensionElements></bpmn:userTask>
<bpmn:endEvent id="E" /><bpmn:sequenceFlow id="a" sourceRef="S" targetRef="T" /><bpmn:sequenceFlow id="b" sourceRef="T" targetRef="E" />`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runlint-'));
/** A project folder with the given generation state (none when undefined) holding one model; returns the model path. */
function project(name, state, xml = LISTENER) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  if (state !== undefined) {
    fs.mkdirSync(path.join(dir, stateDir), { recursive: true });
    fs.writeFileSync(path.join(dir, stateDir, 'generation-state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  }
  const file = path.join(dir, 'resources', 'p.bpmn');
  fs.writeFileSync(file, xml);
  return file;
}
const run = (...args) => spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8' });
const lint = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout).files; };
const compat = (entry) => entry.findings.filter((f) => f.rule.startsWith('camunda-compat/'));

test('each file is linted with the compatibility rules of its project\'s recorded version, in one run', () => {
  const [old, current] = lint(project('old', { engine: 'camunda', engineVersion: '8.6' }), project('new', { engine: 'camunda', engineVersion: '8.9' }));
  assert.equal(old.compat, ruleset('8.6'));
  assert.equal(current.compat, ruleset('8.9'));
  assert.ok(compat(old).some((f) => f.elementId === 'T'), 'Camunda 8.6 has no task listeners');
  assert.deepEqual(compat(current), []);
});

test('a saved version snapshot deeper in the project follows the same version', () => {
  const model = project('snap', { engineVersion: '8.7' });
  const copy = path.join(path.dirname(path.dirname(model)), 'versions', 'bpmn', 'v1', 'p.bpmn');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(model, copy);
  assert.equal(lint(copy)[0].compat, ruleset('8.7'));
});

test('without a project, a recorded version or a Camunda 8 row the default of camunda-versions.json applies', () => {
  const files = [project('none', undefined), project('blank', { engine: 'camunda' }), project('c7', { engine: 'camunda7', engineVersion: '7.24.0' })];
  for (const entry of lint(...files)) assert.equal(entry.compat, ruleset(table.default), entry.file);
});

test('every version of the table has a compatibility ruleset', () => {
  const files = table.versions.map((v) => project(`v${v.id}`, { engineVersion: v.id }));
  assert.deepEqual(lint(...files).map((e) => e.compat), table.versions.map((v) => ruleset(v.id)));
});

test('a rules file given with --config is used as it is', () => {
  const rc = path.join(root, 'rc.json');
  fs.writeFileSync(rc, JSON.stringify({ extends: [ruleset('8.9')], moddleExtensions: { zeebe: 'zeebe-bpmn-moddle/resources/zeebe.json' } }));
  const [entry] = lint('--config', rc, project('own', { engineVersion: '8.6' }));
  assert.equal(entry.compat, ruleset('8.9'));
  assert.deepEqual(compat(entry).filter((f) => f.rule !== 'camunda-compat/user-task-definition'), []);
});

test('a generation state that cannot be read stops the run: it is never linted with a guessed version', () => {
  const result = run(project('broken', '{ not json'));
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stderr, /generation-state\.json/);
});

test('the repo rc holds the default version, for tools that read it without a project', () => {
  for (const rc of [path.join(repo, '.bpmnlintrc'), path.join(here, '..', 'modeler-plugin', '.bpmnlintrc')]) {
    assert.ok(JSON.parse(fs.readFileSync(rc, 'utf8')).extends.includes(ruleset(table.default)), rc);
  }
});

const chain = (extra = '') => document(`<bpmn:startEvent id="S" /><bpmn:manualTask id="T" name="Work" /><bpmn:endEvent id="E" />
<bpmn:sequenceFlow id="a" sourceRef="S" targetRef="T" /><bpmn:sequenceFlow id="b" sourceRef="T" targetRef="E" />${extra}`);
const duplicates = (entry) => entry.findings.filter((f) => f.rule === 'no-duplicate-sequence-flows').map((f) => f.elementId).sort();

test('two files with the same ids are no duplicates of each other', () => {
  const files = [project('one', undefined, chain()), project('two', undefined, chain()), project('real', undefined, chain('<bpmn:sequenceFlow id="c" sourceRef="T" targetRef="E" />')), project('after', undefined, chain())];
  const [one, two, real, after] = lint(...files);
  for (const entry of [one, two, after]) assert.deepEqual(duplicates(entry), [], entry.file);
  assert.deepEqual(duplicates(real), ['E', 'T', 'c']);
});
