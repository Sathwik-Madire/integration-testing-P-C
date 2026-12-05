import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { approvePlan, pegaStages } from '../src/pega-stages.js';
import { bootstrapApplies, type BootstrapInput } from '../src/bootstrap.js';
import { projectSnapshot } from '../src/snapshot.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

function build() {
  env = makeEnv();
  const bootstrapped: BootstrapInput[] = [];
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }]);
  const settings = claudeSettings({ camundaVersion: null });
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => [], undefined, undefined, undefined, async (input) => { bootstrapped.push(input); return null; });
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
  return { spawned, runner, bootstrapped, post: (url: string) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN), get: (url: string) => request(app).get(url).set('Host', TEST_HOST) };
}

const GRAPH_JSON = JSON.stringify({ graph_type: 'pega_application_graph', workflows: [{ flow_name: 'ORDER_FLOW', nodes: [], edges: [] }] });

/** A Pega project with a written plan, approved or not. */
/** `engine` is the target chosen when the project was created; null is a project made before targets existed. */
function pegaProject(approved: boolean, name = 'Cable Connect 1', engine: string | null = null) {
  env.store.create('cable-connect-1', name, engine === null ? {} : { engine });
  env.store.update('cable-connect-1', { pega: true });
  const dir = env.store.projectPath('cable-connect-1');
  const docs = path.join(dir, 'pega-to-camunda', 'docs');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'implementation-plan.md'), '# Plan\n\n## Decisions\nQ1: use a DMN table.\n');
  fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'output'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'implementation-report.md'), '# Report\n');
  fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'output', 'graph'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'graph_results.json'), GRAPH_JSON);
  if (approved) expect(approvePlan(dir)).toBe('ok');
  return dir;
}
const C8 = 'pega-camunda8';
const C7 = 'pega-camunda7';
const url = '/api/projects/cable-connect-1/pega-to-camunda/build';
const openai = { enabled: true, provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const later = (ms = 50) => new Promise((res) => setTimeout(res, ms));

describe('POST /projects/:slug/pega-to-camunda/build', () => {
  it('refuses while the plan is not approved and changes nothing', async () => {
    const { post } = build();
    pegaProject(false);
    const r = await post(url).send({ target: C8, engineVersion: '8.9' });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('Approve the implementation plan');
    expect(env.store.get('cable-connect-1').engine).toBeNull();
    expect(env.store.get('cable-connect-1').pegaHandedOver).toBeFalsy();
    expect(fs.existsSync(path.join(env.store.brdPath('cable-connect-1'), 'pega-implementation-plan.md'))).toBe(false);
    expect(fs.existsSync(path.join(env.store.brdPath('cable-connect-1'), 'pega-graph.json'))).toBe(false);
  });

  it('still hands over when the project has no graph file, and copies only the sources that exist', async () => {
    const { post } = build();
    const dir = pegaProject(true);
    fs.rmSync(path.join(dir, 'pega-to-camunda', 'output', 'graph'), { recursive: true });
    expect((await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } })).status).toBe(201);
    expect(fs.existsSync(path.join(env.store.brdPath('cable-connect-1'), 'pega-graph.json'))).toBe(false);
    expect(fs.existsSync(path.join(env.store.brdPath('cable-connect-1'), 'pega-implementation-plan.md'))).toBe(true);
  });

  it('refuses a project that is not a Pega project', async () => {
    const { post } = build();
    env.store.create('cable-connect-1', 'Plain', {});
    expect((await post(url).send({ target: C8, engineVersion: '8.9' })).status).toBe(400);
  });

  it('refuses while a run is active', async () => {
    const { post, runner } = build();
    pegaProject(true);
    runner.busy = () => true;
    expect((await post(url).send({ target: C8, engineVersion: '8.9' })).status).toBe(409);
    expect(env.store.get('cable-connect-1').engine).toBeNull();
  });

  it('needs a version from the engine list, and creates nothing without one', async () => {
    const { post } = build();
    pegaProject(true);
    expect((await post(url).send({})).status).toBe(400);
    expect((await post(url).send({ target: C8, engineVersion: '8.5' })).status).toBe(400);
    expect(env.store.get('cable-connect-1').engine).toBeNull();
  });

  it('refuses a renamed project, whose folder would no longer match the generation state', async () => {
    const { post } = build();
    pegaProject(true);
    env.store.update('cable-connect-1', { name: 'Something else' });
    const r = await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    expect(r.status).toBe(409);
    expect(env.store.get('cable-connect-1').engine).toBeNull();
  });

  it.each(['8.6', '8.7'])('refuses an agentic workflow on Camunda %s', async (version) => {
    const { post } = build();
    pegaProject(true);
    const r = await post(url).send({ target: C8, engineVersion: version, agentic: openai });
    expect(r.status).toBe(400);
    expect(env.store.get('cable-connect-1').engine).toBeNull();
  });

  it('carries the facts a person added beside the Pega graph over to the BRD copy, so Stage 1 and the report count them', async () => {
    const { post } = build();
    const dir = pegaProject(true);
    const facts = JSON.stringify({ schema: 1, facts: [{ kind: 'sla', provenance: 'person', source: 'Typed in Studio', quote: 'Due in 2 days', values: { deadline: '2 days' } }] });
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'pega-operational-facts.json'), facts);
    const r = await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    expect(r.status).toBe(201);
    expect(fs.readFileSync(path.join(env.store.brdPath('cable-connect-1'), 'pega-operational-facts.json'), 'utf-8')).toBe(facts);
  });

  it('turns the same project into a Camunda build, seeded with the plan, and starts the build', async () => {
    const { post, get, spawned, bootstrapped } = build();
    const dir = pegaProject(true);
    env.store.update('cable-connect-1', { sessionId: 'old-pega-session', agentId: 'claude', lastRunSucceeded: true });
    const r = await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ slug: 'cable-connect-1', name: 'Cable Connect 1', created: true });
    // One project, one folder: no second project exists.
    expect(env.store.list().map((p) => p.slug)).toEqual(['cable-connect-1']);
    expect(env.store.get('cable-connect-1')).toMatchObject({ engine: C8, engineVersion: '8.9', schemaVersion: 2, agentic: { enabled: false }, pega: true, pegaHandedOver: true, lastRunSucceeded: false });
    const brd = env.store.brdPath('cable-connect-1');
    expect(fs.readFileSync(path.join(brd, 'pega-implementation-plan.md'), 'utf-8')).toContain('## Decisions');
    expect(fs.existsSync(path.join(brd, 'pega-implementation-report.md'))).toBe(true);
    // The graph is copied byte for byte under the name the extraction tool picks up; the original stays.
    expect(fs.readFileSync(path.join(brd, 'pega-graph.json'), 'utf-8')).toBe(GRAPH_JSON);
    expect(fs.existsSync(path.join(dir, 'pega-to-camunda', 'output', 'graph', 'graph_results.json'))).toBe(true);
    // The Pega files stay where they were.
    expect(fs.existsSync(path.join(dir, 'pega-to-camunda', 'docs', 'implementation-plan.md'))).toBe(true);
    // The normal Camunda run started, told not to re-ask the plan's decisions.
    await later();
    expect(spawned.calls).toHaveLength(1);
    const prompt = spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];
    expect(prompt).toContain('pega-implementation-plan.md');
    expect(prompt).toContain('pega-graph.json');
    expect(prompt).toContain('already is the Camunda 8 implementation plan');
    expect(prompt).toContain('do NOT write a second plan');
    expect(prompt).toContain('Handed over from Pega');
    expect(prompt).toContain('--engine-version 8.9');
    // The runner treats it as a normal new Camunda build: it is bootstrapped (engine.js init) and no Pega lock applies.
    expect(bootstrapped).toHaveLength(1);
    expect(bootstrapApplies(bootstrapped[0])).toBe(true);
    expect(bootstrapped[0].pega).toBeUndefined();
    expect(bootstrapped[0].pegaHandedOver).toBe(true);
    // It is a Camunda project in the list now, not a Pega one.
    const list = (await get('/api/projects')).body as { slug: string; pega?: boolean; engine: string }[];
    expect(list.find((p) => p.slug === 'cable-connect-1')).toMatchObject({ engine: C8 });
    expect(list.find((p) => p.slug === 'cable-connect-1')?.pega).toBeUndefined();
  });

  it('freezes the Pega graph and plan after the hand-over, so the Camunda copy of the plan cannot go stale', async () => {
    const { post } = build();
    pegaProject(true);
    expect((await post(url).send({ target: C8, engineVersion: '8.9' })).status).toBe(201);
    const planBefore = fs.readFileSync(path.join(env.store.projectPath('cable-connect-1'), 'pega-to-camunda', 'docs', 'implementation-plan.md'), 'utf-8');
    for (const tail of ['plan/generate', 'plan/approve', 'runs']) {
      const r = await post(`/api/projects/cable-connect-1/pega-to-camunda/${tail}`);
      expect(r.status, tail).toBe(409);
      expect(r.body.error, tail).toContain('frozen');
    }
    expect(fs.readFileSync(path.join(env.store.projectPath('cable-connect-1'), 'pega-to-camunda', 'docs', 'implementation-plan.md'), 'utf-8')).toBe(planBefore);
  });

  it('is idempotent: a second call changes nothing and starts nothing', async () => {
    const { post, spawned } = build();
    pegaProject(true);
    await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    const again = await post(url).send({ target: C8, engineVersion: '8.10' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ slug: 'cable-connect-1', created: false });
    expect(env.store.get('cable-connect-1').engineVersion).toBe('8.9');
    await later();
    expect(spawned.calls).toHaveLength(1);
  });

  it('keeps no Pega chat lock on later runs of the handed-over project', async () => {
    const { post, spawned } = build();
    pegaProject(true);
    await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    await later(150);
    const r = await post('/api/projects/cable-connect-1/messages').send({ text: 'Add a rejection path.' });
    expect(r.status).toBe(202);
    await later(150);
    for (const call of spawned.calls) expect(call.args.join(' ')).not.toContain('pega-to-camunda/**');
  });
});

