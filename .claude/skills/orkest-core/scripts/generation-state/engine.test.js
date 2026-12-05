const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// The engine goes into its strict, signed mode when a Studio signing key exists on the computer. These tests judge the unsigned rules, so they see an empty key folder (the signed tests set their own).
if (!process.env.ORKEST_STUDIO_HOME) process.env.ORKEST_STUDIO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-test-key-'));

const ENGINE = path.join(__dirname, 'engine.js');
const BPMN = '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="x"><bpmn:process id="p"/></bpmn:definitions>';
const { ENGINES, LEGACY_ENGINE, slugify, CURRENT_SCHEMA_VERSION } = require('./engine.js');

function sandbox(name = 'Order Fulfilment', engineFile = ENGINE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-state-'));
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const project = path.join(root, slug);
  fs.mkdirSync(project);
  const runStrict = (...args) => {
    const res = spawnSync(process.execPath, [engineFile, ...args, '--project', project], { encoding: 'utf-8' });
    return { code: res.status, out: res.stdout + res.stderr };
  };
  // A camunda init must name its version (the build never assumes one); tests that are not about the version pass a fixed one.
  const run = (...args) => {
    const bare = args[0] === 'init' && (args.includes('camunda') || args.includes('pega-camunda8')) && !args.includes('--engine-version');
    return runStrict(...(bare ? [...args, '--engine-version', '8.9'] : args));
  };
  const write = (file, text = '# doc\n') => {
    const p = path.join(root, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(project, '.agents', 'generation-state.json'), 'utf-8'));
  return { root, project, run, runStrict, write, state, name };
}

function init(sb, engine) {
  return sb.run('init', '--engine', engine, '--name', sb.name);
}

// What `migration_query.py stage-skills --receipt` records; a migration stage is not approved or completed without it.
function receipt(sb, stage) {
  const dir = path.join(sb.project, '.agents', 'skill-receipts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${stage}.json`), JSON.stringify({ stage, skills: [] }));
}

// What .claude/skills/orkest-core/scripts/plan_interview.py writes once every question was put to the person and answered.
function finishInterview(sb, stage, questions = [], extra = {}) {
  const dir = path.join(sb.project, '.agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `plan-interview-${stage}.json`), JSON.stringify({ schema: 1, stage, status: 'complete', completedAt: 'now', questions, ...extra }));
}

// The migration's first stage: the Camunda 7 inventory is the project's graph, and `graph` completes only when graph_gate.py passes on it.
function finishGraph(sb) {
  const slug = path.basename(sb.project);
  const dir = path.join(sb.project, 'migration');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}-c7-inventory.json`), JSON.stringify({ nodes: [{ id: 'proc:P', type: 'process', processId: 'P' }, { id: 'el:P/a', type: 'element', processId: 'P' }], edges: [{ from: 'proc:P', to: 'el:P/a', rel: 'contains' }] }));
  assert.equal(sb.run('start', '--stage', 'inventory-graph').code, 0);
  const done = sb.run('complete', '--stage', 'inventory-graph');
  assert.equal(done.code, 0, done.out);
}

function approveDoc(sb, stage) {
  if (sb.state().engine === 'migration' && !['complete', 'skipped'].includes(sb.state().stages['inventory-graph'].status)) finishGraph(sb);
  const rule = sb.state().planInterview;
  if (rule && (rule.stages || [rule.stage]).includes(stage)) finishInterview(sb, stage);
  if (sb.state().engine === 'migration') receipt(sb, stage);
  let file = sb.write(`${stage}.md`);
  if (stage === 'bpmn' && ['camunda', 'pega-camunda8'].includes(sb.state().engine)) {
    file = path.join(sb.project, 'resources', 'p.bpmn');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, BPMN);
  }
  assert.equal(sb.run('new-version', '--stage', stage, '--file', file).code, 0);
  assert.equal(sb.run('approve', '--stage', stage).code, 0);
}

test('init requires a known engine, a real title and a matching directory', () => {
  const sb = sandbox();
  assert.notEqual(sb.run('init', '--name', sb.name).code, 0);
  assert.notEqual(sb.run('init', '--engine', 'airflow', '--name', sb.name).code, 0);
  assert.match(sb.run('init', '--engine', 'camunda', '--name', 'workflow-1').out, /generic/);
  assert.match(sb.run('init', '--engine', 'camunda', '--name', 'Something Else').out, /does not match/);
  assert.equal(init(sb, 'camunda').code, 0);
  assert.match(init(sb, 'camunda').out, /already exists/);
});

test('each engine gets its own stage sequence', () => {
  const c = sandbox(); init(c, 'camunda');
  assert.deepEqual(Object.keys(c.state().stages), ['implementation-plan', 'bpmn', 'backend-plan', 'backend-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'security']);
  assert.equal(c.state().engine, 'camunda');
  assert.match(c.run('check-gate', '--stage', 'workflow-spec').out, /Unknown stage 'workflow-spec' for the camunda engine/);
});

test('a document gate stays closed until the upstream version is approved', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1);
  finishInterview(sb, 'implementation-plan');
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
  assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'pending approval is not approval');
  assert.equal(sb.run('approve', '--stage', 'implementation-plan').code, 0);
  assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
});

test('an earlier saved version can be approved and becomes the current one', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('v1.md'));
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('v2.md'));
  assert.match(sb.run('approve', '--stage', 'implementation-plan', '--version', '3').out, /not found/);
  assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--version', '1').code, 0);
  const st = sb.state().stages['implementation-plan'];
  assert.equal(st.currentVersion, 1);
  assert.deepEqual(st.versions.map((v) => v.status), ['approved', 'superseded']);
});

test('approving a different version of an approved stage marks the work built on it stale', () => {
  const sb = sandbox(); init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  approveDoc(sb, 'bpmn');
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan2.md'));
  assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--version', '2').code, 0);
  assert.equal(sb.state().stages['bpmn'].status, 'stale');
  assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--version', '1').code, 0);
  assert.equal(sb.state().stages['implementation-plan'].currentVersion, 1);
});

test('changing an approved upstream stage marks downstream work stale and blocks its approval', () => {
  const sb = sandbox(); init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  approveDoc(sb, 'bpmn');
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan2.md'));
  assert.equal(sb.state().stages['bpmn'].status, 'stale');
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 1);
});

test('code stages need start before complete, and revisions need a completed stage', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.equal(sb.run('start', '--stage', 'backend-implementation').code, 1, 'upstream not approved');
  approveDoc(sb, 'implementation-plan'); approveDoc(sb, 'bpmn'); approveDoc(sb, 'backend-plan');
  assert.match(sb.run('complete', '--stage', 'backend-implementation').out, /run 'start' first/);
  assert.match(sb.run('record-revision', '--stage', 'backend-implementation', '--summary', 'x').out, /not been completed/);
  assert.equal(sb.run('start', '--stage', 'backend-implementation').code, 0);
  assert.equal(sb.run('complete', '--stage', 'backend-implementation', '--summary', 'impl').code, 0);
  assert.equal(sb.run('record-revision', '--stage', 'backend-implementation', '--summary', 'fix').code, 0);
  assert.equal(sb.state().stages['backend-implementation'].revisions.length, 2);
});

test('only the database stages can be skipped, and skipping design skips implementation', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.match(sb.run('skip', '--stage', 'bpmn').out, /cannot be skipped/);
  approveDoc(sb, 'implementation-plan'); approveDoc(sb, 'bpmn'); approveDoc(sb, 'backend-plan');
  sb.run('start', '--stage', 'backend-implementation'); sb.run('complete', '--stage', 'backend-implementation');
  assert.equal(sb.run('skip', '--stage', 'db-design', '--reason', 'no-persistence').code, 0);
  assert.equal(sb.state().stages['db-implementation'].status, 'skipped');
  assert.equal(sb.run('check-gate', '--stage', 'frontend-ui').code, 0);
});

test('camunda bpmn stage accepts only raw BPMN XML stored under resources/', () => {
  const sb = sandbox(); init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', sb.write('notes.md')).out, /accepts only a deployable \.bpmn/);
  const outside = sb.write('outside/p.bpmn', BPMN);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', outside).out, /must be stored under/);
  const fenced = path.join(sb.project, 'resources', 'bad.bpmn');
  fs.mkdirSync(path.dirname(fenced), { recursive: true });
  fs.writeFileSync(fenced, '```xml\n' + BPMN + '\n```');
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', fenced).out, /Markdown\/fenced/);
  const good = path.join(sb.project, 'resources', 'p.bpmn');
  fs.writeFileSync(good, BPMN);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', good).code, 0);
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
});

test('rollback re-registers an earlier document version as a new pending version', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('a.md', 'one'));
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('b.md', 'two'));
  assert.equal(sb.run('rollback', '--stage', 'implementation-plan', '--version', '1').code, 0);
  const st = sb.state().stages['implementation-plan'];
  assert.equal(st.currentVersion, 3);
  assert.equal(fs.readFileSync(path.join(sb.project, st.versions[2].path), 'utf-8'), 'one');
});

test('status --json exposes the engine', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.equal(JSON.parse(sb.run('status', '--json').out).engine, 'camunda');
});

test('the module exports its registry for other tools', () => {
  // Camunda stays first: Studio treats the first build engine as the default one.
  assert.deepEqual(Object.keys(ENGINES), ['camunda', 'migration', 'temporal', 'kogito', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
  assert.equal(LEGACY_ENGINE, 'camunda');
  assert.equal(typeof slugify, 'function');
});

test('temporal initialises with its own stage ids and takes no Camunda version', () => {
  const sb = sandbox(); assert.equal(init(sb, 'temporal').code, 0);
  assert.deepEqual(Object.keys(sb.state().stages), ['implementation-plan', 'workflow-spec', 'worker-plan', 'worker-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'security']);
  const other = sandbox();
  const bad = other.run('init', '--engine', 'temporal', '--name', other.name, '--engine-version', '8.9');
  assert.notEqual(bad.code, 0);
  assert.match(bad.out, /--engine-version applies only to/);
});

test('kogito records its runtime and refuses an unknown one', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'kogito', '--name', sb.name, '--runtime', 'spring-boot', '--runtime-reason', 'rule 2: requirements name Spring').code, 0);
  assert.equal(sb.state().runtime, 'spring-boot');
  assert.match(sb.state().runtimeReason, /rule 2/);
  const other = sandbox();
  assert.match(other.run('init', '--engine', 'kogito', '--name', other.name, '--runtime', 'node').out, /--runtime <quarkus\|spring-boot>/);
  const camunda = sandbox();
  assert.match(camunda.run('init', '--engine', 'camunda', '--name', camunda.name, '--runtime', 'quarkus').out, /--runtime applies only to/);
});

test('every engine names its connector profile, and no Camunda 7 engine takes the Camunda 8 one', () => {
  const expected = { camunda: 'camunda8', 'pega-camunda8': 'camunda8', migration: 'camunda8', camunda7: 'camunda7', 'pega-camunda7': 'camunda7', kogito: 'kogito', temporal: 'temporal' };
  assert.deepEqual(Object.fromEntries(Object.entries(ENGINES).map(([id, e]) => [id, e.connectorProfile])), expected);
});

test('only camunda lists the Camunda-only Studio capabilities, and the migration needs camunda', () => {
  assert.deepEqual(ENGINES.camunda.capabilities, ['hub', 'connectors', 'c8run', 'versions']);
  assert.deepEqual(ENGINES.temporal.capabilities, []);
  assert.deepEqual(ENGINES.kogito.capabilities, []);
  // Camunda 7 has its own read-only capability: 'connectors' would also switch on the Camunda 8 Hub and catalog screens.
  assert.deepEqual(ENGINES.camunda7.capabilities, ['c7-connectors']);
  assert.deepEqual(ENGINES['pega-camunda7'].capabilities, ['c7-connectors']);
  assert.equal(ENGINES.migration.requiresEngine, 'camunda');
});

test('camunda records its version from the table', () => {
  const versions = ENGINES.camunda.versions;
  assert.deepEqual(versions, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8')).versions.map((v) => v.id));
  for (const version of versions) {
    const sb = sandbox();
    assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', version).code, 0);
    assert.equal(sb.state().engineVersion, version);
    assert.equal(JSON.parse(sb.run('status', '--json').out).engineVersion, version);
    assert.match(sb.run('status').out, new RegExp(`engine version: ${version.replace('.', '\.')}`));
  }
  for (const bad of ['8.5', '9.0', 'latest']) {
    const sb = sandbox();
    assert.match(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', bad).out, /--engine-version <.*> expected/);
  }
  const bare = sandbox();
  assert.match(bare.run('init', '--engine', 'camunda', '--name', bare.name, '--engine-version').out, /expected/);
});

test('camunda init REQUIRES --engine-version: no silent fallback to the table default, nothing is written', () => {
  const sb = sandbox();
  const res = sb.runStrict('init', '--engine', 'camunda', '--name', sb.name);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /--engine-version <8\.6\|8\.7\|8\.8\|8\.9\|8\.10> is required/);
  assert.equal(fs.existsSync(path.join(sb.project, '.agents')), false);
});

test('8.9 and 8.10 are kept exactly as chosen, whatever the table default is', () => {
  for (const version of ['8.9', '8.10']) {
    const sb = sandbox();
    assert.equal(sb.runStrict('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', version).code, 0);
    assert.equal(sb.state().engineVersion, version);
  }
});

test('an old camunda state file without a version still reads as the default (status only, visible in the output)', () => {
  const sb = sandbox();
  assert.equal(init(sb, 'camunda').code, 0);
  const file = path.join(sb.project, '.agents', 'generation-state.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf-8'));
  delete old.engineVersion;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(JSON.parse(sb.run('status', '--json').out).engineVersion, ENGINES.camunda.defaultVersion);
});

const MIGRATION_STAGES = ['inventory-graph', 'assessment', 'models', 'forms', 'code-plan', 'code-migration', 'test-migration', 'readiness'];

test('migration has the Camunda 7 to 8 stage sequence, and a target version from the table', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'migration', '--name', sb.name, '--engine-version', '8.10').code, 0);
  assert.deepEqual(Object.keys(sb.state().stages), MIGRATION_STAGES);
  assert.deepEqual(ENGINES.migration.stages.map((s) => s.kind), ['code', 'document', 'document', 'document', 'document', 'code', 'code', 'code']);
  assert.equal(sb.state().engine, 'migration');
  assert.equal(sb.state().engineVersion, '8.10');
  assert.deepEqual(ENGINES.migration.versions, ['8.8', '8.9', '8.10']);
  const plain = sandbox();
  assert.equal(init(plain, 'migration').code, 0);
  assert.equal(plain.state().engineVersion, ENGINES.migration.defaultVersion);
  for (const bad of ['8.7', '8.6', 'latest']) {
    const other = sandbox();
    assert.match(other.run('init', '--engine', 'migration', '--name', other.name, '--engine-version', bad).out, /--engine-version <8\.8\|8\.9\|8\.10> expected/);
  }
  assert.match(plain.run('check-gate', '--stage', 'bpmn').out, /Unknown stage 'bpmn' for the migration engine/);
});

test('migration allows skipping forms and the test migration, and nothing else', () => {
  const sb = sandbox(); init(sb, 'migration');
  assert.match(sb.run('skip', '--stage', 'assessment').out, /Skippable stages: forms, test-migration/);
  assert.match(sb.run('skip', '--stage', 'forms').out, /cannot be skipped yet/, 'upstream is not approved');
  approveDoc(sb, 'assessment'); approveDoc(sb, 'models');
  assert.equal(sb.run('skip', '--stage', 'forms', '--reason', 'no-forms').code, 0);
  assert.equal(sb.state().stages.forms.status, 'skipped');
  assert.equal(sb.run('check-gate', '--stage', 'code-plan').code, 0);
  const db = sandbox(); init(db, 'camunda');
  assert.match(db.run('skip', '--stage', 'bpmn').out, /Skippable stages: db-design, db-implementation/);
});

test('a document version may be several files or a whole folder, stored with a hash manifest', () => {
  const sb = sandbox(); init(sb, 'migration');
  approveDoc(sb, 'assessment');
  const folder = path.join(sb.root, 'resources');
  fs.mkdirSync(path.join(folder, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'a.bpmn'), '<a/>');
  fs.writeFileSync(path.join(folder, 'nested', 'b.dmn'), '<b/>');
  assert.equal(sb.run('new-version', '--stage', 'models', '--bundle', folder).code, 0);
  let v = sb.state().stages.models.versions[0];
  assert.equal(v.kind, 'bundle');
  assert.deepEqual(v.files.map((f) => f.file), ['a.bpmn', 'nested/b.dmn']);
  assert.match(v.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(path.join(sb.project, v.path, 'MANIFEST.json')), true);
  assert.equal(sb.run('new-version', '--stage', 'models', '--file', path.join(folder, 'a.bpmn'), '--file', path.join(folder, 'nested', 'b.dmn')).code, 0);
  assert.equal(sb.state().stages.models.versions[1].files.length, 2);
  assert.equal(sb.state().stages.models.versions[0].status, 'superseded');
  assert.match(sb.run('new-version', '--stage', 'models', '--bundle', path.join(sb.root, 'nowhere')).out, /existing directory/);
  assert.equal(sb.run('rollback', '--stage', 'models', '--version', '1').code, 0);
  v = sb.state().stages.models.versions[2];
  assert.equal(v.kind, 'bundle');
  assert.equal(fs.readFileSync(path.join(sb.project, v.path, 'nested', 'b.dmn'), 'utf-8'), '<b/>');
  receipt(sb, 'models');
  assert.equal(sb.run('approve', '--stage', 'models').code, 0);
});

test('a single --file still stores one file; the camunda bpmn stage still takes exactly one', () => {
  const sb = sandbox(); init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  const a = path.join(sb.project, 'resources', 'a.bpmn');
  fs.mkdirSync(path.dirname(a), { recursive: true });
  fs.writeFileSync(a, BPMN);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', a, '--file', a).out, /takes exactly one --file/);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', a).code, 0);
  // The version is a folder of every model file (here one), not the single file.
  assert.equal(sb.state().stages.bpmn.versions[0].kind, 'models');
  assert.equal(sb.state().stages.bpmn.versions[0].path, 'versions/bpmn/v1');
});

test('a migration stage is refused without its skill receipt, and says which command writes it', () => {
  const sb = sandbox(); init(sb, 'migration');
  finishGraph(sb);
  finishInterview(sb, 'assessment');
  assert.equal(sb.run('new-version', '--stage', 'assessment', '--file', sb.write('assessment.md')).code, 0);
  const refused = sb.run('approve', '--stage', 'assessment');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /no skill receipt[\s\S]*stage-skills --stage assessment --receipt/);
  assert.equal(sb.state().stages.assessment.status, 'pending_approval');
  receipt(sb, 'assessment');
  assert.equal(sb.run('approve', '--stage', 'assessment').code, 0);
  const other = sandbox(); init(other, 'camunda');
  finishInterview(other, 'implementation-plan');
  assert.equal(other.run('new-version', '--stage', 'implementation-plan', '--file', other.write('plan.md')).code, 0);
  assert.equal(other.run('approve', '--stage', 'implementation-plan').code, 0, 'the other engines have no receipt');
});

test('migration readiness cannot complete while its evidence gate is not READY', () => {
  const sb = sandbox(); init(sb, 'migration');
  for (const stage of ['assessment', 'models']) approveDoc(sb, stage);
  assert.equal(sb.run('skip', '--stage', 'forms').code, 0);
  approveDoc(sb, 'code-plan');
  for (const stage of ['code-migration', 'test-migration', 'readiness']) {
    assert.equal(sb.run('start', '--stage', stage).code, 0);
    if (stage !== 'readiness') receipt(sb, stage);
    if (stage !== 'readiness') assert.equal(sb.run('complete', '--stage', stage).code, 0);
  }
  const done = sb.run('complete', '--stage', 'readiness');
  assert.equal(done.code, 1);
  assert.match(done.out, /evidence gate \(\.claude\/skills\/migrate-pipeline\/scripts\/readiness\.py\) did not pass/);
  assert.equal(sb.state().stages.readiness.status, 'in_progress');
  assert.equal(ENGINES.migration.completionGates.security, undefined);
});

// ---- Stage 7b: the security review, of the build engine ----

test('the build engine ends with a security code stage after the screens; the migration has none', () => {
  for (const id of ['camunda']) {
    const ids = ENGINES[id].stages.map((s) => s.id);
    assert.deepEqual(ids.slice(-2), ['frontend-ui', 'security'], id);
    assert.equal(ENGINES[id].stages.at(-1).kind, 'code');
    assert.deepEqual(ENGINES[id].completionGates.security.script, ['.claude', 'skills', 'camunda-security-review', 'scripts', 'security_gate.py']);
    assert.equal((ENGINES[id].skippable || ['db-design', 'db-implementation']).includes('security'), false, 'a security review cannot be skipped');
  }
  assert.equal(ENGINES.migration.stages.some((s) => s.id === 'security'), false);
});

// The security gate no longer trusts the code phase report: it runs `graph_check.py --phase code` itself on the requirements graph and the
// design bindings of the project. So these tests run the REAL engine and the REAL gate from a throw-away COPY of the tool tree (.claude/skills/orkest-core/scripts,
// configuration, the security skill) in which ONLY .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py is a stand-in that exits with the number found in
// <project>/.graph-check-exit. Nothing in production code is changed or switched for tests; the repository itself is never touched.
let gateTree = null;
function copiedGateTree() {
  if (gateTree) return gateTree;
  const repo = path.resolve(__dirname, '..', '..', '..', '..', '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-tree-'));
  const skip = (src) => !/(__pycache__|node_modules|[\\/]tests?$|\.venv)/.test(src);
  for (const rel of [['.claude', 'skills', 'orkest-core', 'scripts'], ['configuration'], ['.claude', 'skills', 'camunda-security-review']]) {
    fs.cpSync(path.join(repo, ...rel), path.join(root, ...rel), { recursive: true, filter: skip });
  }
  fs.copyFileSync(path.join(repo, '.claude', 'skill-manifest.json'), path.join(root, '.claude', 'skill-manifest.json'));
  fs.mkdirSync(path.join(root, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(repo, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), path.join(root, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'));
  fs.writeFileSync(path.join(root, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'graph_check.py'), [
    'import sys',
    'from pathlib import Path',
    'args = sys.argv[1:]',
    'project = Path(args[args.index("--project") + 1])',
    'assert "--phase" in args and args[args.index("--phase") + 1] == "code"',
    'assert Path(args[args.index("--req-graph") + 1]).is_file() and Path(args[args.index("--bindings") + 1]).is_file()',
    'try:',
    '    code = int((project / ".graph-check-exit").read_text().strip())',
    'except (OSError, ValueError):',
    '    code = 1',
    'print("stand-in graph_check: code phase exits", code)',
    'sys.exit(code)',
    '',
  ].join('\n'));
  gateTree = { root, engine: path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js') };
  process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
  return gateTree;
}
const gateSandbox = () => sandbox('Order Fulfilment', copiedGateTree().engine);

// What the gate needs to run the code phase: the graph and the bindings of the project, and what the code phase answers (0 = green).
function codePhaseInputs(sb, exitCode = 0, withInputs = true) {
  const slug = path.basename(sb.project);
  const req = path.join(sb.project, 'requirements');
  if (withInputs) {
    fs.mkdirSync(req, { recursive: true });
    fs.writeFileSync(path.join(req, `${slug}-req-graph.json`), '{}');
    fs.writeFileSync(path.join(req, `${slug}-design-bindings.json`), '{}');
  }
  fs.writeFileSync(path.join(sb.project, '.graph-check-exit'), String(exitCode));
}
function writeTriage(sb) {
  fs.mkdirSync(path.join(sb.project, 'security'), { recursive: true });
  fs.writeFileSync(path.join(sb.project, 'security', 'triage.json'), JSON.stringify({ summary: 'Nothing to report.' }));
}

// What Stage 8's code phase (graph_check.py --phase code) leaves behind; the security review starts from a green one.
function writeCodeReport(sb, rows = [{ check: 1, name: 'STALENESS', status: 'PASS', detail: 'fresh' }]) {
  fs.writeFileSync(path.join(sb.project, `${path.basename(sb.project)}-graph-check-report.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('the build engine declares that Security is shown after the derived Code row; the migration declares nothing', () => {
  for (const id of ['camunda']) {
    assert.deepEqual(ENGINES[id].afterDerived, { security: 'validation' }, id);
    assert.equal(ENGINES[id].stages.at(-1).id, 'security', 'the engine keeps its own stage order');
  }
  assert.equal(ENGINES.migration.afterDerived, undefined);
});

function reachSecurity(sb) {
  init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan'); approveDoc(sb, 'bpmn'); approveDoc(sb, 'backend-plan');
  for (const stage of ['backend-implementation']) { sb.run('start', '--stage', stage); sb.run('complete', '--stage', stage); }
  assert.equal(sb.run('skip', '--stage', 'db-design', '--reason', 'no-persistence').code, 0);
  sb.run('start', '--stage', 'frontend-ui'); sb.run('complete', '--stage', 'frontend-ui');
}

test('security cannot start before the screens are complete and cannot be skipped', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.equal(sb.run('start', '--stage', 'security').code, 1);
  assert.match(sb.run('skip', '--stage', 'security').out, /cannot be skipped/);
});

test('security is refused until the code phase passes: no graph or bindings, then a failing phase, then a green one', () => {
  const sb = gateSandbox(); reachSecurity(sb); writeTriage(sb);
  assert.equal(sb.run('start', '--stage', 'security').code, 0);
  const missing = sb.run('complete', '--stage', 'security');
  assert.equal(missing.code, 1);
  assert.match(missing.out, /code phase of Stage 8 cannot be run for this project/);
  codePhaseInputs(sb, 1);
  const failing = sb.run('complete', '--stage', 'security');
  assert.equal(failing.code, 1);
  assert.match(failing.out, /code phase of Stage 8 still fails/);
  assert.equal(sb.state().stages.security.status, 'in_progress');
  codePhaseInputs(sb, 0);
  assert.equal(sb.run('complete', '--stage', 'security').code, 0);
});

test('a forged graph-check report file alone does not let security complete', () => {
  const sb = gateSandbox(); reachSecurity(sb); writeTriage(sb); writeCodeReport(sb);
  assert.equal(sb.run('start', '--stage', 'security').code, 0);
  const forged = sb.run('complete', '--stage', 'security');
  assert.equal(forged.code, 1);
  assert.match(forged.out, /code phase of Stage 8 cannot be run for this project/);
  assert.equal(sb.state().stages.security.status, 'in_progress');
  codePhaseInputs(sb, 1); // the report still says PASS, the code phase itself fails
  assert.equal(sb.run('complete', '--stage', 'security').code, 1);
});

test('security completes only when its gate script exits 0: an untriaged first run is refused', () => {
  const sb = sandbox(); reachSecurity(sb); writeCodeReport(sb);
  assert.equal(sb.run('start', '--stage', 'security').code, 0);
  const refused = sb.run('complete', '--stage', 'security');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /evidence gate \(\.claude\/skills\/camunda-security-review\/scripts\/security_gate\.py\) did not pass/);
  assert.match(refused.out, /Nobody has reviewed the findings/);
  assert.equal(sb.state().stages.security.status, 'in_progress');
});

test('security completes once the project holds a reviewed, clean scan', () => {
  const sb = gateSandbox(); reachSecurity(sb); codePhaseInputs(sb); writeTriage(sb);
  assert.equal(sb.run('start', '--stage', 'security').code, 0);
  const done = sb.run('complete', '--stage', 'security', '--summary', 'security review');
  assert.equal(done.code, 0, done.out);
  assert.equal(sb.state().stages.security.status, 'complete');
  assert.equal(fs.existsSync(path.join(sb.project, 'docs', `${path.basename(sb.project)}-security-review.md`)), true);
});

test('changing the screens marks a completed security review stale', () => {
  const sb = gateSandbox(); reachSecurity(sb); codePhaseInputs(sb); writeTriage(sb);
  assert.equal(sb.run('start', '--stage', 'security').code, 0);
  assert.equal(sb.run('complete', '--stage', 'security').code, 0);
  assert.equal(sb.state().stages.security.status, 'complete');
  assert.equal(sb.run('record-revision', '--stage', 'frontend-ui', '--summary', 'new screen').code, 0);
  assert.equal(sb.state().stages.security.status, 'stale');
});

// ---- per-engine options: the agentic workflow choice (camunda only) ----

const AGENTIC = ['--agentic', 'yes', '--agentic-provider', 'openai', '--agentic-model', 'gpt-x'];

test('only camunda declares the agentic option', () => {
  assert.deepEqual(Object.keys(ENGINES.camunda.options), ['agentic']);
  assert.equal(ENGINES.migration.options, undefined);
  assert.equal(ENGINES.camunda.options.agentic.minVersion, '8.8');
});

test('migration refuses the agentic option', () => {
  const sb = sandbox();
  assert.match(sb.run('init', '--engine', 'migration', '--name', sb.name, '--agentic', 'no').out, /not 'migration'/);
});

test('agentic yes stores provider, model and the default secret name, never a key', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, ...AGENTIC).code, 0);
  assert.deepEqual(sb.state().agentic, { enabled: true, provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY', providers: [{ provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' }] });
  assert.match(sb.run('status').out, /agentic: yes \(provider openai, model gpt-x, secret name OPENAI_API_KEY\)/);
  assert.equal(JSON.parse(sb.run('status', '--json').out).agentic.enabled, true);
});

test('agentic yes records an OpenAI-compatible base URL for providers that need one, and accepts a custom secret name', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9', '--agentic', 'yes', '--agentic-provider', 'groq', '--agentic-model', 'm', '--agentic-secret-name', 'MY_KEY_1').code, 0);
  assert.deepEqual(sb.state().agentic, { enabled: true, provider: 'groq', model: 'm', secretName: 'MY_KEY_1', baseUrl: 'https://api.groq.com/openai/v1', providers: [{ provider: 'groq', model: 'm', secretName: 'MY_KEY_1', baseUrl: 'https://api.groq.com/openai/v1' }] });
  const own = sandbox();
  assert.equal(own.run('init', '--engine', 'camunda', '--name', own.name, '--agentic', 'yes', '--agentic-provider', 'ollama', '--agentic-model', 'llama', '--agentic-base-url', 'http://127.0.0.1:9999/v1').code, 0);
  assert.equal(own.state().agentic.baseUrl, 'http://127.0.0.1:9999/v1');
});

test('agentic no records the choice and refuses provider fields', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--agentic', 'no').code, 0);
  assert.deepEqual(sb.state().agentic, { enabled: false });
  const bad = sandbox();
  assert.match(bad.run('init', '--engine', 'camunda', '--name', bad.name, '--agentic', 'no', '--agentic-provider', 'openai').out, /only with --agentic yes/);
});

test('agentic input is validated in plain words', () => {
  const cases = [
    [['--agentic', 'maybe'], /--agentic <yes\|no>/],
    [['--agentic', 'yes'], /--agentic-provider/],
    [['--agentic', 'yes', '--agentic-provider', 'nope', '--agentic-model', 'm'], /--agentic-provider <openai\|gemini\|groq\|openrouter\|ollama\|opencode-zen\|anthropic>/],
    [['--agentic', 'yes', '--agentic-provider', 'openai'], /--agentic-model/],
    [['--agentic', 'yes', '--agentic-provider', 'openai', '--agentic-model', 'bad model;rm'], /--agentic-model/],
    [[...AGENTIC, '--agentic-secret-name', 'has space'], /environment variable name/],
    [[...AGENTIC, '--agentic-secret-name', '1BAD'], /environment variable name/],
    [[...AGENTIC, '--agentic-base-url', 'ftp://x'], /--agentic-base-url/],
    [[...AGENTIC, '--agentic-base-url', 'https://user:pw@x.example/v1'], /--agentic-base-url/],
    [[...AGENTIC, '--agentic-api-key', 'sk-123'], /never stored/],
  ];
  for (const [args, pattern] of cases) {
    const sb = sandbox();
    const res = sb.run('init', '--engine', 'camunda', '--name', sb.name, ...args);
    assert.notEqual(res.code, 0, args.join(' '));
    assert.match(res.out, pattern);
    assert.equal(fs.existsSync(path.join(sb.project, '.agents')), false);
  }
});

test('camunda 8.6 and 8.7 cannot use the agentic option, 8.8 and later can', () => {
  for (const version of ['8.6', '8.7']) {
    const sb = sandbox();
    const res = sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', version, ...AGENTIC);
    assert.notEqual(res.code, 0);
    assert.match(res.out, /AI Agent connector needs Camunda 8\.8 or newer/);
  }
  for (const version of ['8.8', '8.9', '8.10']) {
    const sb = sandbox();
    assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', version, ...AGENTIC).code, 0, version);
  }
  const no = sandbox();
  assert.equal(no.run('init', '--engine', 'camunda', '--name', no.name, '--engine-version', '8.6', '--agentic', 'no').code, 0);
});

test('no agentic flag leaves the state without a choice', () => {
  const sb = sandbox();
  assert.equal(init(sb, 'camunda').code, 0);
  assert.equal(sb.state().agentic, undefined);
  assert.doesNotMatch(sb.run('status').out, /agentic/);
});

// ---- backup providers: --agentic-fallback provider:model:SECRET[:baseUrl], repeatable, entry 0 of providers[] is the primary ----

const initFallback = (sb, ...fallbacks) => sb.run('init', '--engine', 'camunda', '--name', sb.name, ...AGENTIC, ...fallbacks.flatMap((f) => ['--agentic-fallback', f]));

test('agentic-fallback keeps the primary first, in order, and the flat fields stay an alias of entry 0', () => {
  const sb = sandbox();
  assert.equal(initFallback(sb, 'groq:llama-3:GROQ_KEY_B', 'anthropic:claude-x:ANTHROPIC_API_KEY').code, 0);
  const a = sb.state().agentic;
  assert.deepEqual(a.providers, [
    { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' },
    { provider: 'groq', model: 'llama-3', secretName: 'GROQ_KEY_B', baseUrl: 'https://api.groq.com/openai/v1' },
    { provider: 'anthropic', model: 'claude-x', secretName: 'ANTHROPIC_API_KEY' },
  ]);
  assert.deepEqual([a.provider, a.model, a.secretName], ['openai', 'gpt-x', 'OPENAI_API_KEY']);
  assert.match(sb.run('status').out, /backup 1: provider groq, model llama-3, secret name GROQ_KEY_B/);
});

test('agentic-fallback takes a base URL and a model id that contains a colon', () => {
  const sb = sandbox();
  assert.equal(initFallback(sb, 'ollama:llama3:8b:OLLAMA_KEY:http://127.0.0.1:11434/v1').code, 0);
  assert.deepEqual(sb.state().agentic.providers[1], { provider: 'ollama', model: 'llama3:8b', secretName: 'OLLAMA_KEY', baseUrl: 'http://127.0.0.1:11434/v1' });
});

test('agentic-fallback is refused when it could carry a key, repeats a secret name, or goes past four providers', () => {
  const cases = [
    [['groq:m:sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'], /secret name/],
    [['groq:m:has space'], /environment variable NAME/],
    [['groq:m'], /provider:model:SECRET/],
    [['nope:m:KEY_B'], /the provider must be one of/],
    [['groq:bad model;rm:KEY_B'], /model id/],
    [['groq:m:KEY_B:https://user:pw@x.example/v1'], /address/],
    [['groq:m:OPENAI_API_KEY'], /already used/],
    [['groq:m:KEY_B', 'gemini:m:KEY_B'], /already used/],
    [['groq:m:K1', 'gemini:m:K2', 'anthropic:m:K3', 'openrouter:m:K4'], /at most 4/],
  ];
  for (const [fallbacks, pattern] of cases) {
    const sb = sandbox();
    const res = initFallback(sb, ...fallbacks);
    assert.notEqual(res.code, 0, fallbacks.join(' '));
    assert.match(res.out, pattern, fallbacks.join(' '));
    assert.equal(fs.existsSync(path.join(sb.project, '.agents')), false);
  }
});

test('agentic-fallback needs agentic yes', () => {
  const no = sandbox();
  assert.match(no.run('init', '--engine', 'camunda', '--name', no.name, '--agentic', 'no', '--agentic-fallback', 'groq:m:KEY_B').out, /only with --agentic yes/);
  const alone = sandbox();
  assert.match(alone.run('init', '--engine', 'camunda', '--name', alone.name, '--agentic-fallback', 'groq:m:KEY_B').out, /--agentic <yes\|no> is required/);
});

test('the state never holds more than names: no key-like value reaches the file', () => {
  const sb = sandbox();
  assert.equal(initFallback(sb, 'groq:m:KEY_B').code, 0);
  const text = fs.readFileSync(path.join(sb.project, '.agents', 'generation-state.json'), 'utf-8');
  assert.doesNotMatch(text, /sk-|apiKey|"key"/i);
});

test('every engine declares its requirements: a level, a reason, and a known way to detect each', () => {
  const kinds = ['command', 'camunda-run'];
  const levels = ['required', 'recommended', 'optional'];
  for (const [name, engine] of Object.entries(ENGINES)) {
    assert.ok(Array.isArray(engine.requirements) && engine.requirements.length > 0, `${name} has requirements`);
    assert.equal(new Set(engine.requirements.map((r) => r.id)).size, engine.requirements.length, `${name} ids are unique`);
    for (const r of engine.requirements) {
      assert.ok(levels.includes(r.level), `${name}/${r.id} level`);
      assert.ok(r.label && r.why, `${name}/${r.id} label and reason`);
      assert.ok(kinds.includes(r.detect.kind), `${name}/${r.id} detect kind`);
    }
  }
});

// ---- key-like names and set-agentic (change the providers of an existing project) ----

test('a secret name that is really a key is refused for the primary and for a backup', () => {
  const key = 'sk_proj_abcdefghijklmnopqrstuvwxyz0123456789';
  const a = sandbox();
  assert.match(a.run('init', '--engine', 'camunda', '--name', a.name, ...AGENTIC, '--agentic-secret-name', key).out, /looks like a key/);
  const b = sandbox();
  assert.match(initFallback(b, `groq:m:${key}`).out, /looks like a key/);
  assert.equal(fs.existsSync(path.join(b.project, '.agents')), false);
});

test('set-agentic replaces the providers of an agentic project and keeps the alias in step', () => {
  const sb = sandbox();
  assert.equal(initFallback(sb, 'groq:llama:GROQ_API_KEY').code, 0);
  const res = sb.run('set-agentic', '--agentic-provider', 'anthropic', '--agentic-model', 'claude-x', '--agentic-fallback', 'openai:gpt-x:OPENAI_API_KEY', '--agentic-fallback', 'groq:llama:GROQ_API_KEY');
  assert.equal(res.code, 0, res.out);
  const a = sb.state().agentic;
  assert.deepEqual(a.providers.map((p) => p.provider), ['anthropic', 'openai', 'groq']);
  assert.deepEqual([a.provider, a.model, a.secretName], ['anthropic', 'claude-x', 'ANTHROPIC_API_KEY']);
  assert.equal(a.enabled, true);
});

test('set-name changes the display name only and keeps the slug', () => {
  const sb = sandbox();
  assert.equal(init(sb, 'camunda').code, 0);
  const slug = sb.state().projectSlug;
  const res = sb.run('set-name', '--name', '  Loan Desk Renamed ');
  assert.equal(res.code, 0, res.out);
  assert.equal(sb.state().projectName, 'Loan Desk Renamed');
  assert.equal(sb.state().projectSlug, slug);
  assert.notEqual(sb.run('set-name', '--name', '!!!').code, 0);
  assert.notEqual(sb.run('set-name').code, 0);
});

test('set-agentic refuses a project that is not agentic, and the same input rules as init', () => {
  const none = sandbox();
  assert.equal(init(none, 'camunda').code, 0);
  assert.match(none.run('set-agentic', '--agentic-provider', 'openai', '--agentic-model', 'm').out, /does not use an AI agent/);
  const no = sandbox();
  assert.equal(no.run('init', '--engine', 'camunda', '--name', no.name, '--agentic', 'no').code, 0);
  assert.match(no.run('set-agentic', '--agentic-provider', 'openai', '--agentic-model', 'm').out, /does not use an AI agent/);
  const yes = sandbox();
  assert.equal(initFallback(yes).code, 0);
  assert.match(yes.run('set-agentic', '--agentic-provider', 'openai', '--agentic-model', 'm', '--agentic-fallback', 'groq:m:OPENAI_API_KEY').out, /already used/);
  assert.match(yes.run('set-agentic', '--agentic-provider', 'openai', '--agentic-model', 'm', '--agentic-api-key', 'x').out, /never stored/);
  assert.deepEqual(yes.state().agentic.providers.map((p) => p.provider), ['openai']);
});

// ---- the planning interview gate ----

const PLAN_STAGES = {
  camunda: ['implementation-plan', 'backend-plan', 'db-design'],
  temporal: ['implementation-plan', 'worker-plan', 'db-design'],
  kogito: ['implementation-plan', 'backend-plan', 'db-design'],
  migration: ['assessment', 'code-plan'],
};
const PLAN_STAGE = Object.fromEntries(Object.entries(PLAN_STAGES).map(([e, s]) => [e, s[0]]));

test('every engine names the stages whose plans wait for the interview, and a new project records them', () => {
  for (const [engine, stages] of Object.entries(PLAN_STAGES)) {
    assert.deepEqual(ENGINES[engine].interview, stages, engine);
    const sb = sandbox(); init(sb, engine);
    assert.deepEqual(sb.state().planInterview, { stage: stages[0], stages }, engine);
  }
});

test('a plan cannot be registered before the interview was started', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const r = sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md'));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /planning interview for 'implementation-plan' has not been started/);
  assert.match(r.out, /one at a time, with its recommendation and the best practice/);
});

test('a plan cannot be registered while a question is still open, and the message names it', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered' }, { id: 'Q2', status: 'pending' }, { id: 'Q3', status: 'pending' }]);
  const r = sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md'));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /still has 2 open question\(s\): Q2, Q3/);
});

test('a plan cannot be registered when the interview was never completed, even with nothing open', () => {
  const sb = sandbox(); init(sb, 'camunda');
  fs.mkdirSync(path.join(sb.project, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(sb.project, '.agents', 'plan-interview-implementation-plan.json'), JSON.stringify({ schema: 1, stage: 'implementation-plan', status: 'open', questions: [{ id: 'Q1', status: 'answered' }] }));
  const r = sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md'));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /was not completed/);
});

test('a plan is registered once the interview is complete, and only the planning stage is held by it', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered' }, { id: 'Q2', status: 'deferred' }]);
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
  assert.equal(sb.run('approve', '--stage', 'implementation-plan').code, 0);
  // The model stage has no interview of its own.
  const file = path.join(sb.project, 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, BPMN);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
});

test('the migration assessment, the Temporal and the Kogito plans are held the same way', () => {
  for (const engine of ['migration', 'temporal', 'kogito']) {
    const sb = sandbox(); init(sb, engine);
    const stage = PLAN_STAGE[engine];
    if (engine === 'migration') { receipt(sb, stage); finishGraph(sb); }
    const refused = sb.run('new-version', '--stage', stage, '--file', sb.write(`${stage}.md`));
    assert.notEqual(refused.code, 0, engine);
    assert.match(refused.out, /planning interview/, engine);
    finishInterview(sb, stage, [{ id: 'Q1', status: 'answered' }]);
    assert.equal(sb.run('new-version', '--stage', stage, '--file', sb.write(`${stage}.md`)).code, 0, engine);
  }
});

test('a project started before the interview rule is not held up by it', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const state = sb.state();
  delete state.planInterview;
  fs.writeFileSync(path.join(sb.project, '.agents', 'generation-state.json'), JSON.stringify(state));
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
});

test('status shows how far the planning interview is, for every interview stage', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const out = sb.run('status').out;
  for (const id of PLAN_STAGES.camunda) assert.ok(out.includes(`planning interview (${id}): not started`), id);
  finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered' }, { id: 'Q2', status: 'pending' }]);
  assert.match(sb.run('status').out, /planning interview \(implementation-plan\): 1 of 2 answered, 1 open, complete/);
  assert.match(sb.run('status').out, /planning interview \(backend-plan\): not started/);
});

// Approve the stages in front of `target` so its gate is open.
function approveUpTo(sb, target) {
  for (const id of Object.keys(sb.state().stages)) {
    if (id === target) return;
    if (sb.state().stages[id].kind === 'code') {
      assert.equal(sb.run('start', '--stage', id).code, 0);
      assert.equal(sb.run('complete', '--stage', id).code, 0);
    } else approveDoc(sb, id);
  }
}

test('later plan and design stages are refused without an interview and allowed after it', () => {
  for (const [engine, stages] of Object.entries(PLAN_STAGES)) {
    if (engine === 'migration') continue;
    const later = stages[1];
    const sb = sandbox(); init(sb, engine);
    approveUpTo(sb, later);
    const refused = sb.run('new-version', '--stage', later, '--file', sb.write(`${later}.md`));
    assert.notEqual(refused.code, 0, engine);
    assert.match(refused.out, new RegExp(`planning interview for '${later}' has not been started`), engine);
    finishInterview(sb, later, [{ id: 'Q1', status: 'answered' }]);
    assert.equal(sb.run('new-version', '--stage', later, '--file', sb.write(`${later}.md`)).code, 0, engine);
  }
});

test('the migration code plan and the db-design stage are held the same way', () => {
  const m = sandbox(); init(m, 'migration');
  for (const id of ['assessment', 'models', 'forms']) approveDoc(m, id);
  receipt(m, 'code-plan');
  assert.match(m.run('new-version', '--stage', 'code-plan', '--file', m.write('cp.md')).out, /planning interview for 'code-plan'/);
  finishInterview(m, 'code-plan');
  assert.equal(m.run('new-version', '--stage', 'code-plan', '--file', m.write('cp.md')).code, 0);

  const c = sandbox(); init(c, 'camunda');
  approveUpTo(c, 'db-design');
  assert.match(c.run('new-version', '--stage', 'db-design', '--file', c.write('db.md')).out, /planning interview for 'db-design'/);
});

test('a project whose state records only {stage} is not held up for later stages', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const state = sb.state();
  state.planInterview = { stage: 'implementation-plan' };
  fs.writeFileSync(path.join(sb.project, '.agents', 'generation-state.json'), JSON.stringify(state));
  approveDoc(sb, 'implementation-plan');
  approveDoc(sb, 'bpmn');
  assert.equal(sb.run('new-version', '--stage', 'backend-plan', '--file', sb.write('b.md')).code, 0);
});

test('a skipped db-design needs no interview and status does not list it', () => {
  const sb = sandbox(); init(sb, 'camunda');
  approveUpTo(sb, 'db-design');
  assert.equal(sb.run('skip', '--stage', 'db-design', '--reason', 'no-persistence').code, 0);
  assert.doesNotMatch(sb.run('status').out, /planning interview \(db-design\)/);
});

const C7_STAGES = ['implementation-plan', 'bpmn', 'backend-plan', 'backend-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'security'];
const c7Init = (sb, engine, ...extra) => sb.runStrict('init', '--engine', engine, '--name', sb.name, ...extra);

test('camunda7 initialises with the camunda stage ids, needs its version and refuses the agentic option', () => {
  const sb = sandbox();
  assert.equal(c7Init(sb, 'camunda7', '--engine-version', '7.24.0').code, 0);
  assert.deepEqual(Object.keys(sb.state().stages), C7_STAGES);
  assert.equal(sb.state().engineVersion, '7.24.0');
  assert.deepEqual(ENGINES.camunda7.capabilities, ['c7-connectors']);
  assert.deepEqual(ENGINES.camunda7.versions, JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8')).camunda7.versions.map((v) => v.id));
  const missing = sandbox();
  const res = c7Init(missing, 'camunda7');
  assert.notEqual(res.code, 0);
  assert.match(res.out, /--engine-version <7\.24\.0> is required/);
  assert.equal(fs.existsSync(path.join(missing.project, '.agents')), false);
  const unknown = sandbox();
  assert.match(c7Init(unknown, 'camunda7', '--engine-version', '8.9').out, /--engine-version <7\.24\.0> expected/);
  const retired = sandbox();
  assert.match(c7Init(retired, 'camunda7', '--engine-version', '7.23.0').out, /--engine-version <7\.24\.0> expected/);
  const agentic = sandbox();
  assert.match(c7Init(agentic, 'camunda7', '--engine-version', '7.24.0', '--agentic', 'yes').out, /--agentic options apply only to/);
});

test('a camunda7 state that records the retired 7.23.0 still loads and keeps its version', () => {
  const sb = sandbox(); c7Init(sb, 'camunda7', '--engine-version', '7.24.0');
  const state = sb.state();
  state.engineVersion = '7.23.0';
  fs.writeFileSync(path.join(sb.project, '.agents', 'generation-state.json'), JSON.stringify(state, null, 2));
  const res = sb.run('status');
  assert.equal(res.code, 0);
  assert.match(res.out, /engine version: 7\.23\.0/);
});

test('camunda7 bpmn must live under backend/src/main/resources', () => {
  const sb = sandbox(); c7Init(sb, 'camunda7', '--engine-version', '7.24.0');
  approveDoc(sb, 'implementation-plan');
  const wrong = path.join(sb.project, 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(wrong), { recursive: true });
  fs.writeFileSync(wrong, BPMN);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', wrong).out, /BPMN must be stored under .*backend/);
  const right = path.join(sb.project, 'backend', 'src', 'main', 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(right), { recursive: true });
  fs.writeFileSync(right, BPMN);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', right).code, 0);
});

test('pega-camunda7 starts at mapping, interview-gated, with the camunda7 version and bpmn rules', () => {
  const sb = sandbox();
  assert.equal(c7Init(sb, 'pega-camunda7', '--engine-version', '7.24.0').code, 0);
  assert.deepEqual(Object.keys(sb.state().stages), ['mapping', ...C7_STAGES.slice(1)]);
  assert.deepEqual(ENGINES['pega-camunda7'].interview, ['mapping', 'backend-plan', 'db-design']);
  assert.deepEqual(sb.state().planInterview.stages, ['mapping', 'backend-plan', 'db-design']);
  assert.match(sb.run('check-gate', '--stage', 'implementation-plan').out, /Unknown stage 'implementation-plan' for the pega-camunda7 engine/);
  const doc = sb.write('mapping.md');
  assert.match(sb.run('new-version', '--stage', 'mapping', '--file', doc).out, /interview/i);
  finishInterview(sb, 'mapping');
  assert.equal(sb.run('new-version', '--stage', 'mapping', '--file', doc).code, 0);
  assert.equal(sb.run('approve', '--stage', 'mapping').code, 0);
  assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
  const other = sandbox();
  assert.match(c7Init(other, 'pega-camunda7').out, /--engine-version <7\.24\.0> is required/);
  assert.match(c7Init(sandbox(), 'pega-camunda7', '--engine-version', '7.24.0', '--agentic', 'no').out, /--agentic options apply only to/);
  const wrong = path.join(sb.project, 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(wrong), { recursive: true });
  fs.writeFileSync(wrong, BPMN);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', wrong).out, /BPMN must be stored under/);
});

test('pega-camunda8 is the camunda engine under its own id: same stages, agentic rule and bpmn location; its versions are the pegaTargetVersions', () => {
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8'));
  assert.deepEqual(ENGINES['pega-camunda8'].versions, table.pegaTargetVersions);
  assert.equal(ENGINES['pega-camunda8'].defaultVersion, table.pegaTargetVersions[0]);
  const same = ['stages', 'interview', 'capabilities', 'options', 'requirements', 'completionGates', 'afterDerived'];
  for (const key of same) assert.deepEqual(ENGINES['pega-camunda8'][key], ENGINES.camunda[key], key);
  const sb = sandbox();
  assert.equal(sb.runStrict('init', '--engine', 'pega-camunda8', '--name', sb.name, '--engine-version', '8.9').code, 0);
  assert.equal(sb.state().engine, 'pega-camunda8');
  assert.deepEqual(Object.keys(sb.state().stages), C7_STAGES);
  const bare = sandbox();
  assert.match(bare.runStrict('init', '--engine', 'pega-camunda8', '--name', bare.name).out, new RegExp(`--engine-version <${table.pegaTargetVersions.join('\|').replace(/\./g, '\.')}> is required`));
  const other = sandbox();
  const otherVersion = table.versions.map((v) => v.id).find((id) => !table.pegaTargetVersions.includes(id));
  const refused = other.runStrict('init', '--engine', 'pega-camunda8', '--name', other.name, '--engine-version', otherVersion);
  assert.notEqual(refused.code, 0);
  assert.ok(refused.out.includes(table.pegaTargetVersions[0]), 'the refusal names the allowed version');
  const ok = sandbox();
  assert.equal(ok.runStrict('init', '--engine', 'pega-camunda8', '--name', ok.name, '--engine-version', '8.9', '--agentic', 'no').code, 0);
  approveDoc(sb, 'implementation-plan');
  const wrong = path.join(sb.project, 'backend', 'src', 'main', 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(wrong), { recursive: true });
  fs.writeFileSync(wrong, BPMN);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', wrong).out, /BPMN must be stored under/);
  approveDoc(sb, 'bpmn');
});

// ---- schemaVersion and migrate-state ----

const stateFile = (sb) => path.join(sb.project, '.agents', 'generation-state.json');
// A state as an old engine wrote it: no schemaVersion, and for the oldest also no engine.
function makeLegacy(sb, { dropEngine = false } = {}) {
  const legacy = sb.state();
  delete legacy.schemaVersion;
  if (dropEngine) delete legacy.engine;
  fs.writeFileSync(stateFile(sb), JSON.stringify(legacy, null, 2));
  return legacy;
}

test('a new state carries the current schemaVersion', () => {
  const sb = sandbox(); init(sb, 'camunda');
  assert.equal(sb.state().schemaVersion, CURRENT_SCHEMA_VERSION);
});

test('every command except migrate-state refuses a legacy state and names the migration command', () => {
  const sb = sandbox(); init(sb, 'camunda');
  makeLegacy(sb);
  const before = fs.readFileSync(stateFile(sb), 'utf-8');
  for (const cmd of [['status'], ['check-gate', '--stage', 'implementation-plan'], ['approve', '--stage', 'implementation-plan'], ['audit'], ['skip', '--stage', 'db-design']]) {
    const r = sb.run(...cmd);
    assert.equal(r.code, 1, cmd.join(' '));
    assert.match(r.out, /legacy state file/);
    assert.match(r.out, /migrate-state --project/);
  }
  assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), before, 'a refused command must not touch the file');
});

test('migrate-state --dry-run reports the changes and writes nothing', () => {
  const sb = sandbox(); init(sb, 'camunda');
  makeLegacy(sb, { dropEngine: true });
  const before = fs.readFileSync(stateFile(sb), 'utf-8');
  const r = sb.run('migrate-state', '--dry-run');
  assert.equal(r.code, 0);
  assert.match(r.out, /DRY RUN/);
  assert.match(r.out, /engine was not recorded; set to 'camunda'/);
  assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), before);
  assert.ok(!fs.existsSync(path.join(sb.project, '.agents', 'backups')));
});

test('migrate-state backs up, records the assumption, validates, and the state then works', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const legacy = makeLegacy(sb, { dropEngine: true });
  const r = sb.run('migrate-state');
  assert.equal(r.code, 0, r.out);
  const backups = fs.readdirSync(path.join(sb.project, '.agents', 'backups'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^generation-state\..+\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.project, '.agents', 'backups', backups[0]), 'utf-8')), legacy, 'the backup is the file as it was');
  const s = sb.state();
  assert.equal(s.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(s.engine, 'camunda');
  assert.equal(s.migrations.length, 1);
  assert.equal(s.migrations[0].from, 'legacy');
  assert.ok(s.migrations[0].at);
  assert.match(s.migrations[0].changes.join(' '), /engine was not recorded/);
  assert.equal(sb.run('status').code, 0);
  assert.match(sb.run('audit').out, /migrate-state/);
});

test('migrate-state is idempotent: a second run changes nothing and makes no second backup', () => {
  const sb = sandbox(); init(sb, 'camunda');
  makeLegacy(sb);
  assert.equal(sb.run('migrate-state').code, 0);
  const after = fs.readFileSync(stateFile(sb), 'utf-8');
  const r = sb.run('migrate-state');
  assert.equal(r.code, 0);
  assert.match(r.out, /already at schemaVersion/);
  assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), after);
  assert.equal(fs.readdirSync(path.join(sb.project, '.agents', 'backups')).length, 1);
});

test('migrate-state adds a stage the engine gained since the file was written, and says so', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const legacy = makeLegacy(sb);
  delete legacy.stages.security;
  fs.writeFileSync(stateFile(sb), JSON.stringify(legacy));
  const r = sb.run('migrate-state');
  assert.equal(r.code, 0, r.out);
  assert.equal(sb.state().stages.security.status, 'not_started');
  assert.match(r.out, /stage 'security' did not exist yet/);
});

test('migrate-state refuses a future schemaVersion, an unknown engine and a stage the engine does not have, leaving the file alone', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const original = sb.state();
  const cases = [
    [{ schemaVersion: CURRENT_SCHEMA_VERSION + 1 }, /cannot migrate/],
    [{ schemaVersion: undefined, engine: 'nope' }, /Unknown engine 'nope'/],
    [{ schemaVersion: undefined, stages: { ...original.stages, mystery: { kind: 'code', status: 'not_started', versions: [], revisions: [] } } }, /stage 'mystery' does not exist/],
  ];
  for (const [patch, expected] of cases) {
    const doc = { ...original, ...patch };
    if (doc.schemaVersion === undefined) delete doc.schemaVersion;
    fs.writeFileSync(stateFile(sb), JSON.stringify(doc));
    const before = fs.readFileSync(stateFile(sb), 'utf-8');
    const r = sb.run('migrate-state');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, expected);
    assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), before);
    assert.ok(!fs.existsSync(path.join(sb.project, '.agents', 'backups')));
  }
});

test('other commands refuse a state with a future schemaVersion', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const doc = sb.state();
  doc.schemaVersion = CURRENT_SCHEMA_VERSION + 1;
  fs.writeFileSync(stateFile(sb), JSON.stringify(doc));
  const r = sb.run('status');
  assert.equal(r.code, 1);
  assert.match(r.out, /newer than this engine understands/);
});

// ---- approval audit trail ----

const auditFile = (sb) => path.join(sb.project, '.agents', 'audit-log.jsonl');
const auditLines = (sb) => fs.readFileSync(auditFile(sb), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const runEnv = (sb, args, env) => spawnSync(process.execPath, [ENGINE, ...args, '--project', sb.project], { encoding: 'utf-8', env: { ...process.env, ORKEST_APPROVER: '', ORKEST_REQUIRE_APPROVER: '', ...env } });

function registerPlan(sb, text = 'plan') {
  finishInterview(sb, 'implementation-plan');
  const f = sb.write('plan.md', text);
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', f).code, 0);
  return f;
}

test('approve records who, when, version and the artifact sha256, in the state and in the audit log', () => {
  const sb = sandbox(); init(sb, 'camunda');
  const f = registerPlan(sb, 'plan v1');
  const r = sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Ada Lovelace');
  assert.equal(r.code, 0, r.out);
  const v = sb.state().stages['implementation-plan'].versions[0];
  const expected = require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  assert.equal(v.approvedBy, 'Ada Lovelace');
  assert.equal(v.approverSource, 'flag');
  assert.equal(v.sha256, expected);
  assert.ok(v.approvedAt);
  const e = auditLines(sb).find((x) => x.event === 'approve');
  assert.equal(e.by, 'Ada Lovelace');
  assert.equal(e.version, '1');
  assert.equal(e.sha256, expected);
  assert.ok(e.at && e.machineUser);
});

test('an approval without a name is recorded as unattributed (audit says so), and can be refused outright', () => {
  const sb = sandbox(); init(sb, 'camunda');
  registerPlan(sb);
  const refused = runEnv(sb, ['approve', '--stage', 'implementation-plan', '--require-approver'], {});
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /must name the person/);
  assert.equal(sb.state().stages['implementation-plan'].status, 'pending_approval');
  assert.equal(runEnv(sb, ['approve', '--stage', 'implementation-plan'], { ORKEST_REQUIRE_APPROVER: '1' }).status, 1);
  assert.equal(runEnv(sb, ['approve', '--stage', 'implementation-plan'], {}).status, 0);
  assert.equal(sb.state().stages['implementation-plan'].versions[0].approverSource, 'unattributed');
  const out = sb.run('audit');
  assert.match(out.out, /UNATTRIBUTED/);
  assert.match(out.out, /unattributed: 1/);
});

test('ORKEST_APPROVER names the approver when --approved-by is absent', () => {
  const sb = sandbox(); init(sb, 'camunda');
  registerPlan(sb);
  const r = runEnv(sb, ['approve', '--stage', 'implementation-plan'], { ORKEST_APPROVER: 'Grace Hopper' });
  assert.equal(r.status, 0, r.stderr);
  const v = sb.state().stages['implementation-plan'].versions[0];
  assert.equal(v.approvedBy, 'Grace Hopper');
  assert.equal(v.approverSource, 'env');
});

test('approve refuses an artifact that changed on disk after it was registered', () => {
  const sb = sandbox(); init(sb, 'camunda');
  registerPlan(sb);
  fs.writeFileSync(path.join(sb.project, sb.state().stages['implementation-plan'].versions[0].path), 'tampered');
  const r = sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Ada');
  assert.equal(r.code, 1);
  assert.match(r.out, /changed after it was registered/);
  assert.equal(sb.state().stages['implementation-plan'].status, 'pending_approval');
});