describe('the rows of a Pega project', () => {
  it('are three before the hand-over, and say how to start the build once the plan is approved', () => {
    build();
    const dir = pegaProject(false);
    expect(pegaStages(dir).map((s) => s.id)).toEqual(['graph', 'implementation-plan', 'camunda-build']);
    expect(pegaStages(dir)[2]).toMatchObject({ label: 'Build', status: 'pending', note: 'Starts after the plan is approved' });
    approvePlan(dir);
    expect(pegaStages(dir)[2].note).toContain('press the build button');
    expect(pegaStages(dir, C7)[2].label).toBe('Build on Camunda 7');
  });

  it('are the two Pega steps as history followed by the Camunda stages after the hand-over', async () => {
    const { post } = build();
    pegaProject(true);
    await post(url).send({ target: C8, engineVersion: '8.9', agentic: { enabled: false } });
    const rows = projectSnapshot(env.store, 'cable-connect-1').stages;
    expect(rows.slice(0, 3).map((s) => [s.id, s.label, s.status])).toEqual([['pega-graph', 'Pega graph', 'done'], ['pega-plan', 'Pega plan', 'done'], ['implementation-plan', 'Plan', expect.any(String)]]);
    expect(rows.some((s) => s.id === 'camunda-build')).toBe(false);
    expect(new Set(rows.map((s) => s.id)).size).toBe(rows.length);
  });
});