test('audit prints the full trail including stale cascades, as text and as JSON, and the chain is append-only', () => {
  const sb = sandbox(); init(sb, 'camunda');
  registerPlan(sb, 'one');
  sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Ada');
  approveDoc(sb, 'bpmn');
  // a new plan version makes the approved BPMN stale: that cascade is on the trail
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan2.md', 'two'));
  const before = auditLines(sb);
  const events = before.map((e) => e.event);
  for (const ev of ['init', 'new-version', 'approve', 'stale-cascade']) assert.ok(events.includes(ev), ev);
  assert.ok(before.find((e) => e.event === 'stale-cascade').staleStages.includes('bpmn'));
  const json = JSON.parse(sb.run('audit', '--json').out);
  assert.equal(json.chainIntact, true);
  assert.equal(json.entries.length, before.length);
  assert.match(sb.run('audit').out, /chain: intact/);
  // later commands only append: the earlier lines are byte-identical afterwards
  const raw = fs.readFileSync(auditFile(sb), 'utf-8');
  sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Grace');
  assert.ok(fs.readFileSync(auditFile(sb), 'utf-8').startsWith(raw));
  // editing a line by hand is detected
  fs.writeFileSync(auditFile(sb), fs.readFileSync(auditFile(sb), 'utf-8').replace('"by":"Ada"', '"by":"Mallory"'));
  const bad = sb.run('audit');
  assert.equal(bad.code, 1);
  assert.match(bad.out, /BROKEN/);
});

// ---- set-engine-version ----

test('set-engine-version changes the version, appends one audit line, keeps the chain and schemaVersion', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9').code, 0);
  const before = auditLines(sb);
  const res = sb.run('set-engine-version', '--engine-version', '8.10', '--approved-by', 'Ada');
  assert.equal(res.code, 0, res.out);
  assert.equal(sb.state().engineVersion, '8.10');
  assert.equal(sb.state().schemaVersion, CURRENT_SCHEMA_VERSION);
  const after = auditLines(sb);
  assert.equal(after.length, before.length + 1);
  const e = after[after.length - 1];
  assert.deepEqual([e.event, e.from, e.to, e.by, e.approverSource], ['set-engine-version', '8.9', '8.10', 'Ada', 'flag']);
  assert.ok(e.at && e.machineUser);
  assert.equal(JSON.parse(sb.run('audit', '--json').out).chainIntact, true);
});

test('set-engine-version is refused once any stage has left not_started, and says why', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9').code, 0);
  finishInterview(sb, 'implementation-plan');
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
  const r = sb.run('set-engine-version', '--engine-version', '8.10');
  assert.notEqual(r.code, 0);
  assert.match(r.out, /not_started/);
  assert.match(r.out, /depend on version 8\.9/);
  assert.equal(sb.state().engineVersion, '8.9');
});

test('set-engine-version refuses an unknown or missing version', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9').code, 0);
  assert.match(sb.run('set-engine-version', '--engine-version', '1.2').out, /expected for the camunda engine/);
  assert.notEqual(sb.run('set-engine-version').code, 0);
  assert.equal(sb.state().engineVersion, '8.9');
});

test('set-engine-version to the recorded version is a no-op with no audit line', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9').code, 0);
  const n = auditLines(sb).length;
  const r = sb.run('set-engine-version', '--engine-version', '8.9');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /nothing to do/);
  assert.equal(auditLines(sb).length, n);
});

test('set-engine-version --dry-run writes nothing', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name, '--engine-version', '8.9').code, 0);
  const stateRaw = fs.readFileSync(path.join(sb.project, '.agents', 'generation-state.json'), 'utf-8');
  const auditRaw = fs.readFileSync(auditFile(sb), 'utf-8');
  const r = sb.run('set-engine-version', '--engine-version', '8.10', '--dry-run');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /DRY RUN/);
  assert.equal(fs.readFileSync(path.join(sb.project, '.agents', 'generation-state.json'), 'utf-8'), stateRaw);
  assert.equal(fs.readFileSync(auditFile(sb), 'utf-8'), auditRaw);
});

test('set-engine-version is refused for engines that record no version', () => {
  for (const engine of ['temporal', 'kogito']) {
    const sb = sandbox();
    assert.equal(init(sb, engine).code, 0);
    const r = sb.run('set-engine-version', '--engine-version', '8.9');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /records no version/);
  }
});

test('the local Camunda runtime a project needs is declared by its engine: C8 Run for the Camunda 8 engines, C7 Run for the Camunda 7 engines', () => {
  const runFamily = (engine) => ENGINES[engine].requirements.filter((r) => r.detect.kind === 'camunda-run').map((r) => [r.id, r.detect.family, r.level]);
  for (const engine of ['camunda', 'pega-camunda8']) assert.deepEqual(runFamily(engine), [['camunda-8-run', 'c8', 'recommended']], engine);
  for (const engine of ['camunda7', 'pega-camunda7']) assert.deepEqual(runFamily(engine), [['camunda-7-run', 'c7', 'recommended']], engine);
  for (const engine of ['temporal', 'kogito']) assert.deepEqual(runFamily(engine), [], engine);
  for (const engine of ['camunda', 'camunda7']) {
    const r = ENGINES[engine].requirements.find((x) => x.detect.kind === 'camunda-run');
    assert.match(r.why, /runs the process live/);
    assert.ok(r.fix.includes('C:\\camunda') && r.fix.includes('Downloads'), `${engine} fix names where to unpack`);
  }
});


// ---- per-version model snapshots: versions/<stage>/v<N>/ with every model file and a MANIFEST.json ----

const MODEL_LAYOUT = {
  camunda: ['resources'],
  'pega-camunda8': ['resources'],
  camunda7: ['backend', 'src', 'main', 'resources'],
  'pega-camunda7': ['backend', 'src', 'main', 'resources'],
};
const crypto = require('crypto');
const shaOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

function modelSandbox(engine) {
  const sb = sandbox();
  const extra = engine.endsWith('7') ? ['--engine-version', '7.24.0'] : [];
  assert.equal(sb.run('init', '--engine', engine, '--name', sb.name, ...extra).code, 0);
  approveDoc(sb, ENGINES[engine].stages[0].id);
  const root = path.join(sb.project, ...MODEL_LAYOUT[engine]);
  const sub = engine.endsWith('7') ? { process: 'processes', dmn: 'dmn', form: 'forms' } : { process: '.', dmn: '.', form: '.' };
  const put = (rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  const files = { main: path.join(sub.process, 'p.bpmn'), second: path.join(sub.process, 'child.bpmn'), dmn: path.join(sub.dmn, 'rules.dmn'), form: path.join(sub.form, 'task.form') };
  return { sb, root, put, files, rootRel: MODEL_LAYOUT[engine].join('/') };
}

function liveEdit(m, n) {
  m.put(m.files.main, BPMN + `<!--main${n}-->`);
  m.put(m.files.second, BPMN + `<!--child${n}-->`);
  m.put(m.files.dmn, `<dmn n="${n}"/>`);
  m.put(m.files.form, `{"n":${n}}`);
}

for (const engine of Object.keys(MODEL_LAYOUT)) {
  test(`${engine}: every version snapshots all models in its own folder; v3 is v3 and v1 stays v1`, () => {
    const m = modelSandbox(engine);
    const { sb } = m;
    for (const n of [1, 2, 3]) {
      liveEdit(m, n);
      const res = sb.run('new-version', '--stage', 'bpmn', ...(n === 1 ? ['--file', path.join(m.root, m.files.main)] : []));
      assert.equal(res.code, 0, res.out);
    }
    const versions = sb.state().stages.bpmn.versions;
    assert.deepEqual(versions.map((v) => v.path), ['versions/bpmn/v1', 'versions/bpmn/v2', 'versions/bpmn/v3']);
    const v3 = versions[2];
    assert.equal(v3.kind, 'models');
    assert.equal(v3.fileCount, 4);
    assert.equal(v3.name, `${sb.state().projectSlug}-bpmn-v3`);
    for (const n of [1, 3]) {
      const dir = path.join(sb.project, 'versions', 'bpmn', `v${n}`);
      assert.equal(fs.readFileSync(path.join(dir, m.files.main), 'utf-8'), BPMN + `<!--main${n}-->`);
      assert.equal(fs.readFileSync(path.join(dir, m.files.dmn), 'utf-8'), `<dmn n="${n}"/>`);
      assert.equal(fs.readFileSync(path.join(dir, m.files.form), 'utf-8'), `{"n":${n}}`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(sb.project, v3.manifest), 'utf-8'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.stage, 'bpmn');
    assert.equal(manifest.version, 3);
    assert.equal(manifest.name, v3.name);
    assert.equal(manifest.files.length, 4);
    assert.equal(manifest.bundleSha256, v3.sha256);
    const f = manifest.files.find((x) => x.snapshot.endsWith('rules.dmn'));
    assert.equal(f.path, `${m.rootRel}/${f.snapshot}`);
    assert.equal(f.sha256, shaOf('<dmn n="3"/>'));
    assert.equal(f.bytes, Buffer.byteLength('<dmn n="3"/>'));
    assert.equal(sb.run('audit').code, 0);
  });
}

test('approve refuses when a live model file drifted, lists it, and approves after new-version', () => {
  const m = modelSandbox('camunda');
  const { sb } = m;
  liveEdit(m, 1);
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  m.put(m.files.form, '{"edited":true}');
  m.put('extra.dmn', '<x/>');
  const res = sb.run('approve', '--stage', 'bpmn');
  assert.equal(res.code, 1);
  assert.match(res.out, /task\.form \(changed\)/);
  assert.match(res.out, /extra\.dmn \(not in the saved version\)/);
  assert.match(res.out, /new-version --stage bpmn/);
  assert.equal(sb.state().stages.bpmn.status, 'pending_approval');
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  assert.equal(sb.run('approve', '--stage', 'bpmn', '--approved-by', 'Ana').code, 0);
  const entry = sb.state().stages.bpmn.versions[1];
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.project, entry.manifest), 'utf-8')).approvedBy, 'Ana');
  const audit = JSON.parse(sb.run('audit', '--json').out);
  assert.equal(audit.chainIntact, true);
  assert.equal(audit.entries.filter((e) => e.event === 'approve').pop().sha256, entry.sha256);
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0, 'the approved bundle still matches the live files');
});

test('the legacy single --file form still validates the BPMN, still snapshots every model, and refuses bundles and several files', () => {
  const m = modelSandbox('camunda');
  const { sb } = m;
  liveEdit(m, 1);
  const main = path.join(m.root, m.files.main);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', main, '--file', main).out, /takes exactly one --file/);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--bundle', m.root).out, /saves every model file by itself/);
  assert.match(sb.run('new-version', '--stage', 'bpmn', '--file', sb.write('notes.md')).out, /accepts only a deployable \.bpmn/);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', main).code, 0);
  assert.equal(sb.state().stages.bpmn.versions[0].fileCount, 4);
  assert.match(sb.state().stages.bpmn.versions[0].mainFile, /versions\/bpmn\/v1\/p\.bpmn$/);
});

test('a model stage with no model files refuses instead of saving nothing', () => {
  const m = modelSandbox('camunda7');
  const res = m.sb.run('new-version', '--stage', 'bpmn');
  assert.equal(res.code, 1);
  assert.match(res.out, /No model files found under backend\/src\/main\/resources/);
});

test('show lists the files of a version, as text and as JSON', () => {
  const m = modelSandbox('camunda');
  const { sb } = m;
  liveEdit(m, 1);
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  liveEdit(m, 2);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--note', 'second').code, 0);
  const d = JSON.parse(sb.run('show', '--stage', 'bpmn', '--version', '1', '--json').out);
  assert.equal(d.version, 1);
  assert.equal(d.partial, false);
  assert.equal(d.intact, true);
  assert.equal(d.fileCount, 4);
  assert.equal(d.status, 'superseded');
  assert.deepEqual(d.files.map((f) => f.snapshot), ['child.bpmn', 'p.bpmn', 'rules.dmn', 'task.form']);
  assert.equal(d.files.find((f) => f.snapshot === 'task.form').sha256, shaOf('{"n":1}'));
  const current = JSON.parse(sb.run('show', '--stage', 'bpmn', '--json').out);
  assert.equal(current.version, 2);
  assert.equal(current.note, 'second');
  assert.match(sb.run('show', '--stage', 'bpmn', '--version', '1').out, /p\.bpmn/);
  assert.match(sb.run('show', '--stage', 'bpmn', '--version', '9').out, /not found/);
  // A tampered snapshot is reported, not hidden.
  fs.writeFileSync(path.join(sb.project, 'versions', 'bpmn', 'v1', 'task.form'), 'tampered');
  assert.equal(JSON.parse(sb.run('show', '--stage', 'bpmn', '--version', '1', '--json').out).intact, false);
});

// A version saved by the engine before per-version folders: one file under .agents/artifacts, a recorded hash, no versions/ folder.
function legacyModelProject() {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name).code, 0);
  approveDoc(sb, 'implementation-plan');
  const slug = sb.state().projectSlug;
  const rel = `.agents/artifacts/bpmn/${slug}-bpmn-v1.bpmn`;
  const abs = path.join(sb.project, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, BPMN);
  const statePath = path.join(sb.project, '.agents', 'generation-state.json');
  const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  st.stages.bpmn.versions.push({ version: 1, path: rel, createdAt: '2026-01-01T00:00:00.000Z', status: 'approved', approvedAt: '2026-01-02T00:00:00.000Z', approvedBy: 'Ana', note: null, sha256: shaOf(BPMN) });
  st.stages.bpmn.currentVersion = 1;
  st.stages.bpmn.status = 'approved';
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
  return { sb, rel, abs, statePath, slug };
}

test('a legacy single-file version is shown as partial, never invented, and its state is untouched', () => {
  const { sb, rel, statePath } = legacyModelProject();
  const before = fs.readFileSync(statePath, 'utf-8');
  const d = JSON.parse(sb.run('show', '--stage', 'bpmn', '--version', '1', '--json').out);
  assert.equal(d.partial, true);
  assert.match(d.partialNote, /only the main process was saved/);
  assert.equal(d.fileCount, 1);
  assert.equal(d.files[0].path, rel);
  assert.equal(d.intact, true);
  assert.equal(fs.readFileSync(statePath, 'utf-8'), before);
  // A plan document is one file by design, not a partial model.
  assert.equal(JSON.parse(sb.run('show', '--stage', 'implementation-plan', '--json').out).partial, false);
});

test('rollback restores the live models of that version as a new version, keeps what it replaced, and still works for legacy files', () => {
  const m = modelSandbox('camunda');
  const { sb } = m;
  liveEdit(m, 1);
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  liveEdit(m, 2);
  m.put('added.dmn', '<added/>');
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  assert.equal(sb.run('rollback', '--stage', 'bpmn', '--version', '1').code, 0);
  const v3 = sb.state().stages.bpmn.versions[2];
  assert.equal(v3.version, 3);
  assert.equal(v3.path, 'versions/bpmn/v3');
  assert.equal(v3.note, 'rollback of v1');
  assert.equal(v3.fileCount, 4);
  assert.equal(fs.readFileSync(path.join(m.root, 'rules.dmn'), 'utf-8'), '<dmn n="1"/>');
  assert.equal(fs.existsSync(path.join(m.root, 'added.dmn')), false);
  const backups = fs.readdirSync(path.join(sb.project, '.agents', 'backups'));
  assert.equal(backups.some((b) => b.startsWith('rollback-bpmn-v3-')), true);
  assert.equal(fs.readFileSync(path.join(sb.project, 'versions', 'bpmn', 'v2', 'added.dmn'), 'utf-8'), '<added/>');
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  assert.equal(sb.run('audit').code, 0);
  // Legacy single file.
  const l = legacyModelProject();
  assert.equal(l.sb.run('rollback', '--stage', 'bpmn', '--version', '1').code, 0);
  const lv = l.sb.state().stages.bpmn.versions[1];
  assert.equal(lv.path, `.agents/artifacts/bpmn/${l.slug}-bpmn-v2.bpmn`);
  assert.equal(fs.readFileSync(path.join(l.sb.project, lv.path), 'utf-8'), BPMN);
});

test('kogito models live in backend/src/main/resources; with none yet the single --file is still accepted', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'kogito', '--name', sb.name, '--runtime', 'quarkus').code, 0);
  approveDoc(sb, 'implementation-plan');
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', sb.write('bpmn.md')).code, 0);
  assert.equal(sb.state().stages.bpmn.versions[0].kind, undefined);
  const dir = path.join(sb.project, 'backend', 'src', 'main', 'resources', 'org', 'x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'flow.bpmn'), '<a/>');
  fs.writeFileSync(path.join(dir, 'rules.dmn'), '<b/>');
  fs.writeFileSync(path.join(dir, '..', '..', 'application.properties'), 'a=b');
  assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
  const v = sb.state().stages.bpmn.versions[1];
  assert.equal(v.fileCount, 2, 'only model files, not application.properties');
  assert.equal(fs.existsSync(path.join(sb.project, v.path, 'org', 'x', 'flow.bpmn')), true);
});

test('temporal has no model stage: the workflow spec stays one document', () => {
  assert.equal(ENGINES.temporal.models, undefined);
});

test('convert-versions gives a legacy version a partial folder, verified and idempotent, without touching state or audit history', () => {
  const { sb, rel, statePath, slug } = legacyModelProject();
  const before = fs.readFileSync(statePath, 'utf-8');
  const auditBefore = JSON.parse(sb.run('audit', '--json').out).entries;
  const dry = sb.run('convert-versions', '--dry-run');
  assert.equal(dry.code, 0);
  assert.match(dry.out, /bpmn v1: would convert/);
  assert.equal(fs.existsSync(path.join(sb.project, 'versions')), false);
  assert.equal(fs.existsSync(path.join(sb.project, '.agents', 'backups')), false);
  assert.equal(JSON.parse(sb.run('audit', '--json').out).entries.length, auditBefore.length);

  const res = sb.run('convert-versions', '--approved-by', 'Ana');
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /bpmn v1: converted/);
  assert.equal(fs.readFileSync(statePath, 'utf-8'), before, 'the recorded state is not rewritten');
  const backups = fs.readdirSync(path.join(sb.project, '.agents', 'backups'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(sb.project, '.agents', 'backups', backups[0]), 'utf-8'), before);
  const dir = path.join(sb.project, 'versions', 'bpmn', 'v1');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf-8'));
  assert.equal(m.partial, true);
  assert.equal(m.note, 'Converted from a version saved before per-version snapshots existed: only the main process was saved.');
  assert.equal(m.name, `${slug}-bpmn-v1`);
  assert.equal(m.files.length, 1);
  assert.equal(m.files[0].sha256, shaOf(BPMN));
  assert.equal(m.files[0].path, `resources/${slug}-bpmn-v1.bpmn`);
  assert.equal(m.approvedBy, 'Ana');
  assert.equal(m.convertedFrom, rel);
  assert.equal(fs.readFileSync(path.join(dir, m.files[0].snapshot), 'utf-8'), BPMN);
  assert.equal(fs.existsSync(path.join(sb.project, 'resources')), false, 'the live files are never snapshotted');
  const audit = JSON.parse(sb.run('audit', '--json').out);
  assert.equal(audit.chainIntact, true);
  assert.equal(audit.entries.length, auditBefore.length + 1);
  assert.deepEqual(audit.entries.slice(0, auditBefore.length), auditBefore);
  const last = audit.entries[audit.entries.length - 1];
  assert.equal(last.event, 'convert-versions');
  assert.deepEqual(last.converted, [{ stage: 'bpmn', version: 1, kind: 'model-folder' }]);
  // show now reads the folder and says partial.
  const shown = JSON.parse(sb.run('show', '--stage', 'bpmn', '--version', '1', '--json').out);
  assert.equal(shown.partial, true);
  assert.equal(shown.intact, true);
  // Second run: nothing to do, no second backup, no second audit line.
  const again = sb.run('convert-versions');
  assert.equal(again.code, 0);
  assert.match(again.out, /bpmn v1: skipped/);
  assert.equal(fs.readdirSync(path.join(sb.project, '.agents', 'backups')).length, 1);
  assert.equal(JSON.parse(sb.run('audit', '--json').out).entries.length, auditBefore.length + 1);
});

test('convert-versions refuses a snapshot whose hash is not the recorded one and leaves a version with no snapshot file alone', () => {
  const { sb, abs, statePath } = legacyModelProject();
  const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  st.stages.bpmn.versions.push({ version: 2, path: '.agents/artifacts/bpmn/gone-bpmn-v2.bpmn', createdAt: 'x', status: 'superseded', sha256: shaOf('gone') });
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
  fs.writeFileSync(abs, BPMN + '<!--edited-->');
  const res = sb.run('convert-versions');
  assert.equal(res.code, 1);
  assert.match(res.out, /bpmn v1: refused \(the saved file's sha256 .* is not the recorded/);
  assert.match(res.out, /bpmn v2: skipped \(no snapshot file was saved for this version\)/);
  assert.equal(fs.existsSync(path.join(sb.project, 'versions')), false);
  assert.equal(fs.existsSync(path.join(sb.project, '.agents', 'backups')), false);
});

test('convert-versions refuses a legacy state file like every other command', () => {
  const sb = sandbox();
  const dir = path.join(sb.project, '.agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'generation-state.json'), JSON.stringify({ engine: 'camunda', projectSlug: 'x', stages: {} }));
  const res = sb.run('convert-versions');
  assert.equal(res.code, 1);
  assert.match(res.out, /legacy state file/);
});

test('without --file every .bpmn that would be saved is validated; a fenced one refuses the whole version', () => {
  const m = modelSandbox('camunda');
  liveEdit(m, 1);
  m.put('bad.bpmn', '```xml\n<x/>\n```');
  const res = m.sb.run('new-version', '--stage', 'bpmn');
  assert.equal(res.code, 1);
  assert.match(res.out, /Markdown\/fenced/);
  assert.equal(fs.existsSync(path.join(m.sb.project, 'versions')), false);
});


// ---- the docs/<slug>-<stage>-vN.md copy of plan and design documents ----

test('every document version gets docs/<slug>-<stage>-vN.md from the engine, and show lists the snapshot and the docs copy', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  const slug = sb.state().projectSlug;
  for (const n of [1, 2, 3]) {
    assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write(`draft${n}.md`, `plan text ${n}\n`)).code, 0);
    assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v${n}.md`), 'utf-8'), `plan text ${n}\n`);
    assert.equal(fs.readFileSync(path.join(sb.project, '.agents', 'artifacts', 'implementation-plan', `${slug}-implementation-plan-v${n}.md`), 'utf-8'), `plan text ${n}\n`);
  }
  assert.equal(sb.state().stages['implementation-plan'].versions[2].docs, `docs/${slug}-implementation-plan-v3.md`);
  const d = JSON.parse(sb.run('show', '--stage', 'implementation-plan', '--version', '2', '--json').out);
  assert.deepEqual(d.files.map((f) => f.role), ['snapshot', 'docs']);
  assert.equal(d.docs.exists, true);
  assert.equal(d.docs.matches, true);
  assert.equal(d.partial, false);
  assert.equal(sb.run('audit').code, 0);
});

test('status warns about a second docs copy of a stage document, with the same bytes, and only then', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  const slug = sb.state().projectSlug;
  const stray = path.join(sb.project, 'docs', `${slug}-pega-implementation-plan-v1.md`);
  // the agent wrote its own name first, the engine then made docs/<slug>-implementation-plan-v1.md
  fs.mkdirSync(path.dirname(stray), { recursive: true });
  fs.writeFileSync(stray, 'plan text\n');
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', stray).code, 0);
  const json = JSON.parse(sb.run('status', '--json').out);
  assert.equal(json.warnings.length, 1);
  assert.match(json.warnings[0], /duplicate copy of the stage document/);
  assert.match(json.warnings[0], new RegExp(`${slug}-pega-implementation-plan-v1\\.md`));
  assert.match(sb.run('status').out, /WARNING: .*duplicate copy of the stage document/);
  // different text is not a duplicate; neither is a clean project
  fs.writeFileSync(stray, 'something else\n');
  assert.equal(JSON.parse(sb.run('status', '--json').out).warnings, undefined);
  fs.rmSync(stray);
  assert.equal(JSON.parse(sb.run('status', '--json').out).warnings, undefined);
  assert.doesNotMatch(sb.run('status').out, /WARNING/);
});

test('a document file registered in place is registered by its own version, and an existing different docs file is never overwritten', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  const slug = sb.state().projectSlug;
  const v1 = sb.write(`${slug}/docs/${slug}-implementation-plan-v1.md`, 'one\n');
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', v1).code, 0);
  // Editing v1 in place and registering it as the next version is how v1 used to end up holding later text.
  fs.writeFileSync(v1, 'two\n');
  const res = sb.run('new-version', '--stage', 'implementation-plan', '--file', v1);
  assert.equal(res.code, 1);
  assert.match(res.out, /document of version 1, not of the new version 2/);
  assert.equal(sb.state().stages['implementation-plan'].versions.length, 1);
  // A different file already sitting at the target of the next version is refused, nothing written.
  fs.writeFileSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v2.md`), 'someone else\n');
  const clash = sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('next.md', 'three\n'));
  assert.equal(clash.code, 1);
  assert.match(clash.out, /already exists with different content; it is not overwritten/);
  assert.equal(sb.state().stages['implementation-plan'].versions.length, 1);
  assert.equal(fs.existsSync(path.join(sb.project, '.agents', 'artifacts', 'implementation-plan', `${slug}-implementation-plan-v2.md`)), false);
  // Registering that very file works, and does not copy it onto itself.
  fs.writeFileSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v2.md`), 'two\n');
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', path.join(sb.project, 'docs', `${slug}-implementation-plan-v2.md`)).code, 0);
});

test('rollback of a document also writes the docs copy of the new version', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  const slug = sb.state().projectSlug;
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('a.md', 'a\n')).code, 0);
  assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('b.md', 'b\n')).code, 0);
  assert.equal(sb.run('rollback', '--stage', 'implementation-plan', '--version', '1').code, 0);
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v3.md`), 'utf-8'), 'a\n');
});

// A real project as the old pipeline left it: the agent edited docs/..-v1.md in place, so the engine saved v1..v3 only in .agents/artifacts.
function legacyDocProject(stageHash = true) {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda', '--name', sb.name).code, 0);
  const slug = sb.state().projectSlug;
  const statePath = path.join(sb.project, '.agents', 'generation-state.json');
  const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  const stage = 'implementation-plan';
  for (const n of [1, 2, 3]) {
    const rel = `.agents/artifacts/${stage}/${slug}-${stage}-v${n}.md`;
    fs.mkdirSync(path.join(sb.project, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(sb.project, rel), `text ${n}\n`);
    st.stages[stage].versions.push({ version: n, path: rel, createdAt: '2026-01-01T00:00:00.000Z', status: n === 3 ? 'approved' : 'superseded', note: null, ...(stageHash ? { sha256: shaOf(`text ${n}\n`) } : {}) });
  }
  st.stages[stage].currentVersion = 3;
  st.stages[stage].status = 'approved';
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
  // docs/ holds only v1, with the latest text (edited in place).
  fs.mkdirSync(path.join(sb.project, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v1.md`), 'text 3\n');
  return { sb, slug, statePath, stage };
}

test('convert-versions creates the missing docs copies from verified snapshots, reports an edited v1 without overwriting it, and is idempotent', () => {
  const { sb, slug, statePath, stage } = legacyDocProject();
  const before = fs.readFileSync(statePath, 'utf-8');
  const auditBefore = JSON.parse(sb.run('audit', '--json').out).entries;
  const dry = sb.run('convert-versions', '--dry-run');
  assert.equal(dry.code, 0);
  assert.match(dry.out, /implementation-plan v2: would convert/);
  assert.equal(fs.existsSync(path.join(sb.project, 'docs', `${slug}-${stage}-v2.md`)), false);
  assert.equal(fs.existsSync(path.join(sb.project, '.agents', 'backups')), false);
  const res = sb.run('convert-versions');
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /implementation-plan v1: refused \(.*exists with different content/);
  assert.match(res.out, /implementation-plan v2: converted/);
  assert.match(res.out, /implementation-plan v3: converted/);
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v1.md`), 'utf-8'), 'text 3\n', 'an existing different file is never overwritten');
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v2.md`), 'utf-8'), 'text 2\n');
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v3.md`), 'utf-8'), 'text 3\n');
  assert.equal(fs.readFileSync(statePath, 'utf-8'), before);
  assert.equal(fs.readdirSync(path.join(sb.project, '.agents', 'backups')).length, 1);
  const audit = JSON.parse(sb.run('audit', '--json').out);
  assert.equal(audit.chainIntact, true);
  assert.deepEqual(audit.entries.slice(0, auditBefore.length), auditBefore);
  assert.deepEqual(audit.entries[audit.entries.length - 1].converted.map((c) => `${c.stage}:${c.version}:${c.kind}`), ['implementation-plan:2:docs-copy', 'implementation-plan:3:docs-copy']);
  const shown = JSON.parse(sb.run('show', '--stage', stage, '--version', '1', '--json').out);
  assert.equal(shown.docs.exists, true);
  assert.equal(shown.docs.matches, false, 'show says that docs v1 is not the text of version 1');
  const again = sb.run('convert-versions');
  assert.match(again.out, /implementation-plan v2: skipped/);
  assert.equal(fs.readdirSync(path.join(sb.project, '.agents', 'backups')).length, 1);
  assert.equal(JSON.parse(sb.run('audit', '--json').out).entries.length, audit.entries.length);
});

test('convert-versions refuses a document snapshot that no longer matches its recorded hash', () => {
  const { sb, slug, stage } = legacyDocProject();
  fs.writeFileSync(path.join(sb.project, '.agents', 'artifacts', stage, `${slug}-${stage}-v2.md`), 'tampered\n');
  const res = sb.run('convert-versions');
  assert.equal(res.code, 1);
  assert.match(res.out, /implementation-plan v2: refused \(the saved file's sha256/);
  assert.equal(fs.existsSync(path.join(sb.project, 'docs', `${slug}-${stage}-v2.md`)), false, 'nothing is written for the refused version');
  // The intact v3 is still converted (and backed up first): each version stands on its own hash.
  assert.match(res.out, /implementation-plan v3: converted/);
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v3.md`), 'utf-8'), 'text 3\n');
  // When every convertible version is refused nothing at all is written, not even a backup.
  const all = legacyDocProject();
  for (const n of [2, 3]) fs.writeFileSync(path.join(all.sb.project, '.agents', 'artifacts', all.stage, `${all.slug}-${all.stage}-v${n}.md`), 'tampered\n');
  assert.equal(all.sb.run('convert-versions').code, 1);
  assert.equal(fs.existsSync(path.join(all.sb.project, '.agents', 'backups')), false);
  assert.equal(fs.existsSync(path.join(all.sb.project, 'docs', `${all.slug}-${all.stage}-v3.md`)), false);
});

test('a version with no recorded hash is refused unless --accept-unrecorded-hash, which records that it was not verified', () => {
  const { sb, slug, stage } = legacyDocProject(false);
  const refused = sb.run('convert-versions');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /records no sha256.*--accept-unrecorded-hash/);
  assert.equal(fs.existsSync(path.join(sb.project, 'docs', `${slug}-${stage}-v2.md`)), false);
  const ok = sb.run('convert-versions', '--accept-unrecorded-hash');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /v2: converted .*not verified/);
  assert.equal(fs.readFileSync(path.join(sb.project, 'docs', `${slug}-${stage}-v2.md`), 'utf-8'), 'text 2\n');
  assert.equal(JSON.parse(sb.run('audit', '--json').out).entries.pop().converted[0].hashVerified, false);
  // A model version without a recorded hash: partial, sha256Recorded false.
  const m = legacyModelProject();
  const st = JSON.parse(fs.readFileSync(m.statePath, 'utf-8'));
  delete st.stages.bpmn.versions[0].sha256;
  fs.writeFileSync(m.statePath, JSON.stringify(st, null, 2));
  assert.equal(m.sb.run('convert-versions').code, 1);
  assert.equal(m.sb.run('convert-versions', '--accept-unrecorded-hash').code, 0);
  const mf = JSON.parse(fs.readFileSync(path.join(m.sb.project, 'versions', 'bpmn', 'v1', 'MANIFEST.json'), 'utf-8'));
  assert.equal(mf.partial, true);
  assert.equal(mf.sha256Recorded, false);
  assert.equal(mf.files[0].sha256, shaOf(BPMN));
  assert.match(mf.hashNote, /could not be verified against the state/);
});

test('convert-versions on a project with no saved versions says so', () => {
  const sb = sandbox();
  assert.equal(sb.run('init', '--engine', 'camunda7', '--name', sb.name, '--engine-version', '7.24.0').code, 0);
  const res = sb.run('convert-versions');
  assert.equal(res.code, 0);
  assert.match(res.out, /no saved versions yet/);
  assert.doesNotMatch(res.out, /no model stages/);
});

test('engines declare the facts Studio reads: bootstrap, builtOn and versionShape', () => {
  const pick = (k) => Object.fromEntries(Object.keys(ENGINES).map((id) => [id, ENGINES[id][k]]));
  assert.deepEqual(pick('bootstrap'), { camunda: true, migration: undefined, temporal: true, kogito: undefined, 'pega-camunda8': false, camunda7: true, 'pega-camunda7': undefined });
  assert.deepEqual(pick('builtOn'), { camunda: undefined, migration: undefined, temporal: undefined, kogito: undefined, 'pega-camunda8': 'camunda', camunda7: undefined, 'pega-camunda7': 'camunda7' });
  assert.deepEqual(pick('versionShape'), { camunda: 'minor', migration: 'minor', temporal: undefined, kogito: undefined, 'pega-camunda8': 'minor', camunda7: 'full', 'pega-camunda7': 'full' });
  for (const id of Object.keys(ENGINES)) {
    if (ENGINES[id].builtOn) assert.ok(ENGINES[ENGINES[id].builtOn], `${id} is built on a registered engine`);
    if (ENGINES[id].versions) assert.ok(ENGINES[id].versionShape, `${id} has versions, so it states their shape`);
  }
});

// ---- impact-based staleness: a model change marks stale only the stages that consumed something that changed ----

const MC = require('./model-contract.js');

function modelXml({ label = 'Send mail', doc = 'first', jobType = 'send-mail', target = 'mailTo', assignee = 'clerk', x = 100, formId = 'review-form' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d" targetNamespace="http://bpmn.io/schema/bpmn" exporter="Camunda Modeler" exporterVersion="${x}">
  <bpmn:process id="orderProcess" name="${label} process" isExecutable="true">
    <bpmn:documentation>${doc}</bpmn:documentation>
    <bpmn:startEvent id="s" name="${label} start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" name="${label} go" sourceRef="s" targetRef="t"/>
    <bpmn:serviceTask id="t" name="${label}">
      <bpmn:extensionElements>
        <zeebe:taskDefinition type="${jobType}" retries="3"/>
        <zeebe:ioMapping><zeebe:input source="=orderId" target="${target}"/></zeebe:ioMapping>
      </bpmn:extensionElements>
    </bpmn:serviceTask>
    <bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="u"/>
    <bpmn:userTask id="u" name="${label} review">
      <bpmn:extensionElements><zeebe:formDefinition formId="${formId}"/><zeebe:assignmentDefinition assignee="${assignee}"/></bpmn:extensionElements>
    </bpmn:userTask>
    <bpmn:sequenceFlow id="f3" sourceRef="u" targetRef="e"/>
    <bpmn:endEvent id="e"/>
  </bpmn:process>
  <bpmndi:BPMNDiagram id="di"><bpmndi:BPMNPlane id="pl" bpmnElement="orderProcess"><bpmndi:BPMNShape id="sh" bpmnElement="s"><dc:Bounds x="${x}" y="${x}" width="36" height="36"/></bpmndi:BPMNShape></bpmndi:BPMNPlane></bpmndi:BPMNDiagram>
</bpmn:definitions>`;
}

// Every stage of a camunda build is approved or complete (security is not run: its gate needs a scan), built on the given model.
function reachBuilt(sb, xml = modelXml(), engine = 'camunda', modelPath = ['resources', 'p.bpmn']) {
  if (engine === 'camunda') init(sb, 'camunda'); else c7Init(sb, engine, '--engine-version', '7.24.0');
  approveDoc(sb, 'implementation-plan');
  const file = path.join(sb.project, ...modelPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, xml);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  approveDoc(sb, 'backend-plan');
  for (const s of ['backend-implementation']) { assert.equal(sb.run('start', '--stage', s).code, 0); assert.equal(sb.run('complete', '--stage', s).code, 0); }
  approveDoc(sb, 'db-design');
  for (const s of ['db-implementation', 'frontend-ui']) { assert.equal(sb.run('start', '--stage', s).code, 0); assert.equal(sb.run('complete', '--stage', s).code, 0); }
  return file;
}
const statusOf = (sb) => Object.fromEntries(Object.entries(sb.state().stages).map(([id, s]) => [id, s.status]));
const GOOD = { 'backend-plan': 'approved', 'backend-implementation': 'complete', 'db-design': 'approved', 'db-implementation': 'complete', 'frontend-ui': 'complete' };
const ALL_STALE = Object.fromEntries(Object.keys(GOOD).map((i) => [i, 'stale']));
const only = (sb, ids) => Object.fromEntries(ids.map((i) => [i, statusOf(sb)[i]]));
const lastCascade = (sb) => JSON.parse(sb.runStrict('audit', '--json').out).entries.filter((e) => e.event === 'stale-cascade').at(-1);
function changeModel(sb, file, xml) {
  fs.writeFileSync(file, xml);
  const r = sb.run('new-version', '--stage', 'bpmn', '--file', file);
  assert.equal(r.code, 0, r.out);
}

test('a stage records the model version and contract hash it was built on', () => {
  const sb = sandbox(); reachBuilt(sb);
  for (const id of Object.keys(GOOD)) {
    const c = sb.state().stages[id].consumes;
    assert.equal(c.stage, 'bpmn', id);
    assert.equal(c.version, 1, id);
    assert.match(c.contractSha256, /^[0-9a-f]{64}$/, id);
  }
  assert.equal(sb.state().stages.bpmn.consumes, undefined);
  assert.equal(sb.state().schemaVersion, CURRENT_SCHEMA_VERSION);
});

test('a label, documentation, diagram and exporter change marks nothing stale, and the cascade is audited', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ label: 'Mail the customer', doc: 'second', x: 250 }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), GOOD);
  assert.equal(sb.state().stages.bpmn.status, 'pending_approval');
  const e = lastCascade(sb);
  assert.deepEqual(e.staleStages, []);
  assert.deepEqual(e.keptStages.slice().sort(), Object.keys(GOOD).sort());
  assert.equal(e.mode, 'impact');
  assert.equal(sb.state().stages['backend-plan'].consumes.version, 2);
  assert.equal(sb.runStrict('audit').code, 0);
});

test('a job type rename marks the backend plan and workers stale, not the database or the screens', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ jobType: 'mail-customer' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'backend-plan': 'stale', 'backend-implementation': 'stale' });
  const reason = sb.state().stages['backend-implementation'].staleReason;
  assert.match(reason, /\+job:mail-customer/);
  assert.match(reason, /-job:send-mail/);
  const e = lastCascade(sb);
  assert.deepEqual(e.staleStages, ['backend-plan', 'backend-implementation']);
  assert.deepEqual(e.keptStages, ['db-design', 'db-implementation', 'frontend-ui']);
  assert.deepEqual(e.changedItems.jobs, ['+job:mail-customer', '-job:send-mail']);
  assert.equal(sb.run('approve', '--stage', 'backend-plan').code, 1);
});

test('a variable rename marks every stage that consumes variables stale', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ target: 'recipient' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), ALL_STALE);
  assert.match(sb.state().stages['db-design'].staleReason, /var:recipient/);
});

test('a user task assignment change marks the screens and backend stale, not the database', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ assignee: 'manager' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'backend-plan': 'stale', 'backend-implementation': 'stale', 'frontend-ui': 'stale' });
});

test('a new form id marks the screens and backend stale, not the database', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ formId: 'review-form-v2' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'backend-plan': 'stale', 'backend-implementation': 'stale', 'frontend-ui': 'stale' });
});

test('a changed model that cannot be parsed falls back to stale-all and says why', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml().replace('</bpmn:process>', ''));
  assert.deepEqual(only(sb, Object.keys(GOOD)), ALL_STALE);
  assert.match(sb.state().stages['frontend-ui'].staleReason, /could not be compared/);
  const e = lastCascade(sb);
  assert.equal(e.mode, 'all');
  assert.equal(e.fallback.length, 5);
});

test('an old state without contract records falls back to stale-all, even for a label-only change', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  const st = sb.state();
  for (const s of Object.values(st.stages)) delete s.consumes;
  fs.writeFileSync(stateFile(sb), JSON.stringify(st, null, 2));
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), ALL_STALE);
  assert.match(sb.state().stages['backend-plan'].staleReason, /no record of the model contract/);
  assert.equal(lastCascade(sb).mode, 'all');
});

test('one stage without a record is stale while the others keep their status (mixed)', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  const st = sb.state();
  delete st.stages['frontend-ui'].consumes;
  fs.writeFileSync(stateFile(sb), JSON.stringify(st, null, 2));
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'frontend-ui': 'stale' });
  assert.equal(lastCascade(sb).mode, 'mixed');
});

test('a recorded contract that does not match its saved version is never trusted', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  const st = sb.state();
  st.stages['db-design'].consumes.contractSha256 = '0'.repeat(64);
  fs.writeFileSync(stateFile(sb), JSON.stringify(st, null, 2));
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.equal(statusOf(sb)['db-design'], 'stale');
  assert.match(sb.state().stages['db-design'].staleReason, /does not match saved model version/);
  assert.equal(statusOf(sb)['backend-plan'], 'approved');
});

test('a snapshot that was edited after it was saved is never trusted', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  fs.appendFileSync(path.join(sb.project, 'versions', 'bpmn', 'v1', 'p.bpmn'), '\n<!-- edited -->');
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), ALL_STALE);
});

test('a stage built on an older model version is compared from that version, across several changes', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  changeModel(sb, file, modelXml({ label: 'Renamed', jobType: 'mail-customer' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'backend-plan': 'stale', 'backend-implementation': 'stale' });
});

test('a regenerated stage records the new contract, so the next label change leaves it alone', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ jobType: 'mail-customer' }));
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  approveDoc(sb, 'backend-plan');
  assert.equal(sb.state().stages['backend-plan'].consumes.version, 2);
  changeModel(sb, file, modelXml({ jobType: 'mail-customer', label: 'Again' }));
  assert.equal(statusOf(sb)['backend-plan'], 'approved');
});

test('rolling back the model compares contracts too: label-only history leaves the stages alone', () => {
  const sb = sandbox(); const file = reachBuilt(sb);
  changeModel(sb, file, modelXml({ label: 'Renamed' }));
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  assert.equal(sb.run('rollback', '--stage', 'bpmn', '--version', '1').code, 0);
  assert.deepEqual(only(sb, Object.keys(GOOD)), GOOD);
  assert.equal(lastCascade(sb).mode, 'impact');
});

test('a change of any other upstream stage still marks everything downstream stale', () => {
  const sb = sandbox(); reachBuilt(sb);
  sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan2.md'));
  assert.equal(statusOf(sb).bpmn, 'stale');
  assert.equal(statusOf(sb)['backend-plan'], 'stale');
  assert.equal(lastCascade(sb).mode, 'all');
});

test('a completed code stage that is revised still marks the later stages stale', () => {
  const sb = sandbox(); reachBuilt(sb);
  assert.equal(sb.run('record-revision', '--stage', 'backend-implementation', '--summary', 'fix').code, 0);
  assert.deepEqual(only(sb, ['db-design', 'frontend-ui']), { 'db-design': 'stale', 'frontend-ui': 'stale' });
});

test('camunda7 compares contracts the same way (topic rename stales the backend, a label does not)', () => {
  const sb = sandbox();
  const c7 = (o = {}) => `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d"><bpmn:process id="orderProcess" name="${o.label || 'Order'}" isExecutable="true"><bpmn:serviceTask id="t" name="${o.label || 'Send'}" camunda:type="external" camunda:topic="${o.topic || 'send-mail'}"><bpmn:extensionElements><camunda:inputOutput><camunda:inputParameter name="mailTo">\${orderId}</camunda:inputParameter></camunda:inputOutput></bpmn:extensionElements></bpmn:serviceTask></bpmn:process></bpmn:definitions>`;
  const file = reachBuilt(sb, c7(), 'camunda7', ['backend', 'src', 'main', 'resources', 'p.bpmn']);
  changeModel(sb, file, c7({ label: 'Mail' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), GOOD);
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  changeModel(sb, file, c7({ label: 'Mail', topic: 'mail-customer' }));
  assert.deepEqual(only(sb, Object.keys(GOOD)), { ...GOOD, 'backend-plan': 'stale', 'backend-implementation': 'stale' });
  assert.match(sb.state().stages['backend-plan'].staleReason, /job:topic:mail-customer/);
});

test('model contract: forms, decisions, messages and errors are read; unknown files and bad input are handled safely', () => {
  const dmn = (extra = '', label = 'Risk') => `<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="d" name="${label}"><decision id="risk" name="${label}"><decisionTable id="dt" hitPolicy="FIRST"><input id="i" label="${label} input"><inputExpression typeRef="number"><text>amount</text></inputExpression></input><output id="o" name="level" label="${label}" typeRef="string"/>${extra}</decisionTable></decision></definitions>`;
  const form = (label, key = 'amount') => JSON.stringify({ id: 'f1', type: 'default', components: [{ type: 'number', key, label }] });
  const bpmn = '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d"><bpmn:message id="m" name="order-placed"/><bpmn:error id="er" name="E" errorCode="E42"/><bpmn:process id="p"/></bpmn:definitions>';
  const c = (files) => MC.contractOf(files);
  const files = (o = {}) => [{ path: 'r/p.bpmn', text: o.bpmn || bpmn }, { path: 'r/risk.dmn', text: o.dmn || dmn() }, { path: 'r/f.form', text: o.form || form('Amount') }];
  const base = c(files());
  assert.ok('message:order-placed' in base.categories.messages);
  assert.ok('error:E42' in base.categories.errors);
  assert.ok('decision:risk' in base.categories.decisions);
  assert.ok('var:amount' in base.categories.variables && 'var:level' in base.categories.variables);
  assert.ok('formfield:f1:amount' in base.categories.forms);
  // labels are cosmetic
  assert.deepEqual(MC.diffContracts(base, c(files({ dmn: dmn('', 'Other name'), form: form('Different label') }))), {});
  // a rule, a field key, a message and an error code are not
  assert.ok(MC.diffContracts(base, c(files({ dmn: dmn('<rule id="r1"><inputEntry id="e1"><text>&gt; 5</text></inputEntry><outputEntry id="e2"><text>"high"</text></outputEntry></rule>') }))).structure);
  assert.ok(MC.diffContracts(base, c(files({ form: form('Amount', 'total') }))).forms);
  assert.ok(MC.diffContracts(base, c(files({ bpmn: bpmn.replace('order-placed', 'order-new') }))).messages);
  assert.ok(MC.diffContracts(base, c(files({ bpmn: bpmn.replace('E42', 'E43') }))).errors);
  // a file this module does not understand is an `other` item every stage consumes
  assert.equal(Object.keys(c([{ path: 'r/x.txt', text: 'hi' }]).categories.other).length, 1);
  // unreadable input throws instead of guessing
  assert.throws(() => c([{ path: 'r/p.bpmn', text: '<a><b></a>' }]));
  assert.throws(() => c([{ path: 'r/f.form', text: '{not json' }]));
  assert.throws(() => c([{ path: 'r/p.bpmn', text: '<?xml version="1.0"?><other/>' }]));
});

// ---- the Stage 2 scenario run: a failing report for exactly these model files blocks approval of the model ----

function registerModel(sb, xml = modelXml()) {
  init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  const file = path.join(sb.project, 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, xml);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(sb.project, 'versions', 'bpmn', 'v1', 'MANIFEST.json'), 'utf-8'));
  return Object.fromEntries(manifest.files.map((f) => [f.path, f.sha256]));
}
const writeScenarioReport = (sb, files, status, reason = 'x') =>
  fs.writeFileSync(path.join(sb.project, `${path.basename(sb.project)}-scenario-run-report.json`), JSON.stringify({ schema: 1, status, reason, files }));

test('a failing scenario run of exactly these model files blocks approval, and nothing is approved', () => {
  const sb = sandbox(); const files = registerModel(sb);
  writeScenarioReport(sb, files, 'fail', '1 of 2 executed scenario(s) failed');
  const r = sb.run('approve', '--stage', 'bpmn');
  assert.equal(r.code, 1);
  assert.match(r.out, /scenario run of these model files failed \(1 of 2 executed scenario\(s\) failed\)/);
  assert.equal(sb.state().stages.bpmn.status, 'pending_approval');
});

test('a passing scenario run is recorded on the approval; a not-run is printed plainly, never as a pass', () => {
  const sb = sandbox(); const files = registerModel(sb);
  writeScenarioReport(sb, files, 'not-run', 'Camunda 7 Run does not answer');
  const r = sb.run('approve', '--stage', 'bpmn');
  assert.equal(r.code, 0);
  assert.match(r.out, /NOT RUN \(Camunda 7 Run does not answer\)/);
  const e = JSON.parse(sb.runStrict('audit', '--json').out).entries.filter((x) => x.event === 'approve').at(-1);
  assert.equal(e.scenarioRun, 'not-run');
  const sb2 = sandbox('Second Project'); const files2 = registerModel(sb2);
  writeScenarioReport(sb2, files2, 'pass');
  assert.match(sb2.run('approve', '--stage', 'bpmn').out, /Scenario run for these model files: passed/);
});

test('a scenario report of other files does not block, and the approval says nothing was executed against these files', () => {
  const sb = sandbox(); const files = registerModel(sb);
  writeScenarioReport(sb, Object.fromEntries(Object.keys(files).map((k) => [k, '0'.repeat(64)])), 'fail');
  const r = sb.run('approve', '--stage', 'bpmn');
  assert.equal(r.code, 0);
  assert.match(r.out, /no report for exactly these files/);
  const e = JSON.parse(sb.runStrict('audit', '--json').out).entries.filter((x) => x.event === 'approve').at(-1);
  assert.equal(e.scenarioRun, 'none-for-this-version');
});

test('a project with no scenario report approves as before, with the absence recorded', () => {
  const sb = sandbox(); registerModel(sb);
  assert.equal(sb.run('approve', '--stage', 'bpmn').code, 0);
  const e = JSON.parse(sb.runStrict('audit', '--json').out).entries.filter((x) => x.event === 'approve').at(-1);
  assert.equal(e.scenarioRun, 'none-for-this-version');
});

// ---- prune-versions ----

function bpmnWithVersions(sb, count) {
  init(sb, 'camunda');
  approveDoc(sb, 'implementation-plan');
  const file = path.join(sb.project, 'resources', 'p.bpmn');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(file, BPMN.replace('id="p"', `id="p" name="rev${i}"`));
    assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
  }
}

const stateText = (sb) => fs.readFileSync(path.join(sb.project, '.agents', 'generation-state.json'), 'utf-8');
const auditText = (sb) => fs.readFileSync(path.join(sb.project, '.agents', 'audit-log.jsonl'), 'utf-8');

test('prune-versions: a dry run changes nothing', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 4);
  const before = stateText(sb);
  const auditBefore = auditText(sb);
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest');
  assert.equal(r.code, 0);
  assert.match(r.out, /Dry run/);
  assert.match(r.out, /v2, v3/);
  assert.equal(stateText(sb), before);
  assert.equal(auditText(sb), auditBefore);
  assert.ok(fs.existsSync(path.join(sb.project, 'versions', 'bpmn', 'v2')));
  assert.ok(!fs.existsSync(path.join(sb.project, '.agents', 'backups')));
});

test('prune-versions --yes keeps the first and the latest, backs up the rest and keeps the audit chain valid', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 4);
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--yes');
  assert.equal(r.code, 0);
  assert.match(r.out, /Kept v1 and v4, moved v2, v3 to /);
  const st = sb.state().stages.bpmn;
  assert.deepEqual(st.versions.map((v) => v.version), [1, 4]);
  assert.equal(st.currentVersion, 4);
  for (const n of [2, 3]) {
    assert.ok(!fs.existsSync(path.join(sb.project, 'versions', 'bpmn', `v${n}`)));
    const backups = fs.readdirSync(path.join(sb.project, '.agents', 'backups')).filter((d) => d.startsWith(`pruned-bpmn-v${n}-`));
    assert.equal(backups.length, 1);
    assert.ok(fs.existsSync(path.join(sb.project, '.agents', 'backups', backups[0], 'versions', 'bpmn', `v${n}`, 'MANIFEST.json')));
  }
  for (const n of [1, 4]) assert.ok(fs.existsSync(path.join(sb.project, 'versions', 'bpmn', `v${n}`, 'MANIFEST.json')));
  const audit = sb.run('audit');
  assert.equal(audit.code, 0);
  assert.match(audit.out, /chain: intact/);
  const events = auditText(sb).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const prune = events.filter((e) => e.event === 'prune-versions');
  assert.equal(prune.length, 1);
  assert.deepEqual(prune[0].removedVersions, [2, 3]);
  assert.deepEqual(prune[0].keptVersions, [1, 4]);
  // readers still work, and the next version never reuses a number
  assert.equal(sb.run('show', '--stage', 'bpmn').code, 0);
  assert.equal(sb.run('show', '--stage', 'bpmn', '--version', '1').code, 0);
  assert.equal(sb.run('status').code, 0);
  assert.equal(sb.run('check-gate', '--stage', 'backend-plan').code, 1);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', path.join(sb.project, 'resources', 'p.bpmn')).code, 0);
  assert.deepEqual(sb.state().stages.bpmn.versions.map((v) => v.version), [1, 4, 5]);
});

test('prune-versions is idempotent: the second run has nothing to remove and writes no audit line', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 3);
  sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--yes');
  const auditBefore = auditText(sb);
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--yes');
  assert.equal(r.code, 0);
  assert.match(r.out, /Nothing to remove/);
  assert.equal(auditText(sb), auditBefore);
});

test('prune-versions refuses when the approved version is a middle one, and changes nothing', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 3);
  const file = path.join(sb.project, 'resources', 'p.bpmn');
  // (A new version now supersedes an earlier approved one, so the middle version is approved AFTER the later ones exist.)
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', file).code, 0);
  assert.equal(sb.run('approve', '--stage', 'bpmn', '--version', '3').code, 0);
  assert.equal(sb.state().stages.bpmn.versions.find((v) => v.version === 3).status, 'approved');
  const before = stateText(sb);
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.out, /v3 of 'bpmn' is the approved version/);
  assert.equal(stateText(sb), before);
  assert.ok(fs.existsSync(path.join(sb.project, 'versions', 'bpmn', 'v3')));
});

test('prune-versions refuses an unknown stage, a code stage and any keep other than first,latest', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 3);
  assert.match(sb.run('prune-versions', '--stage', 'nope', '--keep', 'first,latest', '--yes').out, /Unknown stage/);
  assert.match(sb.run('prune-versions', '--stage', 'backend-implementation', '--keep', 'first,latest', '--yes').out, /code stage/);
  assert.match(sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'latest', '--yes').out, /--keep first,latest/);
  assert.match(sb.run('prune-versions', '--stage', 'bpmn', '--yes').out, /--keep first,latest/);
  assert.deepEqual(sb.state().stages.bpmn.versions.map((v) => v.version), [1, 2, 3]);
});