describe('the target of a Pega project', () => {
  it('uses the target stored at creation and needs none in the request', async () => {
    const { post } = build();
    pegaProject(true, 'Cable Connect 1', C8);
    const r = await post(url).send({ engineVersion: '8.9', agentic: { enabled: false } });
    expect(r.status).toBe(201);
    expect(env.store.get('cable-connect-1')).toMatchObject({ engine: C8, schemaVersion: 2 });
  });

  it('refuses a request that names another target than the one fixed at creation', async () => {
    const { post } = build();
    pegaProject(true, 'Cable Connect 1', C8);
    const r = await post(url).send({ target: C7, engineVersion: '7.24.0' });
    expect(r.status).toBe(409);
    expect(env.store.get('cable-connect-1').pegaHandedOver).toBeFalsy();
  });

  it('asks a project made before targets existed to choose one: no silent default', async () => {
    const { post } = build();
    pegaProject(true);
    const r = await post(url).send({ engineVersion: '8.9', agentic: { enabled: false } });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('Choose what to build on: Camunda 8 or Camunda 7');
    expect(env.store.get('cable-connect-1')).toMatchObject({ engine: null });
    expect(env.store.get('cable-connect-1').pegaHandedOver).toBeFalsy();
  });

  it.each(['camunda', 'camunda7', 'temporal', 'migration', 'nonsense'])('refuses "%s" as a target: only an engine that starts from Pega is one', async (target) => {
    const { post } = build();
    pegaProject(true);
    expect((await post(url).send({ target, engineVersion: '8.9' })).status).toBe(400);
    expect(env.store.get('cable-connect-1').pegaHandedOver).toBeFalsy();
  });

  it('builds on Camunda 7 with its own version, no agentic question, and the plan kept as source data', async () => {
    const { post, spawned, bootstrapped } = build();
    pegaProject(true, 'Cable Connect 1', C7);
    expect((await post(url).send({ engineVersion: '8.9' })).status).toBe(400);
    expect((await post(url).send({ engineVersion: '7.24.0', agentic: { enabled: false } })).status).toBe(400);
    expect(env.store.get('cable-connect-1').pegaHandedOver).toBeFalsy();
    const r = await post(url).send({ engineVersion: '7.24.0' });
    expect(r.status).toBe(201);
    expect(env.store.get('cable-connect-1')).toMatchObject({ engine: C7, engineVersion: '7.24.0', agentic: null, pegaHandedOver: true, schemaVersion: 2 });
    await later();
    const prompt = spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];
    expect(prompt).toContain('/build-pega-camunda7-e2e');
    expect(prompt).toContain('--engine-version 7.24.0');
    expect(prompt).toContain('did NOT register the Pega plan');
    expect(prompt).toContain('`mapping`');
    expect(prompt).not.toContain('do NOT write a second plan');
    expect(bootstrapped).toHaveLength(1);
    expect(bootstrapped[0]).toMatchObject({ engine: C7, pegaHandedOver: true });
    expect(bootstrapApplies(bootstrapped[0])).toBe(true);
  });

  it('shows the Pega rows ahead of the own stages of the engine, read from the registry, for both engines', async () => {
    for (const [engine, version, first] of [[C8, '8.9', 'implementation-plan'], [C7, '7.24.0', 'mapping']] as const) {
      const { post } = build();
      pegaProject(true, 'Cable Connect 1', engine);
      await post(url).send({ engineVersion: version, ...(engine === C8 ? { agentic: { enabled: false } } : {}) });
      const rows = projectSnapshot(env.store, 'cable-connect-1').stages;
      expect(rows.slice(0, 3).map((s) => s.id)).toEqual(['pega-graph', 'pega-plan', first]);
      env.cleanup();
    }
  });
});