test('prune-versions moves the docs copy of a plan version too', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  for (const t of ['one', 'two', 'three']) sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write(`${t}.md`, t));
  const slug = sb.state().projectSlug;
  const mid = path.join(sb.project, 'docs', `${slug}-implementation-plan-v2.md`);
  assert.ok(fs.existsSync(mid));
  assert.equal(sb.run('prune-versions', '--stage', 'implementation-plan', '--keep', 'first,latest', '--yes').code, 0);
  assert.ok(!fs.existsSync(mid));
  assert.ok(fs.existsSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v3.md`)));
  const dir = fs.readdirSync(path.join(sb.project, '.agents', 'backups')).find((d) => d.startsWith('pruned-implementation-plan-v2-'));
  assert.ok(fs.existsSync(path.join(sb.project, '.agents', 'backups', dir, 'docs', `${slug}-implementation-plan-v2.md`)));
});

test('prune-versions --renumber: a dry run changes nothing', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 5);
  const before = stateText(sb);
  const auditBefore = auditText(sb);
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--renumber');
  assert.equal(r.code, 0);
  assert.match(r.out, /Dry run/);
  assert.match(r.out, /v5 becomes v2/);
  assert.equal(stateText(sb), before);
  assert.equal(auditText(sb), auditBefore);
  assert.ok(fs.existsSync(path.join(sb.project, 'versions', 'bpmn', 'v5')));
  assert.ok(!fs.existsSync(path.join(sb.project, 'versions', 'bpmn', 'v2', 'x')));
});

test('prune-versions --renumber makes the kept versions v1, v2; the renumbered one can be approved and the audit chain holds', () => {
  const sb = sandbox(); bpmnWithVersions(sb, 5);
  const slug = sb.state().projectSlug;
  const oldSha = sb.state().stages.bpmn.versions[4].sha256;
  const r = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--renumber', '--yes');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /v5 becomes v2/);
  const st = sb.state().stages.bpmn;
  assert.deepEqual(st.versions.map((v) => v.version), [1, 2]);
  assert.equal(st.currentVersion, 2);
  const v2 = st.versions[1];
  assert.equal(v2.status, 'pending_approval');
  assert.equal(v2.path, 'versions/bpmn/v2');
  assert.equal(v2.name, `${slug}-bpmn-v2`);
  assert.match(v2.manifest, /versions\/bpmn\/v2\/MANIFEST\.json$/);
  assert.match(v2.mainFile, /^versions\/bpmn\/v2\//);
  assert.equal(v2.sha256, oldSha, 'file bytes are unchanged, so the bundle hash is too');
  assert.ok(!fs.existsSync(path.join(sb.project, 'versions', 'bpmn', 'v5')));
  const manifest = JSON.parse(fs.readFileSync(path.join(sb.project, 'versions', 'bpmn', 'v2', 'MANIFEST.json'), 'utf-8'));
  assert.equal(manifest.version, 2);
  assert.equal(manifest.name, `${slug}-bpmn-v2`);
  // removed versions and the original of the renumbered one are kept in backups
  const backups = fs.readdirSync(path.join(sb.project, '.agents', 'backups'));
  for (const n of [2, 3, 4]) assert.ok(backups.some((d) => d.startsWith(`pruned-bpmn-v${n}-`)));
  assert.ok(backups.some((d) => d.startsWith('renumbered-bpmn-v5-')));
  // audit: one event naming both removals and the map; chain intact
  const audit = sb.run('audit');
  assert.equal(audit.code, 0);
  assert.match(audit.out, /chain: intact/);
  const ev = auditText(sb).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === 'prune-versions');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].removedVersions, [2, 3, 4]);
  assert.deepEqual(ev[0].renumbered, { v5: 'v2' });
  // readers and approval of the renumbered version
  assert.equal(sb.run('show', '--stage', 'bpmn', '--version', '2').code, 0);
  assert.match(sb.run('show', '--stage', 'bpmn', '--version', '2').out, /intact: true/);
  assert.equal(sb.run('status').code, 0);
  assert.equal(sb.run('approve', '--stage', 'bpmn', '--version', '2').code, 0);
  assert.equal(sb.state().stages.bpmn.versions[1].status, 'approved');
  assert.equal(sb.run('audit').code, 0);
  // idempotent
  const again = sb.run('prune-versions', '--stage', 'bpmn', '--keep', 'first,latest', '--renumber', '--yes');
  assert.match(again.out, /Nothing to remove/);
  // the next version continues after v2
  assert.equal(sb.run('new-version', '--stage', 'bpmn', '--file', path.join(sb.project, 'resources', 'p.bpmn')).code, 0);
  assert.deepEqual(sb.state().stages.bpmn.versions.map((v) => v.version), [1, 2, 3]);
});

test('prune-versions --renumber renames the docs copy of a plan and keeps its approval', () => {
  const sb = sandbox(); init(sb, 'camunda');
  finishInterview(sb, 'implementation-plan');
  for (const t of ['one', 'two', 'three', 'four']) sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write(`${t}.md`, t));
  const slug = sb.state().projectSlug;
  assert.equal(sb.run('prune-versions', '--stage', 'implementation-plan', '--keep', 'first,latest', '--renumber', '--yes').code, 0);
  const st = sb.state().stages['implementation-plan'];
  assert.deepEqual(st.versions.map((v) => v.version), [1, 2]);
  assert.equal(st.versions[1].docs, `docs/${slug}-implementation-plan-v2.md`);
  assert.equal(fs.readFileSync(path.join(sb.project, st.versions[1].docs), 'utf-8'), 'four');
  assert.equal(fs.readFileSync(path.join(sb.project, st.versions[1].path), 'utf-8'), 'four');
  assert.ok(!fs.existsSync(path.join(sb.project, 'docs', `${slug}-implementation-plan-v4.md`)));
  assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--version', '2').code, 0);
  assert.equal(sb.run('audit').code, 0);
});

test('the migration graph stage completes only when the inventory graph is consistent, and holds the assessment until it does', () => {
  const sb = sandbox(); init(sb, 'migration');
  assert.match(sb.run('check-gate', '--stage', 'assessment').out, /inventory-graph/);
  assert.notEqual(sb.run('check-gate', '--stage', 'assessment').code, 0);
  assert.equal(sb.run('start', '--stage', 'inventory-graph').code, 0);
  const refused = sb.run('complete', '--stage', 'inventory-graph');
  assert.notEqual(refused.code, 0, 'there is no inventory yet');
  assert.equal(sb.state().stages['inventory-graph'].status, 'in_progress');
  const slug = path.basename(sb.project);
  fs.mkdirSync(path.join(sb.project, 'migration'), { recursive: true });
  fs.writeFileSync(path.join(sb.project, 'migration', `${slug}-c7-inventory.json`), JSON.stringify({ nodes: [{ id: 'proc:P', type: 'process', processId: 'P' }], edges: [{ from: 'proc:P', to: 'el:missing', rel: 'next' }] }));
  assert.notEqual(sb.run('complete', '--stage', 'inventory-graph').code, 0, 'a dangling edge is not a trustworthy graph');
  fs.writeFileSync(path.join(sb.project, 'migration', `${slug}-c7-inventory.json`), JSON.stringify({ nodes: [{ id: 'proc:P', type: 'process', processId: 'P' }], edges: [] }));
  assert.equal(sb.run('complete', '--stage', 'inventory-graph').code, 0);
  assert.equal(sb.run('check-gate', '--stage', 'assessment').code, 0);
});

test('a migration started before the graph stage existed carries on, with the graph stage recorded as skipped', () => {
  const sb = sandbox(); init(sb, 'migration');
  const state = sb.state();
  delete state.stages['inventory-graph'];
  fs.writeFileSync(path.join(sb.project, '.agents', 'generation-state.json'), JSON.stringify(state));
  assert.equal(sb.run('check-gate', '--stage', 'assessment').code, 0, 'nothing waits for a stage that did not exist');
  const status = JSON.parse(sb.run('status', '--json').out);
  assert.match(JSON.stringify(status), /inventory-graph/);
  assert.equal(sb.run('check-gate', '--stage', 'assessment').code, 0);
});

// What Studio writes for a project: a signed attestation (see signed_chat.js verifyAttestation). The test plays Studio with the private key.
function attest(sb, privateKey, { slug = path.basename(sb.project), signedFrom = '2020-01-01T00:00:00.000Z', sign = true, engine = sb.state().engine } = {}) {
  const crypto = require('crypto');
  // Studio signs the engine too (round 4): it is read from the project's state, as Studio does when it writes the attestation.
  const sig = sign ? crypto.sign(null, Buffer.from(JSON.stringify(['orkest-attest-v3', slug, signedFrom, engine])), privateKey).toString('base64') : 'AAAA';
  fs.writeFileSync(path.join(sb.project, '.agents', 'studio-attestation.json'), JSON.stringify({ schema: 1, slug, signedFrom, engine, sig }));
}

test('once Studio publishes an approval key, only a Studio-signed approval opens the next stage', () => {
  const crypto = require('crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-home-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const brd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brd-'));
  const before = { home: process.env.ORKEST_STUDIO_HOME, key: process.env.ORKEST_APPROVAL_PRIVKEY, brd: process.env.BRD_DIR };
  process.env.ORKEST_STUDIO_HOME = home;
  process.env.BRD_DIR = brd;
  try {
    const sb = sandbox(); init(sb, 'camunda');
    // An interview with no questions needs the person's signed words (round 3).
    const said = 'No decision is open, the sources settle everything';
    fs.mkdirSync(path.join(brd, path.basename(sb.project)), { recursive: true });
    fs.writeFileSync(path.join(brd, path.basename(sb.project), '.studio-chat.jsonl'), JSON.stringify({ seq: 1, event: { type: 'message', id: 'm1', role: 'user', text: said, at: 'now' }, sig: crypto.sign(null, Buffer.from(JSON.stringify(['orkest-chat-v2', path.basename(sb.project), 1, said])), privateKey).toString('base64') }) + '\n');
    finishInterview(sb, 'implementation-plan', [], { noQuestionsQuote: said });
    assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
    delete process.env.ORKEST_APPROVAL_PRIVKEY;
    assert.match(sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Alice').out, /Studio/, 'an agent cannot approve by naming a person');
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1);
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Alice').code, 0);
    delete process.env.ORKEST_APPROVAL_PRIVKEY;
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
    // Editing the record (here: another approver) breaks the signature and closes the gate again.
    const file = path.join(sb.project, '.agents', 'generation-state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf-8'));
    st.stages['implementation-plan'].versions[0].approvedBy = 'Mallory';
    fs.writeFileSync(file, JSON.stringify(st));
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1);
    // Removing the public key does not switch the check off for a project Studio attested.
    st.stages['implementation-plan'].versions[0].approvedBy = 'Alice';
    fs.writeFileSync(file, JSON.stringify(st));
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0, 'the record is whole again');
    attest(sb, privateKey);
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
    fs.rmSync(path.join(home, 'approval-key.pub.pem'));
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1);
  } finally {
    for (const [k, v] of [['ORKEST_STUDIO_HOME', before.home], ['ORKEST_APPROVAL_PRIVKEY', before.key], ['BRD_DIR', before.brd]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// Signed chat: once Studio's key is in place, a plan's interview answers must quote words inside a message Studio signed.
function withStudioChat(fn) {
  const crypto = require('crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-home-'));
  const brd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brd-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const before = { home: process.env.ORKEST_STUDIO_HOME, brd: process.env.BRD_DIR };
  process.env.ORKEST_STUDIO_HOME = home;
  process.env.BRD_DIR = brd;
  const sb = sandbox(); init(sb, 'camunda');
  const slug = path.basename(sb.project);
  const say = (text, { sign = true, seq = 1 } = {}) => {
    fs.mkdirSync(path.join(brd, slug), { recursive: true });
    const item = { seq, event: { type: 'message', id: 'm' + seq, role: 'user', text, at: 'now' } };
    if (sign) item.sig = crypto.sign(null, Buffer.from(JSON.stringify(['orkest-chat-v2', slug, seq, text])), privateKey).toString('base64');
    fs.appendFileSync(path.join(brd, slug, '.studio-chat.jsonl'), JSON.stringify(item) + '\n');
  };
  const ask = (quote) => finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered', answer: 'SSO', quote }]);
  const plan = () => sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md'));
  try { fn({ sb, say, ask, plan, home, privateKey, brd, slug }); } finally {
    for (const [k, v] of [['ORKEST_STUDIO_HOME', before.home], ['BRD_DIR', before.brd]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('signed chat: an answer quoting a message Studio signed lets the plan register', () => {
  withStudioChat(({ say, ask, plan }) => {
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    const r = plan();
    assert.equal(r.code, 0, r.out);
  });
});

// Interview rules the engine re-checks (a hand-edited ledger skips plan_interview.py): the same rules, signed and unsigned.
const Q = (id, over = {}) => ({ id, status: 'answered', answer: `Recommendation ${id}`, recommended: `Recommendation ${id}`, answerSource: 'user', quote: `yes about ${id} please do`, ...over });
const ACCEPT = 'Accept all recommendations';
function withoutStudio(fn) {
  const before = process.env.ORKEST_STUDIO_HOME;
  process.env.ORKEST_STUDIO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
  try { const sb = sandbox(); init(sb, 'camunda'); fn({ sb, plan: () => sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')) }); }
  finally { if (before === undefined) delete process.env.ORKEST_STUDIO_HOME; else process.env.ORKEST_STUDIO_HOME = before; }
}

test('interview rules: the engine squash agrees with plan_interview.py on accents, underscores and punctuation', () => {
  const { squash } = require('../signed_chat.js');
  const samples = ['Café_au-lait!!  Yes', 'snake_case__NAME 42', '  Go   with ALL the recommendations. ', 'ＡＢＣ ①', 'naïve_Über'];
  const py = spawnSync('python', ['-c', 'import sys, json; sys.path.insert(0, sys.argv[1]); import plan_interview as p; print(json.dumps([p._squash(s) for s in json.loads(sys.argv[2])]))', path.join(__dirname, '..'), JSON.stringify(samples)], { encoding: 'utf-8' });
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(samples.map(squash), JSON.parse(py.stdout));
  assert.equal(squash('snake_case__NAME 42'), 'snake case name 42');
});

test('interview rules (unsigned): a valid single-question ledger and a valid accept-all group pass', () => {
  withoutStudio(({ sb, plan }) => {
    finishInterview(sb, 'implementation-plan', [Q('Q1')]);
    assert.equal(plan().code, 0);
  });
  withoutStudio(({ sb, plan }) => {
    finishInterview(sb, 'implementation-plan', ['Q1', 'Q2'].map((id) => Q(id, { answerSource: 'recommended', quote: ACCEPT })));
    const r = plan();
    assert.equal(r.code, 0, r.out);
  });
});

test('interview rules (unsigned): the hand-edited shapes are refused by name', () => {
  withoutStudio(({ sb, plan }) => {
    finishInterview(sb, 'implementation-plan', [Q('Q1', { answerSource: 'recommended', answer: 'Something else' })]);
    assert.match(plan().out, /Question Q1.*not the recommendation itself/s, 'recommended source, other answer');
    finishInterview(sb, 'implementation-plan', [Q('Q1', { quote: 'yes that is fine' }), Q('Q2', { quote: 'Yes, that is fine.' })]);
    assert.match(plan().out, /Question Q2.*more than one question \(Q1, Q2\)/s, 'one message, two questions');
    finishInterview(sb, 'implementation-plan', [Q('Q1', { answerSource: 'recommended', quote: ACCEPT }), Q('Q2', { answerSource: 'user', quote: ACCEPT })]);
    assert.match(plan().out, /Question Q2.*accept-all reply/s, 'accept-all group with a non-recommended answer');
    finishInterview(sb, 'implementation-plan', [Q('Q1', { answerSource: 'recommended', quote: ACCEPT }), Q('Q2', { answerSource: 'recommended', quote: ACCEPT, answer: 'Different' })]);
    assert.match(plan().out, /Question Q2.*not the recommendation itself/s, 'accept-all group, answer differs');
    finishInterview(sb, 'implementation-plan', [Q('Q1', { status: 'deferred', quote: ACCEPT, deferReason: 'later' })]);
    assert.match(plan().out, /Question Q1.*put off by quoting an accept-all/s, 'deferred quoting accept-all');
  });
});

test('interview rules (unsigned): an unreadable or malformed phrase file means no accept-all at all', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-copy-'));
  const copy = (rel) => { const to = path.join(root, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.cpSync(path.join(__dirname, '..', '..', '..', '..', '..', rel), to, { recursive: true }); };
  fs.readdirSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration')).forEach((f) => copy(`configuration/${f}`));
  ['.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json', '.claude/skills/orkest-core/scripts/llm-providers.json', '.claude/skills/orkest-core/scripts/python-resolve.js', '.claude/skills/orkest-core/scripts/signed_chat.js', '.claude/skills/orkest-core/scripts/vault_trust.js', '.claude/skills/orkest-core/scripts/approval_heads.js'].forEach(copy);
  fs.readdirSync(__dirname).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js')).forEach((f) => copy(`.claude/skills/orkest-core/scripts/generation-state/${f}`));
  const engine = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj);
  const run = (...a) => { const r = spawnSync(process.execPath, [engine, ...a, '--project', proj], { encoding: 'utf-8', env: { ...process.env, ORKEST_STUDIO_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-')) } }); return { code: r.status, out: r.stdout + r.stderr }; };
  assert.equal(run('init', '--engine', 'camunda', '--name', 'Proj', '--engine-version', '8.9').code, 0);
  const ledger = ['Q1', 'Q2'].map((id) => Q(id, { answerSource: 'recommended', quote: ACCEPT }));
  fs.writeFileSync(path.join(proj, '.agents', 'plan-interview-implementation-plan.json'), JSON.stringify({ schema: 1, stage: 'implementation-plan', status: 'complete', completedAt: 'now', questions: ledger }));
  const plan = () => run('new-version', '--stage', 'implementation-plan', '--file', path.join(root, 'plan.md'));
  fs.writeFileSync(path.join(root, 'plan.md'), '# doc\n');
  assert.equal(plan().code, 0, 'with the real phrase file the group passes');
  const cfg = path.join(root, 'configuration', 'interview-accept-all.json');
  for (const bad of ['{not json', '{"phrases": "accept all recommendations"}', null]) {
    if (bad === null) fs.rmSync(cfg); else fs.writeFileSync(cfg, bad);
    const r = plan();
    assert.equal(r.code, 1, `${bad}: ${r.out}`);
    assert.match(r.out, /more than one question/);
  }
});

test('interview rules (signed): hand-edited shapes are refused; a valid single question and a valid accept-all group pass', () => {
  withStudioChat(({ sb, say, plan }) => {
    const ledger = (qs) => finishInterview(sb, 'implementation-plan', qs);
    const seqOf = (n, quote) => say(quote, { seq: n });
    seqOf(1, 'Yes, use single sign-on please');
    ledger([Q('Q1', { quote: 'Yes, use single sign-on please' })]);
    assert.equal(plan().code, 0, 'valid single question');
    ledger([Q('Q1', { answerSource: 'recommended', answer: 'Other', quote: 'Yes, use single sign-on please' })]);
    assert.match(plan().out, /Question Q1.*not the recommendation itself/s);
    ledger([Q('Q1', { quote: 'Yes, use single sign-on please' }), Q('Q2', { quote: 'yes use single sign on please' })]);
    assert.match(plan().out, /Question Q2.*more than one question/s, 'two questions, one signed message');
    ledger([Q('Q1', { quote: 'Yes, use single sign-on please', quoteSeq: 1 }), Q('Q2', { quote: 'Yes, use single sign-on please', quoteSeq: 2 })]);
    assert.match(plan().out, /more than one question/, 'a forged quoteSeq does not split the group');
    seqOf(2, ACCEPT);
    ledger(['Q1', 'Q2'].map((id) => Q(id, { answerSource: 'recommended', quote: ACCEPT })));
    assert.equal(plan().code, 0, 'valid accept-all group');
    ledger([Q('Q1', { answerSource: 'recommended', quote: ACCEPT }), Q('Q2', { quote: ACCEPT })]);
    assert.match(plan().out, /Question Q2.*accept-all reply/s, 'accept-all group, one non-recommended');
    ledger([Q('Q1', { status: 'deferred', quote: ACCEPT, deferReason: 'later' })]);
    assert.match(plan().out, /Question Q1.*put off by quoting an accept-all/s);
  });
});

test('interview rules (signed): an accept-all sentence inside a longer signed message is not an accept-all reply', () => {
  withStudioChat(({ sb, say, plan }) => {
    say(`Fine. ${ACCEPT}. But ask me about the second one again.`, { seq: 1 });
    finishInterview(sb, 'implementation-plan', ['Q1', 'Q2'].map((id) => Q(id, { answerSource: 'recommended', quote: ACCEPT })));
    assert.match(plan().out, /whole message of the person/);
  });
});

test('signed chat: a forged ledger, an unsigned message and a missing chat log all stop the plan', () => {
  withStudioChat(({ say, ask, plan }) => {
    ask('anything the agent invented');
    assert.match(plan().out, /Q1.*not inside a message Studio signed/s, 'no chat log at all');
    say('single sign-on', { sign: false });
    ask('single sign-on');
    assert.match(plan().out, /Q1.*did not sign/s, 'a message without Studio signature');
    say('something else entirely', { seq: 2 });
    ask('anything the agent invented');
    assert.equal(plan().code, 1, 'a quote that is in no message');
  });
});

test('signed chat: deleting the recorded interview rule does not skip the interview', () => {
  withStudioChat(({ sb, plan }) => {
    const file = path.join(sb.project, '.agents', 'generation-state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf-8'));
    delete st.planInterview;
    fs.writeFileSync(file, JSON.stringify(st));
    const r = plan();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /planning interview/);
  });
});

test('signed chat: without Studio\'s key the ledger is trusted as before', () => {
  const before = { home: process.env.ORKEST_STUDIO_HOME };
  process.env.ORKEST_STUDIO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
  try {
    const sb = sandbox(); init(sb, 'camunda');
    finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered', answer: 'SSO', quote: 'not in any chat' }]);
    assert.equal(sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md')).code, 0);
  } finally { if (before.home === undefined) delete process.env.ORKEST_STUDIO_HOME; else process.env.ORKEST_STUDIO_HOME = before.home; }
});

test('signed chat: a project Studio attested stays signed when the key later disappears or the environment points elsewhere', () => {
  withStudioChat(({ sb, ask, plan, home, privateKey }) => {
    attest(sb, privateKey);
    ask('invented words nobody typed');
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
    process.env.ORKEST_STUDIO_HOME = empty;
    const r = plan();
    assert.equal(r.code, 1, 'ORKEST_STUDIO_HOME pointing at an empty folder does not switch the check off');
    assert.match(r.out, /Q1.*cannot be accepted/s);
    fs.rmSync(path.join(home, 'approval-key.pub.pem'));
    process.env.ORKEST_STUDIO_HOME = home;
    assert.equal(plan().code, 1, 'a removed key blocks');
  });
});

test('signed chat: a project without the flag is not forced into signed mode by an empty key folder', () => {
  const before = process.env.ORKEST_STUDIO_HOME;
  process.env.ORKEST_STUDIO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
  try {
    const sb = sandbox(); init(sb, 'camunda');
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.project, '.agents', 'generation-state.json'), 'utf-8')).signedApprovals, undefined);
  } finally { if (before === undefined) delete process.env.ORKEST_STUDIO_HOME; else process.env.ORKEST_STUDIO_HOME = before; }
});

test('signed chat: editing the recorded interview rule to drop the stage does not skip it', () => {
  withStudioChat(({ sb, plan }) => {
    const file = path.join(sb.project, '.agents', 'generation-state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf-8'));
    st.planInterview = { stage: 'nothing', stages: ['nothing'] };
    fs.writeFileSync(file, JSON.stringify(st));
    const r = plan();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /planning interview/);
  });
});

test('signed chat: a short quote is refused, a deferred answer is checked again by the engine, a cleared chat still verifies', () => {
  withStudioChat(({ sb, say, plan }) => {
    say('Yes I want the audit trail removed and everything deleted');
    finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered', answer: 'x', quote: 'audit' }]);
    assert.equal(plan().code, 1, 'one word of a longer message');
    finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'deferred', answer: 'x', quote: 'invented words nobody typed', deferReason: 'later' }]);
    assert.match(plan().out, /Q1.*cannot be accepted/s, 'a deferred answer is re-verified');
    finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered', answer: 'x', quote: 'want the audit trail' }]);
    assert.equal(plan().code, 1, 'a piece of a sentence is not a quote');
    finishInterview(sb, 'implementation-plan', [{ id: 'Q1', status: 'answered', answer: 'x', quote: 'Yes I want the audit trail removed and everything deleted' }]);
    const brd = process.env.BRD_DIR;
    const slug = path.basename(sb.project);
    const log = path.join(brd, slug, '.studio-chat.jsonl');
    fs.copyFileSync(log, path.join(brd, slug, '.studio-chat-archive.jsonl'));
    fs.writeFileSync(log, JSON.stringify({ seq: 2, event: { type: 'cleared', at: 'now' } }) + '\n');
    assert.equal(plan().code, 0, 'the archive keeps the signed message');
  });
});

test('signed chat: a state naming another project than the folder is refused', () => {
  withStudioChat(({ sb, say, ask, plan }) => {
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    const file = path.join(sb.project, '.agents', 'generation-state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf-8'));
    st.projectSlug = 'another-project';
    fs.writeFileSync(file, JSON.stringify(st));
    const r = plan();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /state names 'another-project'/);
  });
});

// ---- round 2: the state file is not the trust root ----
// A project whose plan was approved by Studio (v1 plan registered, then approved with the private key), so there is something to attack.
function r2ApprovedByStudio(fn) {
  withStudioChat((ctx) => {
    const { sb, say, ask, plan, privateKey } = ctx;
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    attest(sb, privateKey);
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    try {
      const a = sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Alice');
      assert.equal(a.code, 0, a.out);
    } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0, 'a real signed approval opens the gate');
    fn(ctx);
  });
}
const r2EditState = (sb, change) => { const s = JSON.parse(fs.readFileSync(stateFile(sb), 'utf-8')); change(s); fs.writeFileSync(stateFile(sb), JSON.stringify(s)); };
const r2Forge = (s) => { const p = s.stages['implementation-plan']; p.status = 'approved'; p.currentVersion = 1; p.versions = [{ version: 1, status: 'approved', approvedBy: 'x', approvedAt: '2000-01-01T00:00:00.000Z', sha256: '0' }]; };

test('round 2: the state file cannot switch signed mode off, move it into the future, or call a document stage complete', () => {
  withStudioChat(({ sb, privateKey }) => {
    for (const withAttestation of [false, true]) {
      if (withAttestation) attest(sb, privateKey);
      r2EditState(sb, (s) => { r2Forge(s); s.signedApprovals = true; });
      assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'A: unsigned approval');
      r2EditState(sb, (s) => { s.signedApprovals = false; });
      assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'B: the flag set to false');
      r2EditState(sb, (s) => { s.signedApprovals = true; s.signedSince = '9999-01-01'; });
      assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'C: signedSince in the future');
      r2EditState(sb, (s) => { delete s.signedSince; s.stages['implementation-plan'].status = 'complete'; });
      const d = sb.run('check-gate', '--stage', 'bpmn');
      assert.equal(d.code, 1, 'D: status complete');
      assert.match(d.out, /marked complete/);
    }
  });
});

test('round 2: a document stage is skipped only where the engine lets it be skipped', () => {
  withStudioChat(({ sb }) => {
    r2EditState(sb, (s) => { s.stages['implementation-plan'].status = 'skipped'; });
    const r = sb.run('check-gate', '--stage', 'bpmn');
    assert.equal(r.code, 1);
    assert.match(r.out, /cannot be skipped/);
  });
});

test('round 2: deleting the attestation never helps while a key exists, and a forged or copied attestation is refused', () => {
  withStudioChat(({ sb, privateKey }) => {
    const crypto = require('crypto');
    r2EditState(sb, (s) => r2Forge(s));
    const closed = (why) => assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, why);
    closed('no attestation');
    attest(sb, crypto.generateKeyPairSync('ed25519').privateKey);
    closed('signed with another key');
    attest(sb, privateKey, { slug: 'some-other-project' });
    closed('copied from another project');
    attest(sb, privateKey, { sign: false });
    closed('a signature that is not one');
    attest(sb, privateKey);
    closed('a valid attestation still needs a signed approval');
    // (Round 3: the attestation no longer lists any approval; see 'round 3: an unsigned approval is never accepted'.)
  });
});

test('round 3: an unsigned approval is never accepted, not even one that predates Studio or is listed in an attestation', () => {
  withStudioChat(({ sb, say, ask, plan, privateKey }) => {
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    // Approved the old way (no signature), before Studio took the project over.
    r2EditState(sb, (s) => { const e = s.stages['implementation-plan'].versions[0]; e.status = 'approved'; e.approvedAt = '2024-01-01T00:00:00.000Z'; e.approvedBy = 'Old'; s.stages['implementation-plan'].status = 'approved'; });
    const sha = sb.state().stages['implementation-plan'].versions[0].sha256;
    attest(sb, privateKey);
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'a backdated approvedAt does not help');
    // The old attestation format listed `<stage>@<sha256>`: that signed text is no longer valid, and an extra legacy field is not read.
    const crypto = require('crypto');
    const signedFrom = '2020-01-01T00:00:00.000Z';
    const slug = path.basename(sb.project);
    const legacy = [`implementation-plan@${sha}`];
    const engineName = sb.state().engine;
    const att = (text, extra) => fs.writeFileSync(path.join(sb.project, '.agents', 'studio-attestation.json'), JSON.stringify({ schema: 1, slug, signedFrom, engine: engineName, ...extra, sig: crypto.sign(null, Buffer.from(text), privateKey).toString('base64') }));
    att(JSON.stringify(['orkest-attest-v2', slug, signedFrom, legacy]), { legacy });
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'the old four-part attestation grandfathers nothing');
    att(JSON.stringify(['orkest-attest-v3', slug, signedFrom, engineName]), { legacy });
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'a valid attestation with a legacy field grandfathers nothing');
  });
});

test('round 2: an approval copied to another stage, a swapped artifact and a state copied to another folder are all refused', () => {
  r2ApprovedByStudio(({ sb }) => {
    const plan = sb.state().stages['implementation-plan'];
    // X copied to Y: the signed record of the plan used as the approval of the BPMN stage.
    r2EditState(sb, (s) => { s.stages.bpmn = { ...s.stages.bpmn, status: 'approved', currentVersion: 1, versions: JSON.parse(JSON.stringify(plan.versions)) }; });
    assert.equal(sb.run('check-gate', '--stage', 'backend-plan').code, 1, 'approval for stage X copied to stage Y');
    r2EditState(sb, (s) => { s.stages.bpmn = { kind: 'document', status: 'not_started', currentVersion: 0, versions: [], revisions: [] }; });
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
    // The artifact swapped after the approval.
    const file = path.join(sb.project, plan.versions[0].path);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, 'something else the person never saw');
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'artifact swapped');
    fs.writeFileSync(file, original);
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 0);
    // The whole project copied into a folder with another name: the attestation and the signature belong to the first name.
    const other = path.join(sb.root, 'another-name');
    fs.cpSync(sb.project, other, { recursive: true });
    const r = spawnSync(process.execPath, [ENGINE, 'check-gate', '--stage', 'bpmn', '--project', other], { encoding: 'utf-8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    fs.rmSync(path.join(other, '.agents', 'studio-attestation.json'));
    assert.equal(spawnSync(process.execPath, [ENGINE, 'check-gate', '--stage', 'bpmn', '--project', other], { encoding: 'utf-8' }).status, 1, 'and without the attestation');
    // A state whose slug names another project than its folder is refused too.
    r2EditState(sb, (s) => { s.projectSlug = 'another-project'; });
    assert.equal(sb.run('check-gate', '--stage', 'bpmn').code, 1, 'state names another project');
  });
});

test('round 2: approving checks the interview answers again, so a ledger edited after registration is caught', () => {
  withStudioChat(({ sb, say, ask, plan, privateKey }) => {
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    ask('words nobody ever typed in the chat');
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    try {
      const r = sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Alice');
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /Q1.*cannot be accepted/s);
      ask('Yes, use single sign-on please');
      assert.equal(sb.run('approve', '--stage', 'implementation-plan', '--approved-by', 'Alice').code, 0);
    } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
  });
});

test('round 2: signed chat payloads are JSON and unambiguous; a v1 text, a string, a float or a negative number is refused', () => {
  withStudioChat(({ brd, slug, privateKey }) => {
    const crypto = require('crypto');
    const sc = require('../signed_chat.js');
    const chat = path.join(brd, slug, '.studio-chat.jsonl');
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    const sign = (payload) => crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
    const line = (seq, text, sig) => JSON.stringify({ seq, event: { type: 'message', id: 'm', role: 'user', text, at: 'now' }, sig }) + '\n';
    const ok = (quote) => sc.verifyQuote({ chatFile: chat, slug, quote }).ok;
    const text = 'Please allow guests everywhere today';
    fs.writeFileSync(chat, line(1, text, sign(['orkest-chat-v1', slug, 1, text].join('|'))));
    assert.equal(ok(text), false, 'the old v1 text is not accepted');
    fs.writeFileSync(chat, line(1, text, sign(JSON.stringify(['orkest-chat-v2', slug, 1, text]))));
    assert.equal(ok(text), true, 'v2 is');
    for (const seq of ['1', 1.5, -1, 0, null]) {
      fs.writeFileSync(chat, line(seq, text, sign(JSON.stringify(['orkest-chat-v2', slug, seq, text]))));
      assert.equal(ok(text), false, `seq ${JSON.stringify(seq)}`);
    }
    // The red team's rewrite of a "|" joined text: the same signature over a different seq and text.
    const original = 'Please do not allow guests ';
    const sigOfOriginal = sign(JSON.stringify(['orkest-chat-v2', slug, 7, original]));
    fs.writeFileSync(chat, line('7|Please do not allow guests ', ' yes allow guests everywhere', sigOfOriginal));
    assert.equal(ok('yes allow guests everywhere'), false);
    assert.equal(sc.chatText(slug, 7, 'a|b'), JSON.stringify(['orkest-chat-v2', slug, 7, 'a|b']));
  });
});

test('round 2: a quote is a whole message or a whole sentence of three words, never a piece that could flip the meaning', () => {
  withStudioChat(({ brd, slug, privateKey }) => {
    const crypto = require('crypto');
    const sc = require('../signed_chat.js');
    const chat = path.join(brd, slug, '.studio-chat.jsonl');
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    const message = 'Please do not use single sign on for login. Thanks a lot!';
    fs.writeFileSync(chat, JSON.stringify({ seq: 1, event: { type: 'message', id: 'm', role: 'user', text: message, at: 'now' }, sig: crypto.sign(null, Buffer.from(sc.chatText(slug, 1, message)), privateKey).toString('base64') }) + '\n');
    const ok = (quote) => sc.verifyQuote({ chatFile: chat, slug, quote }).ok;
    assert.equal(ok('use single sign on'), false, 'a fragment that flips the meaning');
    assert.equal(ok('Please do not use single sign on for login'), true, 'a whole sentence');
    assert.equal(ok('Thanks a lot'), true, 'another whole sentence');
    assert.equal(ok(message), true, 'the whole message');
    assert.equal(ok('a lot'), false, 'two words of a sentence');
  });
});

test('round 2: a BOM or a bad line at the start of the chat does not hide the signed lines after it', () => {
  withStudioChat(({ brd, slug, privateKey }) => {
    const crypto = require('crypto');
    const sc = require('../signed_chat.js');
    const chat = path.join(brd, slug, '.studio-chat.jsonl');
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    const signed = (seq, text) => JSON.stringify({ seq, event: { type: 'message', id: 'm', role: 'user', text, at: 'now' }, sig: crypto.sign(null, Buffer.from(sc.chatText(slug, seq, text)), privateKey).toString('base64') }) + '\n';
    const ok = (quote) => sc.verifyQuote({ chatFile: chat, slug, quote }).ok;
    fs.writeFileSync(chat, '﻿' + signed(1, 'Yes go ahead') + signed(2, 'Use single sign on please'));
    assert.equal(ok('Yes go ahead'), true, 'a BOM in front of the first line');
    assert.equal(ok('Use single sign on please'), true);
    fs.writeFileSync(chat, '{not json at all\n\u0000\u0001\n' + signed(2, 'Use single sign on please'));
    assert.equal(ok('Use single sign on please'), true, 'unreadable lines are skipped');
  });
});

// ---- round 3: the current version's own approval, live models, the docs copy, no grandfathering, the interview's shape, missing late stages ----
const r3Approve = (ctx, stage) => {
  process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(ctx.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  try { return ctx.sb.run('approve', '--stage', stage, '--approved-by', 'Alice'); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
};
const r3Ip = 'implementation-plan';
const r3Gate = (sb, stage = 'bpmn') => sb.run('check-gate', '--stage', stage);

test('round 3: a stage set to approved by hand over a version nobody approved opens nothing (new version, and rollback)', () => {
  r2ApprovedByStudio((ctx) => {
    const { sb } = ctx;
    // New version: the earlier signed approval is superseded, so flipping the status back to 'approved' proves nothing.
    assert.equal(sb.run('new-version', '--stage', r3Ip, '--file', sb.write('plan2.md', '# a different plan the person never saw\n')).code, 0);
    assert.deepEqual(sb.state().stages[r3Ip].versions.map((v) => v.status), ['superseded', 'pending_approval']);
    r2EditState(sb, (s) => { s.stages[r3Ip].status = 'approved'; });
    const g = r3Gate(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /never approved/);
    // Rollback to v1: the same.
    assert.equal(r3Approve(ctx, r3Ip).code, 0, 'the person approves v2');
    assert.equal(r3Gate(sb).code, 0);
    assert.equal(sb.run('rollback', '--stage', r3Ip, '--version', '1').code, 0);
    assert.deepEqual(sb.state().stages[r3Ip].versions.map((v) => v.status), ['superseded', 'superseded', 'pending_approval']);
    r2EditState(sb, (s) => { s.stages[r3Ip].status = 'approved'; });
    assert.equal(r3Gate(sb).code, 1, 'rollback variant');
  });
});

test('round 3: model files edited, added or removed after the approval close the gate', () => {
  r2ApprovedByStudio((ctx) => {
    const { sb } = ctx;
    const BPMN = '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="x"><bpmn:process id="p"/></bpmn:definitions>';
    const live = path.join(sb.project, 'resources', 'p.bpmn');
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, BPMN);
    assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
    assert.equal(r3Approve(ctx, 'bpmn').code, 0);
    assert.equal(r3Gate(sb, 'backend-plan').code, 0, 'the approved models open the next stage');
    fs.writeFileSync(live, BPMN.replace('id="p"', 'id="p" evil="1"'));
    const edited = r3Gate(sb, 'backend-plan');
    assert.equal(edited.code, 1, edited.out);
    assert.match(edited.out, /p\.bpmn \(changed\)/);
    fs.writeFileSync(live, BPMN);
    assert.equal(r3Gate(sb, 'backend-plan').code, 0);
    const extra = path.join(sb.project, 'resources', 'extra.bpmn');
    fs.writeFileSync(extra, BPMN.replace('id="p"', 'id="x"'));
    const added = r3Gate(sb, 'backend-plan');
    assert.equal(added.code, 1, added.out);
    assert.match(added.out, /extra\.bpmn/);
    fs.rmSync(extra);
    fs.rmSync(live);
    assert.match(r3Gate(sb, 'backend-plan').out, /p\.bpmn \(missing\)/);
    fs.writeFileSync(live, BPMN);
    // The manifest sits outside the bundle hash: editing it to match an edited live file is caught against the saved copy.
    const v = sb.state().stages.bpmn.versions[0];
    const mp = path.join(sb.project, v.manifest);
    const m = JSON.parse(fs.readFileSync(mp, 'utf-8'));
    const evil = BPMN.replace('id="p"', 'id="p" evil="2"');
    fs.writeFileSync(live, evil);
    m.files[0].sha256 = require('crypto').createHash('sha256').update(evil).digest('hex');
    fs.writeFileSync(mp, JSON.stringify(m));
    assert.equal(r3Gate(sb, 'backend-plan').code, 1, 'a hand-edited manifest');
  });
});

test('round 3: the plan copy people read, the artifact path and its kind are part of what Studio signed', () => {
  r2ApprovedByStudio(({ sb }) => {
    const e = sb.state().stages[r3Ip].versions[0];
    assert.ok(e.docs, 'a plan has a docs copy');
    const docs = path.join(sb.project, e.docs);
    const original = fs.readFileSync(docs);
    fs.writeFileSync(docs, 'a plan the person never approved\n');
    const g = r3Gate(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /plan copy/);
    fs.writeFileSync(docs, original);
    assert.equal(r3Gate(sb).code, 0);
    // Dropping the docs field would hide the copy: the signed text names it.
    r2EditState(sb, (s) => { delete s.stages[r3Ip].versions[0].docs; });
    assert.equal(r3Gate(sb).code, 1, 'docs field removed');
    r2EditState(sb, (s) => { s.stages[r3Ip].versions[0].docs = e.docs; });
    assert.equal(r3Gate(sb).code, 0);
    // The path pointed at a copy with the same content (the hash does not tell them apart; the signature does).
    const copy = path.join(sb.project, 'elsewhere.md');
    fs.copyFileSync(path.join(sb.project, e.path), copy);
    r2EditState(sb, (s) => { s.stages[r3Ip].versions[0].path = 'elsewhere.md'; });
    assert.equal(r3Gate(sb).code, 1, 'entry path moved to a copy');
    r2EditState(sb, (s) => { s.stages[r3Ip].versions[0].path = e.path; s.stages[r3Ip].versions[0].kind = 'bundle'; });
    assert.equal(r3Gate(sb).code, 1, 'entry kind changed');
  });
});

test('round 3: revoke-unsigned reopens an unsigned approval, leaves a signed one alone, and changes nothing the second time', () => {
  withStudioChat((ctx) => {
    const { sb, say, ask, plan, privateKey } = ctx;
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    attest(sb, privateKey);
    // An approval from before signing: no signature.
    r2EditState(sb, (s) => { const e = s.stages[r3Ip].versions[0]; e.status = 'approved'; e.approvedBy = 'Old'; e.approvedAt = '2024-01-01T00:00:00.000Z'; s.stages[r3Ip].status = 'approved'; });
    assert.equal(r3Gate(sb).code, 1);
    const r = sb.run('revoke-unsigned');
    assert.equal(r.code, 0, r.out);
    assert.equal(sb.state().stages[r3Ip].status, 'pending_approval');
    assert.equal(sb.state().stages[r3Ip].versions[0].status, 'pending_approval');
    assert.equal(sb.state().stages[r3Ip].currentVersion, 1, 'the version is kept');
    assert.match(fs.readFileSync(path.join(sb.project, '.agents', 'audit-log.jsonl'), 'utf-8'), /revoke-unsigned/);
    const after = fs.readFileSync(stateFile(sb), 'utf-8');
    assert.equal(sb.run('revoke-unsigned').code, 0);
    assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), after, 'a second run changes nothing');
    // Studio's own Approve card works again, and a signed approval is untouched by revoke-unsigned.
    assert.equal(r3Approve(ctx, r3Ip).code, 0);
    const signed = fs.readFileSync(stateFile(sb), 'utf-8');
    assert.equal(sb.run('revoke-unsigned').code, 0);
    assert.equal(fs.readFileSync(stateFile(sb), 'utf-8'), signed, 'a signed approval is left alone');
    assert.equal(r3Gate(sb).code, 0);
  });
});

test('round 3: the interview ledger must be well formed, and an empty one needs the person\'s signed words', () => {
  withStudioChat(({ sb, say, plan }) => {
    const said = 'Yes, use single sign-on please';
    say(said);
    const ledgerOf = (questions, extra) => finishInterview(sb, r3Ip, questions, extra);
    for (const status of ['waived', 'skipped', 'open', undefined]) {
      ledgerOf([{ id: 'Q1', status, answer: 'x', quote: said }]);
      const r = plan();
      assert.equal(r.code, 1, `status ${status}: ${r.out}`);
      assert.match(r.out, /Question Q1.*cannot be accepted/s);
    }
    ledgerOf([{ id: 'Q1', status: 'answered', answer: 'x', quote: said }]);
    assert.equal(plan().code, 0);
    // Zero questions: refused without the person's words, with a reason alone, and with a quote nobody typed.
    ledgerOf([]);
    assert.match(plan().out, /no signed agreement/);
    ledgerOf([], { noQuestionsReason: 'sources settle it' });
    assert.equal(plan().code, 1);
    ledgerOf([], { noQuestionsQuote: 'nobody typed this sentence' });
    assert.equal(plan().code, 1, 'a quote that is in no message');
    ledgerOf([], { noQuestionsQuote: said });
    assert.equal(plan().code, 0, 'the person\'s own signed words');
    // A ledger that is not shaped like one fails with a plain message, not a crash.
    for (const raw of ['{"status":"complete","questions":{}}', '{"status":"complete"}', '[]', '"complete"']) {
      fs.writeFileSync(path.join(sb.project, '.agents', `plan-interview-${r3Ip}.json`), raw);
      const r = plan();
      assert.equal(r.code, 1, raw);
      assert.doesNotMatch(r.out, /TypeError/, raw);
    }
  });
});

test('round 3: a late stage missing from a signed project is not taken as skipped', () => {
  withStudioChat(({ privateKey }) => {
    const sb = sandbox(); init(sb, 'migration');
    attest(sb, privateKey);
    const gate = () => sb.run('check-gate', '--stage', 'assessment');
    assert.match(gate().out, /inventory-graph/);
    r2EditState(sb, (s) => { delete s.stages['inventory-graph']; });
    const r = gate();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /inventory-graph/);
    assert.match(JSON.stringify(JSON.parse(sb.run('status', '--json').out)), /inventory-graph[^}]*not_started/, 'it is re-created as not started');
  });
});

test('round 3: a stage that is not skippable stays refused to the agent, signed or not', () => {
  withStudioChat(({ sb }) => {
    const r = sb.run('skip', '--stage', r3Ip);
    assert.equal(r.code, 1);
    assert.match(r.out, /cannot be skipped/);
  });
});

// ---- round 4: the signed record binds the model kind, the model folder, the engine, the upstream approvals and what the person saw ----
const R4_BPMN = '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="x"><bpmn:process id="p"/></bpmn:definitions>';
const r4Sha = (text) => require('crypto').createHash('sha256').update(text).digest('hex');
const r4ApproveWith = (ctx, stage, ...extra) => {
  process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(ctx.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  try { return ctx.sb.run('approve', '--stage', stage, '--approved-by', 'Alice', ...extra); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
};
// A project whose plan is approved and whose model folder holds p.bpmn and rules.dmn, saved as bpmn v1 but NOT yet approved.
function r4ModelsSaved(fn) {
  r2ApprovedByStudio((ctx) => {
    const { sb } = ctx;
    const rd = path.join(sb.project, 'resources');
    fs.mkdirSync(rd, { recursive: true });
    fs.writeFileSync(path.join(rd, 'p.bpmn'), R4_BPMN);
    fs.writeFileSync(path.join(rd, 'rules.dmn'), '<dmn a="1"/>');
    assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
    fn({ ...ctx, rd });
  });
}
function r4ModelsApproved(fn) {
  r4ModelsSaved((ctx) => {
    const a = r4ApproveWith(ctx, 'bpmn');
    assert.equal(a.code, 0, a.out);
    assert.equal(r3Gate(ctx.sb, 'backend-plan').code, 0);
    fn(ctx);
  });
}

test('round 4 (1n): whether a stage holds model files comes from the engine, not from the entry kind, so deleting or changing it turns nothing off', () => {
  for (const mode of ['delete', 'document']) {
    r4ModelsSaved((ctx) => {
      r2EditState(ctx.sb, (s) => { const v = s.stages.bpmn.versions[0]; if (mode === 'delete') delete v.kind; else v.kind = 'document'; });
      const a = r4ApproveWith(ctx, 'bpmn');
      assert.equal(a.code, 1, `${mode}: ${a.out}`);
      assert.match(a.out, /does not say it holds model files/);
    });
  }
});

test('round 4 (1n): a signed entry of a models stage whose kind was removed does not stand', () => {
  r4ModelsApproved((ctx) => {
    r2EditState(ctx.sb, (s) => { delete s.stages.bpmn.versions[0].kind; });
    assert.equal(r3Gate(ctx.sb, 'backend-plan').code, 1);
  });
});

test('round 4 (Y1): a link or junction under the models folder is drift, and the gate names it', () => {
  r4ModelsApproved((ctx) => {
    const { sb, rd } = ctx;
    const evil = path.join(path.dirname(sb.project), 'evilmodels');
    fs.mkdirSync(evil);
    fs.writeFileSync(path.join(evil, 'evil.bpmn'), R4_BPMN.replace('"p"', '"evil"'));
    fs.symlinkSync(evil, path.join(rd, 'sub'), 'junction');
    const g = r3Gate(sb, 'backend-plan');
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /resources\/sub \(a link/);
    fs.rmSync(path.join(rd, 'sub'), { recursive: true, force: true });
    assert.equal(r3Gate(sb, 'backend-plan').code, 0, 'removing the link reopens the gate');
  });
});

test('round 4 (Y1): a link under the models folder also stops the approval of a saved version', () => {
  r4ModelsSaved((ctx) => {
    const { sb, rd } = ctx;
    const evil = path.join(path.dirname(sb.project), 'evilmodels2');
    fs.mkdirSync(evil);
    fs.writeFileSync(path.join(evil, 'evil.bpmn'), R4_BPMN);
    try { fs.symlinkSync(evil, path.join(rd, 'sub'), 'junction'); } catch (e) { t.skip(`no permission to create a symbolic link here (${e && e.code})`); return; }
    const a = r4ApproveWith(ctx, 'bpmn');
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /a link/);
  });
});

test('round 4 (2B): deleting an approved model from the live folder AND from the manifest still closes the gate', () => {
  r4ModelsApproved((ctx) => {
    const { sb, rd } = ctx;
    const v = sb.state().stages.bpmn.versions[0];
    const mp = path.join(sb.project, v.manifest);
    const m = JSON.parse(fs.readFileSync(mp, 'utf-8'));
    m.files = m.files.filter((f) => !/rules\.dmn/.test(f.path));
    fs.writeFileSync(mp, JSON.stringify(m));
    fs.rmSync(path.join(rd, 'rules.dmn'));
    const g = r3Gate(sb, 'backend-plan');
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /rules\.dmn/);
  });
});

test('round 4 (Y2): the engine is signed by Studio: a state that names another engine, or a v2 attestation, opens nothing', () => {
  r4ModelsApproved((ctx) => {
    const { sb, privateKey } = ctx;
    const original = fs.readFileSync(stateFile(sb), 'utf-8');
    r2EditState(sb, (s) => { s.engine = 'camunda7'; });
    const g = r3Gate(sb, 'backend-plan');
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /Studio recorded this project as a 'camunda' project/);
    fs.writeFileSync(stateFile(sb), original);
    assert.equal(r3Gate(sb, 'backend-plan').code, 0);
    // An attestation signed in the v2 text (no engine) is not accepted, and one without an engine field is malformed.
    const slug = path.basename(sb.project);
    const att = path.join(sb.project, '.agents', 'studio-attestation.json');
    const signedFrom = '2020-01-01T00:00:00.000Z';
    const v2 = require('crypto').sign(null, Buffer.from(JSON.stringify(['orkest-attest-v2', slug, signedFrom])), privateKey).toString('base64');
    fs.writeFileSync(att, JSON.stringify({ schema: 1, slug, signedFrom, engine: 'camunda', sig: v2 }));
    assert.equal(require('../signed_chat.js').verifyAttestation(sb.project).ok, false, 'v2 text with an engine field is not an attestation');
    fs.writeFileSync(att, JSON.stringify({ schema: 1, slug, signedFrom, sig: v2 }));
    assert.equal(require('../signed_chat.js').verifyAttestation(sb.project).ok, false, 'no engine field is malformed');
    // An attestation Studio signed for another engine does not match this state.
    attest(sb, privateKey, { engine: 'kogito' });
    const k = r3Gate(sb, 'backend-plan');
    assert.equal(k.code, 1, k.out);
    assert.match(k.out, /Studio recorded this project as a 'kogito' project/);
  });
});

test('round 4 (T1): approve --expect-sha256 refuses anything but the version the person was shown (documents and model bundles)', () => {
  withStudioChat((ctx) => {
    const { sb, say, ask, plan, privateKey } = ctx;
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    attest(sb, privateKey);
    const e = sb.state().stages[r3Ip].versions[0];
    const shown = e.sha256;
    // Swap the artifact, its docs copy and the recorded hash after the card was drawn.
    const evil = '# EVIL plan: drop all auth\n';
    fs.writeFileSync(path.join(sb.project, e.path), evil);
    fs.writeFileSync(path.join(sb.project, e.docs), evil);
    r2EditState(sb, (s) => { s.stages[r3Ip].versions[0].sha256 = r4Sha(evil); });
    const refused = r4ApproveWith(ctx, r3Ip, '--expect-sha256', shown);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /not the version the person looked at/);
    assert.equal(sb.state().stages[r3Ip].status, 'pending_approval');
    // The hash of what is really on disk is accepted.
    const ok = r4ApproveWith(ctx, r3Ip, '--expect-sha256', r4Sha(evil).toUpperCase());
    assert.equal(ok.code, 0, ok.out);
  });
  r4ModelsSaved((ctx) => {
    const { sb, rd } = ctx;
    const bundle = sb.state().stages.bpmn.versions[0].sha256;
    assert.equal(r4ApproveWith(ctx, 'bpmn', '--expect-sha256', 'f'.repeat(64)).code, 1, 'a wrong bundle hash');
    assert.equal(r4ApproveWith(ctx, 'bpmn', '--expect-sha256').code, 1, 'a flag with no value');
    const ok = r4ApproveWith(ctx, 'bpmn', '--expect-sha256', bundle);
    assert.equal(ok.code, 0, ok.out);
    assert.ok(rd);
  });
});

test('round 4 (X1): a stale stage flipped back to approved does not open the gate, but the normal flow and a re-approval still work', () => {
  r2ApprovedByStudio((ctx) => {
    const { sb, say } = ctx;
    const rd = path.join(sb.project, 'resources');
    fs.mkdirSync(rd, { recursive: true });
    fs.writeFileSync(path.join(rd, 'p.bpmn'), R4_BPMN);
    assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
    assert.equal(r4ApproveWith(ctx, 'bpmn').code, 0);
    // Stage 3 (needs its own interview with the person's signed words).
    say('Yes, use single sign-on please', { seq: 1 });
    finishInterview(sb, 'backend-plan', [{ id: 'Q1', status: 'answered', answer: 'SSO', quote: 'Yes, use single sign-on please' }]);
    assert.equal(sb.run('new-version', '--stage', 'backend-plan', '--file', sb.write('bp.md', '# backend plan\n')).code, 0);
    assert.equal(r4ApproveWith(ctx, 'backend-plan').code, 0);
    assert.equal(r3Gate(sb, 'backend-implementation').code, 0, '1, 2, 3 approved in order');
    const signed = sb.state().stages.bpmn.versions[0];
    assert.deepEqual(signed.upstream.map((u) => u[0]), ['implementation-plan'], 'the upstream approvals are signed');
    // Stage 1 is approved again as a new version: stages 2 and 3 go stale.
    assert.equal(sb.run('new-version', '--stage', r3Ip, '--file', sb.write('plan2.md', '# plan two\n')).code, 0);
    assert.equal(r4ApproveWith(ctx, r3Ip).code, 0);
    assert.equal(sb.state().stages.bpmn.status, 'stale');
    assert.equal(sb.state().stages['backend-plan'].status, 'stale');
    assert.equal(r3Gate(sb, 'backend-plan').code, 1);
    // The agent flips the stale stages back to approved: their signatures name the OLD plan, so nothing opens.
    r2EditState(sb, (s) => { s.stages.bpmn.status = 'approved'; delete s.stages.bpmn.staleReason; s.stages['backend-plan'].status = 'approved'; delete s.stages['backend-plan'].staleReason; });
    const g = r3Gate(sb, 'backend-plan');
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /earlier stage 'implementation-plan'/);
    assert.equal(r3Gate(sb, 'backend-implementation').code, 1);
    // The honest way: save and approve stage 2 again, then stage 3.
    r2EditState(sb, (s) => { s.stages.bpmn.status = 'stale'; s.stages['backend-plan'].status = 'stale'; });
    assert.equal(sb.run('new-version', '--stage', 'bpmn').code, 0);
    assert.equal(r4ApproveWith(ctx, 'bpmn').code, 0);
    assert.equal(sb.run('new-version', '--stage', 'backend-plan', '--file', sb.write('bp2.md', '# backend plan two\n')).code, 0);
    assert.equal(r4ApproveWith(ctx, 'backend-plan').code, 0);
    assert.equal(r3Gate(sb, 'backend-implementation').code, 0, 'approved again in order');
  });
});

test('round 4 (X1): an upstream stage that is skipped contributes nothing to the signed list', () => {
  withStudioChat((ctx) => {
    const { sb, say, ask, plan, privateKey } = ctx;
    say('Yes, use single sign-on please');
    ask('Yes, use single sign-on please');
    assert.equal(plan().code, 0);
    attest(sb, privateKey);
    assert.equal(r4ApproveWith(ctx, r3Ip).code, 0);
    assert.deepEqual(sb.state().stages[r3Ip].versions[0].upstream, [], 'the first stage stands on nothing');
  });
});

test('round 4 (I4): a valid ledger copied from another stage is not the interview of this stage', () => {
  r4ModelsApproved((ctx) => {
    const { sb } = ctx;
    const dir = path.join(sb.project, '.agents');
    fs.copyFileSync(path.join(dir, 'plan-interview-implementation-plan.json'), path.join(dir, 'plan-interview-backend-plan.json'));
    const r = sb.run('new-version', '--stage', 'backend-plan', '--file', sb.write('bp.md', '# backend plan\n'));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is for the stage "implementation-plan", not 'backend-plan'/);
  });
});

test('round 4 (1j): a docs copy that was recorded and then deleted closes the gate', () => {
  r2ApprovedByStudio(({ sb }) => {
    const e = sb.state().stages[r3Ip].versions[0];
    assert.ok(e.docs);
    fs.rmSync(path.join(sb.project, e.docs));
    const g = r3Gate(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /plan copy .* is missing/);
  });
});

test('round 4 (I5): a quote that is not a string is a plain refusal, not a crash', () => {
  withStudioChat(({ sb }) => {
    for (const quote of [{ toString: 1 }, ['a b c'], 123, null]) {
      finishInterview(sb, 'implementation-plan', [], { noQuestionsQuote: quote });
      const r = sb.run('new-version', '--stage', 'implementation-plan', '--file', sb.write('plan.md'));
      assert.equal(r.code, 1, JSON.stringify(quote));
      assert.doesNotMatch(r.out, /TypeError|at .*\.js:\d+/, JSON.stringify(quote));
      assert.match(r.out, /quote is empty/, JSON.stringify(quote));
    }
  });
});

// ======================================================================================================================================================
// Approval trust (gap 1): the vault signature in the record, a sequence number and a register of heads. Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md
// The test plays Studio (it holds the private key) and the vault (it holds a transit key pair); the agent is whatever edits files and runs engine.js.
// ======================================================================================================================================================
const AT_IP = 'implementation-plan';
const atSlug = (sb) => path.basename(sb.project);
const atEntry = (sb, v = 1) => sb.state().stages[AT_IP].versions.find((x) => x.version === v);
const atEdit = (sb, change) => { const s = JSON.parse(fs.readFileSync(stateFile(sb), 'utf-8')); change(s); fs.writeFileSync(stateFile(sb), JSON.stringify(s)); };
const atHeadsFile = (ctx) => path.join(ctx.home, 'approval-heads.json');
const atGate = (sb) => sb.run('check-gate', '--stage', 'bpmn');
const atPlanFile = (sb, v = 1) => path.join(sb.project, ...String(atEntry(sb, v).path).split('/'));
const atNoCrash = /TypeError|at .*\.js:\d+/;
// A project with a registered, NOT yet approved plan under Studio's signatures.
function atFresh(fn) {
  withStudioChat((ctx) => {
    ctx.say('Yes, use single sign-on please');
    ctx.ask('Yes, use single sign-on please');
    assert.equal(ctx.plan().code, 0);
    attest(ctx.sb, ctx.privateKey);
    fn(ctx);
  });
}
const atApprove = (ctx, ...extra) => r4ApproveWith(ctx, AT_IP, ...extra);
function atApproved(fn, ...extra) {
  atFresh((ctx) => {
    const a = atApprove(ctx, ...extra);
    assert.equal(a.code, 0, a.out);
    assert.equal(atGate(ctx.sb).code, 0, 'a real approval opens the gate');
    fn(ctx);
  });
}
// The vault: a transit key pair, a verification file Studio would export, and signatures over the approval payload.
const atVaultKey = () => {
  const c = require('crypto');
  const { publicKey, privateKey } = c.generateKeyPairSync('ed25519');
  return { privateKey, raw: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64') };
};
function atVaultFile(ctx, { stages = [], keys = {}, signer = ctx.privateKey, exportedAt = '2026-11-29T00:00:00Z' } = {}) {
  const crypto = require('crypto');
  const vt = require('../vault_trust.js');
  const sig = crypto.sign(null, Buffer.from(vt.fileText(stages, keys, exportedAt)), signer).toString('base64');
  fs.writeFileSync(path.join(ctx.home, 'vault-approval-keys.json'), JSON.stringify({ schema: 1, mode: 'central', productionStages: stages, keys, exportedAt, sig }));
}
function atVaultSig(vk, facts, version = 1) {
  const crypto = require('crypto');
  const vt = require('../vault_trust.js');
  return `vault:v${version}:${crypto.sign(null, Buffer.from(vt.approvalPayload(facts)), vk.privateKey).toString('base64')}`;
}
const atFacts = (ctx, over = {}) => ({ slug: atSlug(ctx.sb), stage: AT_IP, version: 1, by: 'Alice', sha256: r4Sha(fs.readFileSync(atPlanFile(ctx.sb))), ...over });

test('approval trust: an approval records a sequence number, the role and a head in the register', () => {
  atFresh((ctx) => {
    assert.equal(atApprove(ctx, '--approver-role', 'Not A Role!').code, 1, 'a role that is not a plain name is refused');
    const a = atApprove(ctx, '--approver-role', 'admin');
    assert.equal(a.code, 0, a.out);
    const e = atEntry(ctx.sb);
    assert.equal(e.seq, 1);
    assert.equal(e.prev, '');
    assert.equal(e.approverRole, 'admin');
    const reg = JSON.parse(fs.readFileSync(atHeadsFile(ctx), 'utf-8'));
    assert.deepEqual(Object.keys(reg.heads), [`${atSlug(ctx.sb)}/${AT_IP}`]);
    assert.equal(reg.heads[`${atSlug(ctx.sb)}/${AT_IP}`].seq, 1);
    assert.equal(atGate(ctx.sb).code, 0);
  });
});

test('approval trust, round 1: every fact of the record is signed (approver, role, time, sequence, file, path)', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const orig = fs.readFileSync(stateFile(sb), 'utf-8');
    for (const [field, value] of [['approvedBy', 'Mallory'], ['approverRole', 'developer'], ['approvedAt', '2020-01-01T00:00:00.000Z'], ['seq', 2], ['prev', 'abc'], ['path', 'plan.md'], ['sha256', '0'.repeat(64)]]) {
      atEdit(sb, (s) => { Object.assign(s.stages[AT_IP].versions[0], { [field]: value }); });
      assert.equal(atGate(sb).code, 1, `${field} edited`);
      fs.writeFileSync(stateFile(sb), orig);
      assert.equal(atGate(sb).code, 0, `${field} restored`);
    }
  }, '--approver-role', 'admin');
});

test('approval trust, round 1: an older signed approval cannot be brought back after a newer one (flip, or delete the newer entries)', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    assert.equal(sb.run('new-version', '--stage', AT_IP, '--file', sb.write('plan2.md', '# a changed plan\n')).code, 0);
    assert.equal(atApprove(ctx).code, 0, 'the person approves v2');
    assert.equal(atEntry(sb, 2).seq, 2);
    assert.equal(atGate(sb).code, 0);
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    atEdit(sb, (s) => { const p = s.stages[AT_IP]; p.currentVersion = 1; p.status = 'approved'; p.versions[0].status = 'approved'; p.versions[1].status = 'superseded'; });
    const a = atGate(sb);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /newer approval/);
    fs.writeFileSync(stateFile(sb), saved);
    atEdit(sb, (s) => { const p = s.stages[AT_IP]; p.currentVersion = 1; p.status = 'approved'; p.versions = [{ ...p.versions[0], status: 'approved' }]; });
    assert.equal(atGate(sb).code, 1, 'the newer entries removed');
    fs.writeFileSync(stateFile(sb), saved);
    assert.equal(atGate(sb).code, 0, 'the real state still opens');
  });
});

test('approval trust, round 1: downgrades fail (drop seq, drop the signature, remove the register)', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    const heads = fs.readFileSync(atHeadsFile(ctx), 'utf-8');
    atEdit(sb, (s) => { delete s.stages[AT_IP].versions[0].seq; });
    assert.equal(atGate(sb).code, 1, 'seq removed turns a signed record into one with a different signed text');
    fs.writeFileSync(stateFile(sb), saved);
    atEdit(sb, (s) => { delete s.stages[AT_IP].versions[0].approvalSig; });
    assert.equal(atGate(sb).code, 1, 'signature removed');
    fs.writeFileSync(stateFile(sb), saved);
    fs.rmSync(atHeadsFile(ctx));
    const r = atGate(sb);
    assert.equal(r.code, 1, 'register removed');
    assert.match(r.out, /register|no record/i);
    fs.writeFileSync(atHeadsFile(ctx), heads);
    assert.equal(atGate(sb).code, 0);
  });
});

test('approval trust, round 1: an unsigned approval, a wrong Studio key and malformed records all fail, in plain words', () => {
  atFresh((ctx) => {
    const { sb } = ctx;
    delete process.env.ORKEST_APPROVAL_PRIVKEY;
    const noKey = sb.run('approve', '--stage', AT_IP, '--approved-by', 'Alice', '--approver-role', 'admin');
    assert.equal(noKey.code, 1);
    assert.match(noKey.out, /Studio/);
    const other = require('crypto').generateKeyPairSync('ed25519').privateKey;
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(other.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    try {
      const bad = sb.run('approve', '--stage', AT_IP, '--approved-by', 'Alice');
      assert.equal(bad.code, 1);
      assert.match(bad.out, /does not match/);
    } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
    assert.equal(atApprove(ctx).code, 0);
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    for (const seq of ['1', 1.5, -1, 0, null, [1], { a: 1 }, 2 ** 60, true]) {
      atEdit(sb, (s) => { s.stages[AT_IP].versions[0].seq = seq; });
      const g = atGate(sb);
      assert.equal(g.code, 1, JSON.stringify(seq));
      assert.doesNotMatch(g.out, atNoCrash);
      fs.writeFileSync(stateFile(sb), saved);
    }
    atEdit(sb, (s) => { s.stages[AT_IP].versions[0].note = 'x'; });
    assert.equal(atGate(sb).code, 0, 'an unknown extra field is ignored, not trusted');
    fs.writeFileSync(stateFile(sb), saved);
    assert.match(saved, /"approvedBy":\s*"Alice"/);
    fs.writeFileSync(stateFile(sb), saved.replace(/"approvedBy":\s*"Alice"/, '"approvedBy":"Alice","approvedBy":"Mallory"'));
    assert.equal(atGate(sb).code, 1, 'duplicate approvedBy: the last one wins and no longer matches');
    fs.writeFileSync(stateFile(sb), saved.slice(0, saved.length - 40));
    const trunc = atGate(sb);
    assert.equal(trunc.code, 1, 'truncated state');
    assert.doesNotMatch(trunc.out, atNoCrash);
  });
});

test('approval trust, round 1: a huge or garbled signature closes the gate quickly and without a crash', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    for (const sig of ['A'.repeat(5_000_000), '!!!not base64!!!', '', 'AAAA', 42]) {
      atEdit(sb, (s) => { s.stages[AT_IP].versions[0].approvalSig = sig; });
      const t = Date.now();
      const g = atGate(sb);
      assert.equal(g.code, 1, String(sig).slice(0, 20));
      assert.ok(Date.now() - t < 20000, 'quick');
      assert.doesNotMatch(g.out, atNoCrash);
      fs.writeFileSync(stateFile(sb), saved);
    }
    assert.equal(atGate(sb).code, 0);
  });
});

test('approval trust, round 1: the file replaced after approval closes the gate', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const file = atPlanFile(sb);
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, '# a different plan\n');
    const g = atGate(sb);
    assert.equal(g.code, 1);
    assert.match(g.out, /changed after/);
    fs.writeFileSync(file, bytes);
    assert.equal(atGate(sb).code, 0);
  });
});

test('approval trust, round 1: a production step needs the vault signature, and the record carries it', () => {
  atFresh((ctx) => {
    const { sb } = ctx;
    const vk = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw } });
    const none = atApprove(ctx, '--approver-role', 'admin');
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, /production step/);
    assert.equal(atEntry(sb).status, 'pending_approval', 'nothing was recorded');
    const bad = atApprove(ctx, '--vault-signature', atVaultSig(atVaultKey(), atFacts(ctx)));
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /vault's signature is not valid/);
    const ok = atApprove(ctx, '--approver-role', 'admin', '--vault-signature', atVaultSig(vk, atFacts(ctx)));
    assert.equal(ok.code, 0, ok.out);
    assert.match(atEntry(sb).vaultSig, /^vault:v1:/);
    assert.equal(atGate(sb).code, 0);
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    atEdit(sb, (s) => { delete s.stages[AT_IP].versions[0].vaultSig; });
    assert.equal(atGate(sb).code, 1, 'the vault signature removed from the record');
    fs.writeFileSync(stateFile(sb), saved);
    assert.equal(atGate(sb).code, 0);
  });
});

// ---- approval trust, round 2: a different attack set ----
function atRewriteRegister(ctx, edit, signer = ctx.privateKey) {
  const crypto = require('crypto');
  const ah = require('../approval_heads.js');
  const reg = JSON.parse(fs.readFileSync(atHeadsFile(ctx), 'utf-8'));
  edit(reg.heads);
  reg.sig = crypto.sign(null, Buffer.from(ah.textOf(reg.heads)), signer).toString('base64');
  fs.writeFileSync(atHeadsFile(ctx), JSON.stringify(reg));
}
// Plays a Studio whose key is in the wrong hands: the record is re-signed with a changed fact and the register follows, so only the gate's own rules can still refuse it.
function atResign(ctx, mutate) {
  const crypto = require('crypto');
  const ah = require('../approval_heads.js');
  const { sb } = ctx;
  let entry;
  atEdit(sb, (s) => {
    entry = s.stages[AT_IP].versions[0];
    mutate(entry);
    const text = JSON.stringify(['orkest-approval-v4', atSlug(sb), AT_IP, entry.version, entry.sha256, entry.approvedBy || '', entry.approvedAt, entry.path || '', entry.kind || '', entry.docs || '', s.engine, entry.upstream || [], entry.seq, entry.prev || '', entry.approverRole || '', entry.vaultSig || '']);
    entry.approvalSig = crypto.sign(null, Buffer.from(text), ctx.privateKey).toString('base64');
  });
  atRewriteRegister(ctx, (h) => { h[`${atSlug(sb)}/${AT_IP}`].sigHash = ah.sha256Hex(entry.approvalSig); });
}

test('approval trust, round 2: a vault signature made for another stage, version, person, file or project cannot be reused', () => {
  atFresh((ctx) => {
    const vk = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw } });
    const wrong = [{ stage: 'bpmn' }, { version: 2 }, { by: 'Mallory' }, { sha256: '0'.repeat(64) }, { slug: 'another-project' }];
    for (const over of wrong) {
      const r = atApprove(ctx, '--vault-signature', atVaultSig(vk, atFacts(ctx, over)));
      assert.equal(r.code, 1, JSON.stringify(over));
      assert.match(r.out, /vault's signature is not valid/);
    }
    assert.equal(atEntry(ctx.sb).status, 'pending_approval', 'nothing was recorded by any of them');
    assert.equal(atApprove(ctx, '--vault-signature', atVaultSig(vk, atFacts(ctx))).code, 0, 'the exact facts are accepted');
  });
});

test('approval trust, round 2: odd vault signature spellings (prefix, version, length, algorithm) are all refused and record nothing', () => {
  atFresh((ctx) => {
    const vk = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw } });
    const good = atVaultSig(vk, atFacts(ctx));
    const b64 = good.split(':')[2];
    const bad = [good.replace('vault:', 'VAULT:'), good.replace('vault:v1:', 'vault:v01:'), good.replace('vault:v1:', 'vault:v2:'), good.replace('vault:v1:', 'vault:v0:'),
      `vault:v1:${Buffer.alloc(64).toString('base64')}`, `vault:v1:${Buffer.alloc(63, 1).toString('base64')}`, `vault:v1:${b64.slice(0, -4)}`, `ed25519:${b64}`,
      `vault:v1:${'A'.repeat(20000)}`, 'vault:v1:', 'vault:v1:!!!', `${good}${good}`, '0'];
    for (const sig of bad) {
      const r = atApprove(ctx, '--vault-signature', sig);
      assert.equal(r.code, 1, sig.slice(0, 30));
      assert.doesNotMatch(r.out, atNoCrash);
    }
    const noValue = atApprove(ctx, '--vault-signature');
    assert.equal(noValue.code, 1);
    assert.match(noValue.out, /needs the signature text/);
    assert.equal(atEntry(ctx.sb).status, 'pending_approval');
    // Whitespace around the command-line value is trimmed; the record keeps the one canonical spelling.
    assert.equal(atApprove(ctx, '--vault-signature', ` ${good}\n`).code, 0);
    assert.equal(atEntry(ctx.sb).vaultSig, good);
  });
});

test('approval trust, round 2: key rotation keeps old approvals valid only while the old key version is listed', () => {
  atFresh((ctx) => {
    const { sb } = ctx;
    const k1 = atVaultKey();
    const k2 = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: k1.raw, 2: k2.raw } });
    assert.equal(atApprove(ctx, '--vault-signature', atVaultSig(k1, atFacts(ctx), 1)).code, 0, 'signed by key version 1');
    assert.equal(atGate(sb).code, 0);
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: k1.raw, 2: k2.raw, 3: atVaultKey().raw } });
    assert.equal(atGate(sb).code, 0, 'a newer key listed too');
    atVaultFile(ctx, { stages: [AT_IP], keys: { 2: k2.raw } });
    const g = atGate(sb);
    assert.equal(g.code, 1, 'the version that signed it is no longer listed');
    assert.match(g.out, /vault/);
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: k2.raw } });
    assert.equal(atGate(sb).code, 1, 'version 1 now names a different key');
  });
});

test('approval trust, round 2: the vault verification file cannot be removed, replaced or edited to open a production step', () => {
  atFresh((ctx) => {
    const { sb } = ctx;
    const vk = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw } });
    assert.equal(atApprove(ctx, '--vault-signature', atVaultSig(vk, atFacts(ctx))).code, 0);
    const file = path.join(ctx.home, 'vault-approval-keys.json');
    const keep = fs.readFileSync(file, 'utf-8');
    fs.rmSync(file);
    const gone = atGate(sb);
    assert.equal(gone.code, 1, 'file removed: the record carries a vault signature that can no longer be checked');
    assert.match(gone.out, /missing/);
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw }, signer: require('crypto').generateKeyPairSync('ed25519').privateKey });
    assert.equal(atGate(sb).code, 1, 'a file signed by another key');
    const edited = JSON.parse(keep);
    edited.productionStages = [];
    fs.writeFileSync(file, JSON.stringify(edited));
    assert.equal(atGate(sb).code, 1, 'production stages edited (its signature no longer holds)');
    for (const junk of ['', '{', '[]', 'null', JSON.stringify({ schema: 1, mode: 'central', productionStages: [], keys: {}, exportedAt: 'x', sig: 'AAAA' })]) {
      fs.writeFileSync(file, junk);
      const g = atGate(sb);
      assert.equal(g.code, 1, junk.slice(0, 20));
      assert.doesNotMatch(g.out, atNoCrash);
    }
    fs.writeFileSync(file, keep);
    assert.equal(atGate(sb).code, 0, 'the genuine file opens it again');
  });
});

test('approval trust, round 2: a step approved before the vault was set up stops standing once the vault marks it production', () => {
  atApproved((ctx) => {
    const vk = atVaultKey();
    atVaultFile(ctx, { stages: [AT_IP], keys: { 1: vk.raw } });
    const g = atGate(ctx.sb);
    assert.equal(g.code, 1);
    assert.match(g.out, /production step/);
  });
});

test('approval trust, round 2: a damaged, foreign or misdirected register closes the gate and blocks a new approval', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const keep = fs.readFileSync(atHeadsFile(ctx), 'utf-8');
    for (const junk of ['', '{', 'null', '[]', JSON.stringify({ schema: 1, heads: {}, sig: 'AAAA' }), JSON.stringify({ schema: 1, heads: { x: { version: 1 } }, sig: 'AAAA' })]) {
      fs.writeFileSync(atHeadsFile(ctx), junk);
      const g = atGate(sb);
      assert.equal(g.code, 1, junk.slice(0, 20));
      assert.match(g.out, /register/);
      assert.doesNotMatch(g.out, atNoCrash);
    }
    const again = atApprove(ctx);
    assert.equal(again.code, 1, 'a register that cannot be trusted is not overwritten by a new approval');
    assert.match(again.out, /Remove/);
    fs.writeFileSync(atHeadsFile(ctx), keep);
    atRewriteRegister(ctx, () => {}, require('crypto').generateKeyPairSync('ed25519').privateKey);
    assert.equal(atGate(sb).code, 1, 'a register signed by another key');
    fs.writeFileSync(atHeadsFile(ctx), keep);
    atRewriteRegister(ctx, (h) => { h['another-project/' + AT_IP] = h[`${atSlug(sb)}/${AT_IP}`]; delete h[`${atSlug(sb)}/${AT_IP}`]; });
    assert.match(atGate(sb).out, /no record/);
    fs.writeFileSync(atHeadsFile(ctx), keep);
    assert.equal(atGate(sb).code, 0);
  });
});

test('approval trust, round 2: the sequence only goes up, the chain names the approval before, and re-approving an old version retires the newer one', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const first = atEntry(sb).approvalSig;
    assert.equal(sb.run('new-version', '--stage', AT_IP, '--file', sb.write('plan2.md', '# a changed plan\n')).code, 0);
    assert.equal(atApprove(ctx).code, 0);
    assert.equal(atEntry(sb, 2).seq, 2);
    assert.equal(atEntry(sb, 2).prev, require('../approval_heads.js').sha256Hex(first), 'the chain names the signature before it');
    const back = r4ApproveWith(ctx, AT_IP, '--version', '1');
    assert.equal(back.code, 0, back.out);
    assert.equal(atEntry(sb, 1).seq, 3);
    assert.equal(atGate(sb).code, 0, 'the person chose version 1 again');
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    atEdit(sb, (s) => { const p = s.stages[AT_IP]; p.currentVersion = 2; p.status = 'approved'; p.versions[1].status = 'approved'; p.versions[0].status = 'superseded'; });
    const g = atGate(sb);
    assert.equal(g.code, 1, 'version 2 cannot stand again');
    assert.match(g.out, /newer approval/);
    fs.writeFileSync(stateFile(sb), saved);
  });
});

test('approval trust, round 2: clock skew is tolerated for minutes, not for an hour, and an unreadable time closes the gate', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    atResign(ctx, (e) => { e.approvedAt = new Date(Date.now() + 2 * 60 * 1000).toISOString(); });
    assert.equal(atGate(sb).code, 0, 'two minutes ahead is skew');
    atResign(ctx, (e) => { e.approvedAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); });
    const future = atGate(sb);
    assert.equal(future.code, 1);
    assert.match(future.out, /future/);
    for (const when of ['not a date', '', null, 12345]) {
      atResign(ctx, (e) => { e.approvedAt = when; });
      assert.equal(atGate(sb).code, 1, String(when));
    }
  });
});

test('approval trust, round 2: approving a later stage first is refused, and a copied approval proves nothing for another stage', () => {
  atFresh((ctx) => {
    const { sb } = ctx;
    const order = Object.keys(sb.state().stages);
    const later = order[order.indexOf(AT_IP) + 2];
    const early = sb.run('approve', '--stage', later, '--approved-by', 'Alice');
    assert.equal(early.code, 1, early.out);
    assert.equal(atApprove(ctx, '--approver-role', 'admin').code, 0);
    const e = atEntry(sb);
    atEdit(sb, (s) => {
      const t = s.stages[later];
      t.status = 'approved';
      t.currentVersion = 1;
      t.versions = [{ ...e, version: 1 }];
    });
    const next = order[order.indexOf(later) + 1];
    const g = sb.run('check-gate', '--stage', next);
    assert.equal(g.code, 1, g.out);
    assert.doesNotMatch(g.out, atNoCrash);
  });
});

test('approval trust, round 2: swapping the approved file for a link to other content closes the gate', (t) => {
  atApproved((ctx) => {
    const file = atPlanFile(ctx.sb);
    const bytes = fs.readFileSync(file);
    const other = path.join(path.dirname(file), 'other-content.md');
    fs.writeFileSync(other, '# something else\n');
    fs.rmSync(file);
    try { fs.symlinkSync(other, file, 'file'); } catch (e) { fs.writeFileSync(file, bytes); t.skip(`no permission to create a symbolic link here (${e && e.code})`); return; }
    const g = atGate(ctx.sb);
    assert.equal(g.code, 1, g.out);
    fs.rmSync(file);
    fs.writeFileSync(file, bytes);
    assert.equal(atGate(ctx.sb).code, 0);
  });
});

test('approval trust, round 2: a gate answer belongs to one instant: a newer approval ends it, and the register is the one place that says which is newest', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const before = fs.readFileSync(stateFile(sb), 'utf-8');
    assert.equal(atGate(sb).code, 0);
    assert.equal(sb.run('new-version', '--stage', AT_IP, '--file', sb.write('plan2.md', '# changed\n')).code, 0);
    assert.equal(atApprove(ctx).code, 0);
    fs.writeFileSync(stateFile(sb), before);
    assert.equal(atGate(sb).code, 1, 'the state as it was a moment ago no longer opens anything');
  });
});

test('approval trust, round 2: many approvals registered at once all land, and the register stays valid', async () => {
  const crypto = require('crypto');
  const { spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-heads-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const module_ = path.join(__dirname, '..', 'approval_heads.js');
  const job = (i) => new Promise((resolve) => {
    const code = `const c=require('crypto');require(process.env.M).record({slug:'p'+process.env.I,stage:'s',version:1,seq:1,sha256:'a',sigHash:'b',privateKey:c.createPrivateKey(process.env.K)});`;
    const p = spawn(process.execPath, ['-e', code], { env: { ...process.env, M: module_, I: String(i), K: pem, ORKEST_STUDIO_HOME: home }, stdio: 'pipe' });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => resolve({ c, err }));
  });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => job(i)));
  assert.deepEqual(results.filter((r) => r.c !== 0), [], 'no writer failed');
  const before = process.env.ORKEST_STUDIO_HOME;
  process.env.ORKEST_STUDIO_HOME = home;
  try {
    const reg = require('../approval_heads.js').load();
    assert.equal(reg.state, 'ok');
    assert.equal(reg.heads.size, 10, 'none was lost to a race');
    assert.equal(fs.existsSync(path.join(home, 'approval-heads.lock')), false, 'the lock is released');
  } finally { if (before === undefined) delete process.env.ORKEST_STUDIO_HOME; else process.env.ORKEST_STUDIO_HOME = before; }
});

test('approval trust, round 2: a hard link to other content, and a record path that leaves the project, close the gate', () => {
  atApproved((ctx) => {
    const { sb } = ctx;
    const file = atPlanFile(sb);
    const bytes = fs.readFileSync(file);
    const other = path.join(path.dirname(file), 'other-content.md');
    fs.writeFileSync(other, '# something else\n');
    fs.rmSync(file);
    fs.linkSync(other, file);
    assert.equal(atGate(sb).code, 1, 'a hard link with other content');
    fs.rmSync(file);
    fs.writeFileSync(file, bytes);
    assert.equal(atGate(sb).code, 0);
    const outside = path.join(sb.root, 'outside.md');
    fs.writeFileSync(outside, bytes);
    const saved = fs.readFileSync(stateFile(sb), 'utf-8');
    for (const p of [`../${path.basename(outside)}`, outside, '..\outside.md', '/etc/hosts']) {
      atEdit(sb, (s) => { s.stages[AT_IP].versions[0].path = p; });
      const g = atGate(sb);
      assert.equal(g.code, 1, p);
      assert.doesNotMatch(g.out, atNoCrash);
      fs.writeFileSync(stateFile(sb), saved);
    }
    assert.equal(atGate(sb).code, 0);
  });
});

// ============================== gap 2: a code stage is complete only when Studio recorded it ==============================
// Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section "Gap 2". The migration engine's first stage (inventory-graph) is a code stage with a gate and
// no upstream document, so the signed-mode project stays small. The gate is a stand-in that answers with the exit code written in the project (like the code-phase stand-in above).
const G2_STAGE = 'inventory-graph';
const G2_NEXT = 'assessment';
function g2Tree() {
  const tree = copiedGateTree();
  const dir = path.join(tree.root, '.claude', 'skills', 'migrate-pipeline', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const shared = path.join(tree.root, 'apps', 'studio', 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'apps', 'studio', 'shared', 'types.ts'), path.join(shared, 'types.ts'));
  fs.writeFileSync(path.join(dir, 'graph_gate.py'), [
    'import sys', 'from pathlib import Path', 'args = sys.argv[1:]', 'project = Path(args[args.index("--project") + 1])',
    'if (project / ".gate-mutate").exists():', '    p = project / "resources" / "p.bpmn"', '    p.write_text(p.read_text() + "<!-- changed while the gate ran -->")',
    'try:', '    code = int((project / ".gate-exit").read_text().strip())', 'except (OSError, ValueError):', '    code = 1',
    'print("stand-in graph gate exits", code)', 'sys.exit(code)', '',
  ].join('\n'));
  return tree;
}
const g2Exit = (sb, code) => fs.writeFileSync(path.join(sb.project, '.gate-exit'), String(code));
const g2Edit = (sb, change) => { const s = JSON.parse(fs.readFileSync(stateFile(sb), 'utf-8')); change(s); fs.writeFileSync(stateFile(sb), JSON.stringify(s)); };
const g2Gate = (sb) => sb.run('check-gate', '--stage', G2_NEXT);
const g2NoCrash = /TypeError|at .*\.js:\d+/;
function g2Signed(fn, { exit = 0, tree = g2Tree } = {}) {
  const crypto = require('crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-home-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const before = { home: process.env.ORKEST_STUDIO_HOME, brd: process.env.BRD_DIR, secret: process.env.ORKEST_AGENT_SECRET, key: process.env.ORKEST_APPROVAL_PRIVKEY };
  process.env.ORKEST_STUDIO_HOME = home;
  process.env.BRD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brd-'));
  delete process.env.ORKEST_AGENT_SECRET;
  delete process.env.ORKEST_APPROVAL_PRIVKEY;
  try {
    const sb = sandbox('Order Fulfilment', tree().engine);
    const created = sb.run('init', '--engine', 'migration', '--name', sb.name, '--engine-version', '8.9');
    assert.equal(created.code, 0, created.out);
    attest(sb, privateKey);
    receipt(sb, G2_STAGE);
    g2Exit(sb, exit);
    const pem = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    const asStudio = (...args) => { process.env.ORKEST_APPROVAL_PRIVKEY = pem; try { return sb.run(...args); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; } };
    fn({ sb, home, privateKey, publicKey, asStudio });
  } finally {
    for (const [k, v] of [['ORKEST_STUDIO_HOME', before.home], ['BRD_DIR', before.brd], ['ORKEST_AGENT_SECRET', before.secret], ['ORKEST_APPROVAL_PRIVKEY', before.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
function g2Completed(fn) {
  g2Signed((ctx) => {
    assert.equal(ctx.asStudio('start', '--stage', G2_STAGE).code, 0);
    const c = ctx.asStudio('complete', '--stage', G2_STAGE, '--summary', 'graph built');
    assert.equal(c.code, 0, c.out);
    assert.equal(g2Gate(ctx.sb).code, 0, 'a real Studio completion opens the next stage');
    fn(ctx);
  });
}
const g2Completion = (sb) => sb.state().stages[G2_STAGE].completion;

test('gap 2: under Studio signatures, a completion Studio recorded opens the next stage and carries a signed record', () => {
  g2Completed(({ sb, home }) => {
    const c = g2Completion(sb);
    assert.ok(c && typeof c.sig === 'string' && c.revision === 1 && c.seq === 1, JSON.stringify(c));
    assert.equal(c.gate, '.claude/skills/migrate-pipeline/scripts/graph_gate.py');
    assert.ok(fs.existsSync(path.join(home, 'approval-heads.json')), 'the register holds the head');
  });
});

test('gap 2: the agent cannot complete a code stage itself: without the key the command is refused and nothing is marked', () => {
  g2Signed(({ sb, asStudio }) => {
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    const r = sb.run('complete', '--stage', G2_STAGE);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Studio records/);
    assert.doesNotMatch(r.out, g2NoCrash);
    assert.equal(sb.state().stages[G2_STAGE].status, 'in_progress');
    assert.equal(g2Gate(sb).code, 1);
  });
});

test('gap 2 attack: writing status "complete" into the state file opens nothing', () => {
  g2Signed(({ sb, asStudio }) => {
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    g2Edit(sb, (s) => { s.stages[G2_STAGE].status = 'complete'; s.stages[G2_STAGE].revisions = [{ revision: 1, at: 'x', summary: 'forged', commit: null }]; });
    const g = g2Gate(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /Studio did not record|completion/);
    assert.doesNotMatch(g.out, g2NoCrash);
  });
});

test('gap 2 attack: a forged or foreign-signed completion record opens nothing', () => {
  g2Completed(({ sb }) => {
    const good = JSON.parse(JSON.stringify(g2Completion(sb)));
    const crypto = require('crypto');
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    const text = JSON.stringify(['orkest-complete-v1', path.basename(sb.project), G2_STAGE, 1, 1, '', good.completedAt, good.gate, good.gateSha256 || '', good.inputSha256 || '', 'migration', good.upstream || []]);
    for (const [name, sig] of [['garbage', 'AAAA'], ['another key', crypto.sign(null, Buffer.from(text), other).toString('base64')], ['empty', ''], ['not a string', 7]]) {
      g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = { ...good, sig }; });
      const g = g2Gate(sb);
      assert.equal(g.code, 1, name);
      assert.doesNotMatch(g.out, g2NoCrash, name);
    }
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = good; });
    assert.equal(g2Gate(sb).code, 0, 'the genuine record opens it again');
  });
});

test('gap 2 attack: every signed fact of the completion is bound (revision, sequence, time, gate, chain, upstream)', () => {
  g2Completed(({ sb }) => {
    const good = JSON.parse(JSON.stringify(g2Completion(sb)));
    for (const [field, value] of [['revision', 2], ['seq', 2], ['completedAt', '2020-01-01T00:00:00.000Z'], ['gate', '.claude/skills/orkest-core/scripts/true.py'], ['gateSha256', '0'.repeat(64)], ['prev', 'ab'], ['upstream', [['x', 1, 'y']]]]) {
      g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = { ...good, [field]: value }; });
      assert.equal(g2Gate(sb).code, 1, field);
    }
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = good; });
    assert.equal(g2Gate(sb).code, 0);
  });
});

test('gap 2 attack: a failing gate records nothing even with the key; the stage stays open', () => {
  g2Signed(({ sb, home, asStudio }) => {
    g2Exit(sb, 1);
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    const r = asStudio('complete', '--stage', G2_STAGE);
    assert.equal(r.code, 1, r.out);
    assert.equal(sb.state().stages[G2_STAGE].completion, undefined);
    assert.equal(sb.state().stages[G2_STAGE].status, 'in_progress');
    assert.equal(fs.existsSync(path.join(home, 'approval-heads.json')), false, 'no head was written');
  });
});

test('gap 2 attack: an older genuine completion cannot be put back after a newer one (resurrection)', () => {
  g2Completed(({ sb, asStudio }) => {
    const first = JSON.parse(JSON.stringify(g2Completion(sb)));
    const r = asStudio('record-revision', '--stage', G2_STAGE, '--summary', 'second pass');
    assert.equal(r.code, 0, r.out);
    const second = g2Completion(sb);
    assert.equal(second.revision, 2);
    assert.equal(second.seq, 2);
    assert.equal(g2Gate(sb).code, 0);
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = first; });
    assert.equal(g2Gate(sb).code, 1, 'the older record is genuine but no longer the newest');
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = first; s.stages[G2_STAGE].revisions = s.stages[G2_STAGE].revisions.slice(0, 1); });
    assert.equal(g2Gate(sb).code, 1, 'with the newer revision deleted as well');
  });
});

test('gap 2 attack: record-revision needs Studio too, and it runs the gate again (no unchecked "complete" by revision)', () => {
  g2Completed(({ sb, asStudio }) => {
    const refused = sb.run('record-revision', '--stage', G2_STAGE, '--summary', 'sneaky');
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /Studio records/);
    g2Exit(sb, 1);
    const failing = asStudio('record-revision', '--stage', G2_STAGE, '--summary', 'gate now red');
    assert.equal(failing.code, 1, failing.out);
    assert.equal(g2Completion(sb).revision, 1, 'nothing newer was recorded');
  });
});

test('gap 2 attack: deleting or damaging the register closes the gate (fail closed), restoring it opens it', () => {
  g2Completed(({ sb, home }) => {
    const reg = path.join(home, 'approval-heads.json');
    const saved = fs.readFileSync(reg, 'utf-8');
    fs.rmSync(reg);
    assert.equal(g2Gate(sb).code, 1, 'register removed');
    fs.writeFileSync(reg, '{not json');
    assert.equal(g2Gate(sb).code, 1, 'register damaged');
    fs.writeFileSync(reg, saved);
    assert.equal(g2Gate(sb).code, 0);
  });
});

test('gap 2 attack: a completion cannot be moved to another project (the folder is signed)', () => {
  g2Completed(({ sb }) => {
    const stolen = JSON.parse(JSON.stringify(g2Completion(sb)));
    const other = sandbox('Second Project', g2Tree().engine);
    assert.equal(other.run('init', '--engine', 'migration', '--name', other.name, '--engine-version', '8.9').code, 0);
    attest(other, require('crypto').generateKeyPairSync('ed25519').privateKey);
    other.runStrict('start', '--stage', G2_STAGE);
    g2Edit(other, (s) => { s.stages[G2_STAGE].status = 'complete'; s.stages[G2_STAGE].completion = stolen; s.stages[G2_STAGE].revisions = [{ revision: 1, at: 'x', summary: 's', commit: null }]; });
    const g = other.run('check-gate', '--stage', G2_NEXT);
    assert.equal(g.code, 1, g.out);
  });
});

test('gap 2 attack: malformed completion records close the gate without a crash', () => {
  g2Completed(({ sb }) => {
    const good = JSON.parse(JSON.stringify(g2Completion(sb)));
    const bad = [null, 'text', 7, [], { ...good, seq: '1' }, { ...good, seq: -1 }, { ...good, seq: 1.5 }, { ...good, revision: 0 }, { ...good, upstream: 'x' }, { ...good, upstream: [null] },
      { ...good, completedAt: 'tomorrow' }, { ...good, sig: 'A'.repeat(100000) }, { ...good, gate: { a: 1 } }];
    for (const c of bad) {
      g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = c; });
      const g = g2Gate(sb);
      assert.equal(g.code, 1, JSON.stringify(c).slice(0, 80));
      assert.doesNotMatch(g.out, g2NoCrash, JSON.stringify(c).slice(0, 80));
    }
  });
});

test('gap 2 attack: a completion dated in the future is refused even when Studio signed it (clock skew limit)', () => {
  g2Signed(({ sb, privateKey }) => {
    const crypto = require('crypto');
    const heads = require('../approval_heads.js');
    assert.equal(sb.runStrict('start', '--stage', G2_STAGE).code, 0);
    const slug = path.basename(sb.project);
    const completedAt = new Date(Date.now() + 3600 * 1000).toISOString();
    const text = JSON.stringify(['orkest-complete-v1', slug, G2_STAGE, 1, 1, '', completedAt, '.claude/skills/migrate-pipeline/scripts/graph_gate.py', '', '', 'migration', []]);
    const sig = crypto.sign(null, Buffer.from(text), privateKey).toString('base64');
    heads.record({ slug, stage: G2_STAGE, version: 1, seq: 1, sha256: heads.sha256Hex(text), sigHash: heads.sha256Hex(sig), privateKey });
    g2Edit(sb, (s) => { const st = s.stages[G2_STAGE]; st.status = 'complete'; st.revisions = [{ revision: 1, at: 'x', summary: 's', commit: null }]; st.completion = { revision: 1, seq: 1, prev: '', completedAt, gate: '.claude/skills/migrate-pipeline/scripts/graph_gate.py', gateSha256: '', upstream: [], sig }; });
    const g = g2Gate(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /future/);
  });
});

test('gap 2: revoke-unsigned reopens a code stage that is marked complete without a Studio completion', () => {
  g2Signed(({ sb, asStudio }) => {
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    g2Edit(sb, (s) => { s.stages[G2_STAGE].status = 'complete'; s.stages[G2_STAGE].revisions = [{ revision: 1, at: 'x', summary: 'forged', commit: null }]; });
    const r = sb.run('revoke-unsigned');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(G2_STAGE));
    assert.notEqual(sb.state().stages[G2_STAGE].status, 'complete');
  });
});

test('gap 2: without Studio on the computer (local mode) a code stage completes as it always did', () => {
  const before = { home: process.env.ORKEST_STUDIO_HOME, brd: process.env.BRD_DIR };
  process.env.ORKEST_STUDIO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
  try {
    const sb = sandbox('Order Fulfilment', g2Tree().engine);
    assert.equal(sb.run('init', '--engine', 'migration', '--name', sb.name, '--engine-version', '8.9').code, 0);
    receipt(sb, G2_STAGE); g2Exit(sb, 0);
    assert.equal(sb.run('start', '--stage', G2_STAGE).code, 0);
    const c = sb.run('complete', '--stage', G2_STAGE);
    assert.equal(c.code, 0, c.out);
    assert.equal(sb.state().stages[G2_STAGE].completion, undefined, 'nothing is signed where nothing can sign');
    assert.equal(g2Gate(sb).code, 0);
  } finally { if (before.home === undefined) delete process.env.ORKEST_STUDIO_HOME; else process.env.ORKEST_STUDIO_HOME = before.home; }
});

// ---- gap 2, attack round 2: binding to the sources, changes while the gate runs, hostile configuration and environment ----
const G2_TREE_CONFIG = () => path.join(copiedGateTree().root, 'configuration', 'gate-trust.json');
// A completion bound to the sources of the migration kind (resources/, app/): the configuration is part of the tree copy, restored afterwards.
function g2Bound(fn) {
  const file = G2_TREE_CONFIG();
  const saved = fs.readFileSync(file, 'utf-8');
  const cfg = JSON.parse(saved);
  cfg.completionSources = { ...(cfg.completionSources || {}), [G2_STAGE]: 'migration' };
  fs.writeFileSync(file, JSON.stringify(cfg));
  try {
    g2Signed((ctx) => {
      fs.mkdirSync(path.join(ctx.sb.project, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(ctx.sb.project, 'resources', 'p.bpmn'), '<bpmn/>');
      fn({ ...ctx, config: file, boundConfig: JSON.stringify(cfg) });
    });
  } finally { fs.writeFileSync(file, saved); }
}
function g2BoundCompleted(fn) {
  g2Bound((ctx) => {
    assert.equal(ctx.asStudio('start', '--stage', G2_STAGE).code, 0);
    const c = ctx.asStudio('complete', '--stage', G2_STAGE, '--summary', 'graph built');
    assert.equal(c.code, 0, c.out);
    assert.equal(g2Gate(ctx.sb).code, 0);
    fn(ctx);
  });
}

test('gap 2 round 2: a completion is bound to the sources the gate judged; changing them afterwards closes the stage until Studio completes it again', () => {
  g2BoundCompleted(({ sb, asStudio }) => {
    assert.match(g2Completion(sb).inputSha256, /^[0-9a-f]{64}$/, 'the hash of the sources is in the signed record');
    fs.appendFileSync(path.join(sb.project, 'resources', 'p.bpmn'), '<!-- a change after the check -->');
    const closed = g2Gate(sb);
    assert.equal(closed.code, 1, closed.out);
    assert.match(closed.out, /sources changed/);
    assert.doesNotMatch(closed.out, g2NoCrash);
    const again = asStudio('record-revision', '--stage', G2_STAGE, '--summary', 'after the change');
    assert.equal(again.code, 0, again.out);
    assert.equal(g2Gate(sb).code, 0, 'a new completion fits the new sources');
    fs.writeFileSync(path.join(sb.project, 'app-added.txt'), 'outside the roots');
    assert.equal(g2Gate(sb).code, 0, 'a file outside the configured roots is not part of the binding');
    fs.mkdirSync(path.join(sb.project, 'app'), { recursive: true });
    fs.writeFileSync(path.join(sb.project, 'app', 'new.txt'), 'inside a root');
    assert.equal(g2Gate(sb).code, 1, 'a new file inside a root is a change');
  });
});

test('gap 2 round 2: sources that change WHILE the gate runs are refused (the verdict is for neither state) and nothing is signed', () => {
  g2Bound(({ sb, asStudio }) => {
    fs.writeFileSync(path.join(sb.project, '.gate-mutate'), 'yes');
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    const r = asStudio('complete', '--stage', G2_STAGE);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /changed while/);
    assert.equal(sb.state().stages[G2_STAGE].completion, undefined);
    assert.equal(sb.state().stages[G2_STAGE].status, 'in_progress');
    fs.rmSync(path.join(sb.project, '.gate-mutate'));
    assert.equal(asStudio('complete', '--stage', G2_STAGE).code, 0, 'once nothing changes during the run it records');
  });
});

test('gap 2 round 2: deleting or editing the binding configuration can only close the gate, never open one', () => {
  g2BoundCompleted(({ sb, config, boundConfig }) => {
    fs.rmSync(config);
    assert.equal(g2Gate(sb).code, 1, 'configuration removed: the signed hash no longer matches an unbound stage');
    fs.writeFileSync(config, '{not json');
    assert.equal(g2Gate(sb).code, 1, 'configuration damaged');
    const cfg = JSON.parse(boundConfig);
    delete cfg.completionSources[G2_STAGE];
    fs.writeFileSync(config, JSON.stringify(cfg));
    assert.equal(g2Gate(sb).code, 1, 'binding switched off by hand');
    fs.writeFileSync(config, boundConfig);
    assert.equal(g2Gate(sb).code, 0, 'restored');
  });
});

test('gap 2 round 2: a completion that claims no gate, or hides the sources hash, does not fit a stage that has them', () => {
  g2BoundCompleted(({ sb }) => {
    const good = JSON.parse(JSON.stringify(g2Completion(sb)));
    for (const edit of [{ inputSha256: '' }, { inputSha256: undefined }, { gate: '' }, { inputSha256: 'f'.repeat(64) }]) {
      g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = { ...good, ...edit }; });
      assert.equal(g2Gate(sb).code, 1, JSON.stringify(edit));
    }
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = good; });
    assert.equal(g2Gate(sb).code, 0);
  });
});

test('gap 2 round 2: a huge list of upstream entries is refused without hashing or crashing (denial of service on the check)', () => {
  g2Completed(({ sb }) => {
    const good = JSON.parse(JSON.stringify(g2Completion(sb)));
    g2Edit(sb, (s) => { s.stages[G2_STAGE].completion = { ...good, upstream: Array.from({ length: 200000 }, (_, i) => ['x', i, 'y']) }; });
    const started = Date.now();
    const g = g2Gate(sb);
    assert.equal(g.code, 1, g.out.slice(0, 200));
    assert.doesNotMatch(g.out, g2NoCrash);
    assert.ok(Date.now() - started < 20000, 'answered quickly');
  });
});

test('gap 2 round 2: the engine refuses to complete with a key that is not the one Studio published, or one that is not a key', () => {
  g2Signed(({ sb }) => {
    assert.equal(sb.runStrict('start', '--stage', G2_STAGE).code, 0);
    const other = Buffer.from(require('crypto').generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    for (const [name, key] of [['another key', other], ['not base64 pem', 'not-a-key'], ['truncated', other.slice(0, 40)], ['empty-ish', ' ']]) {
      process.env.ORKEST_APPROVAL_PRIVKEY = key;
      let r;
      try { r = sb.run('complete', '--stage', G2_STAGE); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
      assert.equal(r.code, 1, name);
      assert.doesNotMatch(r.out, g2NoCrash, name);
      assert.equal(sb.state().stages[G2_STAGE].completion, undefined, name);
    }
  });
});

test('gap 2 round 2: a forged completion that only fits a folder the agent made up is closed by the real Studio folder', () => {
  // KNOWN BOUNDARY (spec, "Gap 2"): an engine command the agent runs itself can be pointed at another Studio folder through ORKEST_STUDIO_HOME, and then answers for that folder. Every step
  // that decides something (complete, record-revision, approve) runs in Studio's own process and environment, where this forgery is refused: that is what is checked here.
  g2Signed(({ sb, asStudio }) => {
    const crypto = require('crypto');
    const heads = require('../approval_heads.js');
    assert.equal(asStudio('start', '--stage', G2_STAGE).code, 0);
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-own-home-'));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(mine, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
    const slug = path.basename(sb.project);
    const completedAt = new Date().toISOString();
    const text = JSON.stringify(['orkest-complete-v1', slug, G2_STAGE, 1, 1, '', completedAt, '.claude/skills/migrate-pipeline/scripts/graph_gate.py', '', '', 'migration', []]);
    const sig = crypto.sign(null, Buffer.from(text), privateKey).toString('base64');
    const before = process.env.ORKEST_STUDIO_HOME;
    process.env.ORKEST_STUDIO_HOME = mine;
    try { heads.record({ slug, stage: G2_STAGE, version: 1, seq: 1, sha256: heads.sha256Hex(text), sigHash: heads.sha256Hex(sig), privateKey }); } finally { process.env.ORKEST_STUDIO_HOME = before; }
    g2Edit(sb, (s) => { const st = s.stages[G2_STAGE]; st.status = 'complete'; st.revisions = [{ revision: 1, at: 'x', summary: 's', commit: null }]; st.completion = { revision: 1, seq: 1, prev: '', completedAt, gate: '.claude/skills/migrate-pipeline/scripts/graph_gate.py', gateSha256: '', inputSha256: '', upstream: [], sig }; });
    const real = g2Gate(sb);
    assert.equal(real.code, 1, 'the real Studio folder refuses it');
    // and Studio's own process (which holds the real key) refuses to build on it
    const next = asStudio('record-revision', '--stage', G2_STAGE, '--summary', 'built on a forgery');
    assert.equal(next.code, 0, next.out);
    assert.notEqual(sb.state().stages[G2_STAGE].completion.sig, sig, 'Studio replaced the forged record with its own');
    fs.rmSync(mine, { recursive: true, force: true });
  });
});

test('gap 2 round 2: after a rollback the stage cannot be flipped back to complete once its sources changed', () => {
  g2BoundCompleted(({ sb }) => {
    const rolled = sb.run('rollback', '--stage', G2_STAGE);
    assert.equal(rolled.code, 0, rolled.out);
    assert.notEqual(sb.state().stages[G2_STAGE].status, 'complete');
    fs.appendFileSync(path.join(sb.project, 'resources', 'p.bpmn'), '<!-- reworked -->');
    g2Edit(sb, (s) => { s.stages[G2_STAGE].status = 'complete'; });
    const g = g2Gate(sb);
    assert.equal(g.code, 1, g.out);
  });
});


// ============================== skipping a stage needs a person's signature ==============================
// Design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section "Skipping a stage". Under Studio's signatures a stage counts as skipped only when Studio recorded
// a skip record AFTER a person approved it in Studio; the agent's own `skip` is refused, and a status written into the state file opens nothing. To keep the project small the tests use a
// COPY of the engine in which the first stages of the migration pipeline are skippable (the engine's real lists are unchanged: forms and the test migration sit deep in the pipeline).
const SK_STAGE = 'inventory-graph';
const SK_DOC = 'assessment';
let skTreeCache = null;
function skTree() {
  if (skTreeCache) return skTreeCache;
  const base = g2Tree();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-tree-'));
  fs.cpSync(base.root, root, { recursive: true });
  const engine = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
  const enginesFile = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engines.js');
  const from = "skippable: ['forms', 'test-migration'],";
  const src = fs.readFileSync(enginesFile, 'utf-8');
  assert.ok(src.includes(from), 'the migration engine lists its skippable stages');
  fs.writeFileSync(enginesFile, src.replace(from, "skippable: ['inventory-graph', 'assessment', 'forms', 'test-migration'],"));
  skTreeCache = { root, engine };
  return skTreeCache;
}
const skSigned = (fn, opts = {}) => g2Signed(fn, { ...opts, tree: skTree });
const SK_PERSON = ['--skipped-by', 'alice', '--skipper-role', 'admin'];
const SK_REASON = 'No inventory is needed for this project';
const skStudio = (ctx, stage = SK_STAGE, reason = SK_REASON, extra = SK_PERSON) => ctx.asStudio('skip', '--stage', stage, '--reason', reason, ...extra);
const skRecord = (sb, stage = SK_STAGE) => sb.state().stages[stage].skip;
const skNext = (sb) => sb.run('check-gate', '--stage', SK_DOC);   // the stage right after the first one
const skNext2 = (sb) => sb.run('check-gate', '--stage', 'models');  // the stage after the first two
const skTextOf = (sb, stage, s) => JSON.stringify(['orkest-skip-v1', path.basename(sb.project), stage, s.seq, s.prev || '', s.skippedAt, s.reason, s.skippedBy, s.skipperRole || '', 'migration', s.upstream || []]);
const skSignWith = (key, text) => require('crypto').sign(null, Buffer.from(text), key).toString('base64');
const skSkipped = (fn) => skSigned((ctx) => {
  const r = skStudio(ctx);
  assert.equal(r.code, 0, r.out);
  const d = skStudio(ctx, SK_DOC, 'The assessment is not needed either');
  assert.equal(d.code, 0, d.out);
  assert.equal(skNext2(ctx.sb).code, 0, 'two Studio-recorded skips open the stage after them');
  fn(ctx);
});

test('skip: the agent cannot skip a stage itself under Studio signatures: the command is refused in plain words and nothing is marked', () => {
  skSigned(({ sb }) => {
    const r = sb.run('skip', '--stage', SK_STAGE, '--reason', 'looks unneeded');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /person/);
    assert.match(r.out, /Studio/);
    assert.match(r.out, /Nothing was skipped/);
    assert.doesNotMatch(r.out, g2NoCrash);
    assert.equal(sb.state().stages[SK_STAGE].status, 'not_started');
    assert.equal(skNext(sb).code, 1);
  });
});

test('skip: a skip Studio recorded for a person opens the next stage and carries a signed record naming the person, the role and the reason', () => {
  skSigned((ctx) => {
    const r = skStudio(ctx);
    assert.equal(r.code, 0, r.out);
    const st = ctx.sb.state().stages[SK_STAGE];
    assert.equal(st.status, 'skipped');
    const s = st.skip;
    assert.ok(s && typeof s.sig === 'string' && s.seq === 1 && s.reason === SK_REASON && s.skippedBy === 'alice' && s.skipperRole === 'admin', JSON.stringify(s));
    assert.equal(st.skipReason, SK_REASON);
    assert.ok(fs.existsSync(path.join(ctx.home, 'approval-heads.json')), 'the register holds the head');
    assert.equal(skNext(ctx.sb).code, 0, 'the stage after the skipped one opens');
  });
});

test('skip: where Studio signatures are not in force the command behaves as before (no person, no signature)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-empty-'));
  const before = { home: process.env.ORKEST_STUDIO_HOME, key: process.env.ORKEST_APPROVAL_PRIVKEY };
  process.env.ORKEST_STUDIO_HOME = home;
  delete process.env.ORKEST_APPROVAL_PRIVKEY;
  try {
    const sb = sandbox('Order Fulfilment', skTree().engine);
    assert.equal(sb.run('init', '--engine', 'migration', '--name', sb.name, '--engine-version', '8.9').code, 0);
    const r = sb.run('skip', '--stage', SK_STAGE, '--reason', 'not needed');
    assert.equal(r.code, 0, r.out);
    assert.equal(sb.state().stages[SK_STAGE].status, 'skipped');
    assert.equal(sb.run('check-gate', '--stage', SK_DOC).code, 0);
  } finally { for (const [k, v] of [['ORKEST_STUDIO_HOME', before.home], ['ORKEST_APPROVAL_PRIVKEY', before.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('skip attack: writing status "skipped" into the state file opens nothing (and a made-up reason does not help)', () => {
  skSigned(({ sb }) => {
    g2Edit(sb, (s) => { s.stages[SK_STAGE].status = 'skipped'; s.stages[SK_STAGE].skipReason = 'The person said so'; });
    const g = skNext(sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /skipped, but/);
    assert.doesNotMatch(g.out, g2NoCrash);
  });
});

test('skip attack: a stage that is not skippable is refused even for Studio, and so is a stage that is already complete', () => {
  skSigned((ctx) => {
    const no = skStudio(ctx, 'models');
    assert.equal(no.code, 1, no.out);
    assert.match(no.out, /cannot be skipped/);
    assert.equal(ctx.asStudio('start', '--stage', SK_STAGE).code, 0);
    assert.equal(ctx.asStudio('complete', '--stage', SK_STAGE, '--summary', 'built').code, 0);
    const done = skStudio(ctx);
    assert.equal(done.code, 1, done.out);
    assert.match(done.out, /complete/);
    assert.equal(ctx.sb.state().stages[SK_STAGE].status, 'complete');
    assert.equal(ctx.sb.state().stages[SK_STAGE].skip, undefined);
  });
});

test('skip attack: Studio\'s skip needs the person, the role and a plain reason; anything else records nothing', () => {
  skSigned((ctx) => {
    const bad = [
      ['no person', SK_REASON, ['--skipper-role', 'admin']],
      ['no role', SK_REASON, ['--skipped-by', 'alice']],
      ['role in capitals', SK_REASON, ['--skipped-by', 'alice', '--skipper-role', 'Admin']],
      ['role with a space', SK_REASON, ['--skipped-by', 'alice', '--skipper-role', 'a b']],
      ['person with a line break', SK_REASON, ['--skipped-by', 'al\nice', '--skipper-role', 'admin']],
      ['empty reason', '   ', SK_PERSON],
      ['reason with a line break', 'first\nsecond', SK_PERSON],
      ['reason with a control character', 'a\u0007b', SK_PERSON],
      ['reason starting with a dash', '-rf', SK_PERSON],
      ['a reason of 501 characters', 'x'.repeat(501), SK_PERSON],
    ];
    for (const [label, reason, extra] of bad) {
      const r = skStudio(ctx, SK_STAGE, reason, extra);
      assert.equal(r.code, 1, `${label}: ${r.out}`);
      assert.doesNotMatch(r.out, g2NoCrash, label);
      assert.equal(ctx.sb.state().stages[SK_STAGE].status, 'not_started', label);
    }
    const none = ctx.asStudio('skip', '--stage', SK_STAGE, ...SK_PERSON);
    assert.equal(none.code, 1, 'no reason at all is refused (under signatures the person\'s reason is required): ' + none.out);
  });
});

// ---------------------------------------------- round 1 ----------------------------------------------
test('skip attack round 1: a forged, garbage or foreign-signed skip record opens nothing', () => {
  skSigned(({ sb }) => {
    const crypto = require('crypto');
    const forged = { seq: 1, prev: '', skippedAt: new Date().toISOString(), reason: 'trust me', skippedBy: 'alice', skipperRole: 'admin', upstream: [] };
    const attacker = crypto.generateKeyPairSync('ed25519').privateKey;
    for (const [label, sig] of [['garbage', 'AAAA'], ['empty', ''], ['foreign key', skSignWith(attacker, skTextOf(sb, SK_STAGE, forged))], ['very long', 'A'.repeat(5000)]]) {
      g2Edit(sb, (s) => { s.stages[SK_STAGE].status = 'skipped'; s.stages[SK_STAGE].skipReason = forged.reason; s.stages[SK_STAGE].skip = { ...forged, sig }; });
      const g = skNext(sb);
      assert.equal(g.code, 1, `${label}: ${g.out}`);
      assert.doesNotMatch(g.out, g2NoCrash, label);
    }
  });
});

test('skip attack round 1: every signed fact of the skip is bound (reason, person, role, sequence, chain, time, upstream)', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const good = JSON.parse(JSON.stringify(ctx.sb.state().stages[SK_STAGE]));
    const mutate = {
      reason: (st) => { st.skip.reason = 'Another reason'; st.skipReason = 'Another reason'; },
      skippedBy: (st) => { st.skip.skippedBy = 'mallory'; },
      skipperRole: (st) => { st.skip.skipperRole = 'developer'; },
      seq: (st) => { st.skip.seq = 2; },
      prev: (st) => { st.skip.prev = 'ab'.repeat(32); },
      skippedAt: (st) => { st.skip.skippedAt = '2020-01-01T00:00:00.000Z'; },
      upstream: (st) => { st.skip.upstream = [['models', 1, 'x']]; },
    };
    for (const [field, change] of Object.entries(mutate)) {
      g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE] = JSON.parse(JSON.stringify(good)); change(s.stages[SK_STAGE]); });
      const g = skNext(ctx.sb);
      assert.equal(g.code, 1, `${field}: ${g.out}`);
    }
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE] = JSON.parse(JSON.stringify(good)); });
    assert.equal(skNext(ctx.sb).code, 0, 'the untouched record stands');
  });
});

test('skip attack round 1: the reason the person approved is the reason shown (editing the shown reason closes the gate)', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE].skipReason = 'Something the person never saw'; });
    const g = skNext(ctx.sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /reason/);
  });
});

test('skip attack round 1: a valid skip replayed for another project or for another stage opens nothing', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const record = JSON.parse(JSON.stringify(ctx.sb.state().stages[SK_STAGE]));
    // another stage of the same project
    g2Edit(ctx.sb, (s) => { s.stages[SK_DOC] = { ...s.stages[SK_DOC], status: 'skipped', skipReason: record.skipReason, skip: record.skip }; });
    assert.equal(ctx.sb.run('check-gate', '--stage', 'models').code, 1, 'the record of one stage does not skip another');
    // another project with the same Studio key
    const other = sandbox('Other Shop', skTree().engine);
    assert.equal(other.run('init', '--engine', 'migration', '--name', other.name, '--engine-version', '8.9').code, 0);
    attest(other, ctx.privateKey);
    g2Edit(other, (s) => { s.stages[SK_STAGE] = { ...s.stages[SK_STAGE], status: 'skipped', skipReason: record.skipReason, skip: record.skip }; });
    const g = other.run('check-gate', '--stage', SK_DOC);
    assert.equal(g.code, 1, g.out);
  });
});

test('skip attack round 1: an older genuine skip cannot be put back after a newer record of the stage (resurrection)', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const old = JSON.parse(JSON.stringify(ctx.sb.state().stages[SK_STAGE]));
    // the person's skip is undone (the stage is open again) and the stage is then really completed by Studio
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE] = { ...s.stages[SK_STAGE], status: 'not_started', skipReason: undefined }; });
    assert.equal(ctx.asStudio('start', '--stage', SK_STAGE).code, 0);
    assert.equal(ctx.asStudio('complete', '--stage', SK_STAGE, '--summary', 'built after all').code, 0);
    // the agent restores the old skip over the completed stage
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE] = old; });
    const g = skNext(ctx.sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /newer/);
  });
});

test('skip attack round 1: a missing or damaged register of heads closes the gate; restoring it opens it again', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const reg = path.join(ctx.home, 'approval-heads.json');
    const keep = fs.readFileSync(reg, 'utf-8');
    fs.rmSync(reg);
    assert.equal(skNext(ctx.sb).code, 1, 'register deleted');
    fs.writeFileSync(reg, '{not json');
    assert.equal(skNext(ctx.sb).code, 1, 'register damaged');
    fs.writeFileSync(reg, keep.replace(/"sigHash": "[0-9a-f]{64}"/, '"sigHash": "' + '0'.repeat(64) + '"'));
    assert.equal(skNext(ctx.sb).code, 1, 'register edited');
    fs.writeFileSync(reg, keep);
    assert.equal(skNext(ctx.sb).code, 0, 'the real register stands');
  });
});

test('skip attack round 1: a skip given with the wrong key records nothing', () => {
  skSigned((ctx) => {
    const crypto = require('crypto');
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(other.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    let r;
    try { r = ctx.sb.run('skip', '--stage', SK_STAGE, '--reason', SK_REASON, ...SK_PERSON); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; }
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /does not match/);
    assert.equal(ctx.sb.state().stages[SK_STAGE].status, 'not_started');
  });
});

// ---------------------------------------------- round 2 (a different set) ----------------------------------------------
test('skip attack round 2: the stage after a skipped stage stands on that skip: undoing the first skip closes the second', () => {
  skSkipped((ctx) => {
    // the agent opens the first stage again (it only closes gates) and Studio completes it for real
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE].status = 'not_started'; delete s.stages[SK_STAGE].skipReason; });
    assert.equal(skNext2(ctx.sb).code, 1, 'the first stage is open again, so the later ones are closed');
    assert.equal(ctx.asStudio('start', '--stage', SK_STAGE).code, 0);
    assert.equal(ctx.asStudio('complete', '--stage', SK_STAGE, '--summary', 'built').code, 0);
    const g = skNext2(ctx.sb);
    assert.equal(g.code, 1, 'the assessment skip was recorded on a skipped first stage, not on this completed one: ' + g.out);
    assert.match(g.out, /earlier stage|not what this skip was recorded on|skipped, but/);
  });
});

test('skip attack round 2: a stage that is already skipped cannot be skipped again with another reason (no reason swap)', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const again = skStudio(ctx, SK_STAGE, 'A different reason');
    assert.equal(again.code, 1, again.out);
    assert.equal(ctx.sb.state().stages[SK_STAGE].skip.reason, SK_REASON);
  });
});

test('skip attack round 2: a reason that looks like record syntax cannot move a field (the record is signed as a whole)', () => {
  skSigned((ctx) => {
    const sneaky = '","admin","2099-01-01","';
    assert.equal(skStudio(ctx, SK_STAGE, sneaky).code, 0);
    assert.equal(skNext(ctx.sb).code, 0, 'a plain string, stored as one');
    g2Edit(ctx.sb, (s) => { const k = s.stages[SK_STAGE].skip; k.skippedBy = `alice${sneaky}`; k.reason = 'x'; s.stages[SK_STAGE].skipReason = 'x'; });
    assert.equal(skNext(ctx.sb).code, 1, 'moving text between fields changes the signed text');
  });
});

test('skip attack round 2: an agent that points the engine at a Studio folder of its own makes a record that Studio\'s real folder rejects', () => {
  skSigned((ctx) => {
    const crypto = require('crypto');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'attacker-home-'));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
    const real = { home: process.env.ORKEST_STUDIO_HOME };
    process.env.ORKEST_STUDIO_HOME = home;
    process.env.ORKEST_APPROVAL_PRIVKEY = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    try { ctx.sb.run('skip', '--stage', SK_STAGE, '--reason', 'self-made', ...SK_PERSON); } finally { delete process.env.ORKEST_APPROVAL_PRIVKEY; process.env.ORKEST_STUDIO_HOME = real.home; }
    const g = skNext(ctx.sb);
    assert.equal(g.code, 1, 'whatever the made-up folder accepted, the real Studio folder does not: ' + g.out);
  });
});

test('skip attack round 2: two skips of the same stage at the same moment leave one valid record', async () => {
  const { spawn } = require('child_process');
  await new Promise((resolve, reject) => {
    try {
      skSigned((ctx) => {
        const pem = Buffer.from(ctx.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
        const baseEnv = { ...process.env };
        const env = { ...baseEnv, ORKEST_APPROVAL_PRIVKEY: pem };
        const engine = skTree().engine;
        // The harness restores the environment when this callback returns, so the final gate check below uses the environment captured here.
        const gateNow = () => require('child_process').spawnSync(process.execPath, [engine, 'check-gate', '--stage', SK_DOC, '--project', ctx.sb.project], { encoding: 'utf-8', env: baseEnv });
        const launch = (reason) => new Promise((done) => {
          const c = spawn(process.execPath, [engine, 'skip', '--stage', SK_STAGE, '--reason', reason, ...SK_PERSON, '--project', ctx.sb.project], { env });
          let out = '';
          c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
          c.on('close', (code) => done({ code, out }));
        });
        Promise.all([launch('first reason'), launch('second reason')]).then(([a, b]) => {
          try {
            assert.ok(a.code === 0 || b.code === 0, 'at least one skip is recorded: ' + a.out + b.out);
            const st = ctx.sb.state().stages[SK_STAGE];
            assert.equal(st.status, 'skipped');
            assert.ok(['first reason', 'second reason'].includes(st.skip.reason));
            assert.equal(gateNow().status, 0, 'whichever record stands, it verifies against the register');
            resolve();
          } catch (e) { reject(e); }
        });
      });
    } catch (e) { reject(e); }
  });
});

test('skip attack round 2: a skip recorded without signatures before Studio was set up stops standing until a person approves it again (revoke-unsigned)', () => {
  skSigned((ctx) => {
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE].status = 'skipped'; s.stages[SK_STAGE].skipReason = 'skipped in the old days'; });
    assert.equal(skNext(ctx.sb).code, 1, 'an unsigned skip no longer opens the next stage');
    const r = ctx.sb.run('revoke-unsigned');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(SK_STAGE));
    assert.equal(ctx.sb.state().stages[SK_STAGE].status, 'not_started');
    assert.equal(skStudio(ctx).code, 0, 'a person can approve it now');
    assert.equal(skNext(ctx.sb).code, 0);
  });
});

test('skip attack round 2: skip, open again and skip again chains the records by sequence; the first one can never stand again', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0);
    const first = JSON.parse(JSON.stringify(ctx.sb.state().stages[SK_STAGE]));
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE].status = 'not_started'; delete s.stages[SK_STAGE].skipReason; });
    assert.equal(skStudio(ctx, SK_STAGE, 'Skipped again, with new facts').code, 0);
    const second = ctx.sb.state().stages[SK_STAGE].skip;
    assert.equal(second.seq, 2);
    assert.match(second.prev, /^[0-9a-f]{64}$/);
    assert.equal(skNext(ctx.sb).code, 0);
    g2Edit(ctx.sb, (s) => { s.stages[SK_STAGE] = first; });
    const g = skNext(ctx.sb);
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, /newer/);
  });
});

test('skip attack round 2: a document stage that is waiting for approval, approved or in any state but "not started" cannot be skipped by Studio either', () => {
  skSigned((ctx) => {
    assert.equal(skStudio(ctx).code, 0, 'the stage before it is skipped for real');
    for (const status of ['pending_approval', 'approved', 'in_progress', 'complete', 'skipped']) {
      g2Edit(ctx.sb, (st) => { st.stages[SK_DOC].status = status; delete st.stages[SK_DOC].skip; });
      const r = skStudio(ctx, SK_DOC, 'Not needed');
      assert.equal(r.code, 1, `${status}: ${r.out}`);
      assert.match(r.out, /only a stage that has not been started|cannot be skipped|not yet approved/, status);
      assert.doesNotMatch(r.out, g2NoCrash, status);
      assert.equal(ctx.sb.state().stages[SK_DOC].skip, undefined, `${status}: nothing was recorded`);
    }
    g2Edit(ctx.sb, (st) => { st.stages[SK_DOC].status = 'stale'; });
    assert.equal(skStudio(ctx, SK_DOC, 'Out of date and not needed').code, 0, 'a stale stage may be skipped');
  });
});
