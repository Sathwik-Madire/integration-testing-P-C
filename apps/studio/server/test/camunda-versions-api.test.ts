import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { CamundaInstall } from '../src/camunda-install.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, REPO_ROOT, settle, type FakeRun, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;
const TABLE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8')) as { default: string; versions: { id: string }[] };
const IDS = TABLE.versions.map((v) => v.id);

function build(options: { runs?: FakeRun[]; camundaVersion?: string | null; installs?: CamundaInstall[] } = {}) {
  env = makeEnv();
  const spawned = fakeSpawn(options.runs ?? []);
  const settings = claudeSettings({ camundaVersion: options.camundaVersion ?? null });
  const installs = options.installs ?? [];
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => installs);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => installs });
  return {
    spawned,
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
  };
}

const createProject = (post: ReturnType<typeof build>['post']) => post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
const send = (post: ReturnType<typeof build>['post'], body: object) => post('/api/projects/loan-approval/messages').send({ text: 'Build it', ...body });
type EngineInfo = { id: string; versions: { id: string; label: string }[]; defaultVersion: string | null };

describe('GET /api/config versions', () => {
  it('lists 8.6 to 8.10 for Camunda, from the version table, with nothing preselected', async () => {
    const engines = (await build().get('/api/config')).body.engines as EngineInfo[];
    const camunda = engines.find((e) => e.id === 'camunda')!;
    expect(camunda.versions.map((v) => v.id)).toEqual(['8.6', '8.7', '8.8', '8.9', '8.10']);
    expect(camunda.versions.map((v) => v.id)).toEqual(IDS);
    expect(camunda.defaultVersion).toBeNull();
  });

  it('preselects only the version chosen in Settings; one the table dropped preselects nothing (no default is substituted)', async () => {
    expect(((await build({ camundaVersion: '8.7' }).get('/api/config')).body.engines as EngineInfo[]).find((e) => e.id === 'camunda')!.defaultVersion).toBe('8.7');
    expect(((await build({ camundaVersion: '7.1' }).get('/api/config')).body.engines as EngineInfo[]).find((e) => e.id === 'camunda')!.defaultVersion).toBeNull();
  });

  it('gives the migration the versions it can convert to, and no agentic option', async () => {
    const engines = (await build().get('/api/config')).body.engines as EngineInfo[];
    expect(engines.find((e) => e.id === 'migration')).toMatchObject({ versions: [{ id: '8.8', label: '8.8' }, { id: '8.9', label: '8.9' }, { id: '8.10', label: '8.10' }], defaultVersion: '8.9' });
  });
});

describe('GET /api/settings/camunda', () => {
  it('answers null for the chosen version while Settings holds none, for both Camunda 8 and 7', async () => {
    const res = await build().get('/api/settings/camunda');
    expect(res.body.defaultVersion).toBeNull();
    expect(res.body.camunda7.defaultVersion).toBeNull();
  });

  it('answers the versions, the preselected one and what detection found, and runs nothing', async () => {
    const installs = [{ version: '8.9.19', minor: '8.9', dir: 'C:/Camunda/c8run', runnable: true }];
    const { get, spawned } = build({ installs, camundaVersion: '8.9' });
    const res = await get('/api/settings/camunda');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ versions: IDS.map((id) => ({ id, label: id })), defaultVersion: '8.9', installs });
    // The Camunda 7 side lists its table (7.24.0) and its default; the installs it finds depend on the computer, so only their shape is checked.
    expect(res.body.camunda7).toMatchObject({ versions: [{ id: '7.24.0', label: '7.24.0' }], defaultVersion: null });
    expect(Array.isArray(res.body.camunda7.installs)).toBe(true);
    expect(spawned.calls).toHaveLength(0);
  });

  it('says nothing is installed as an empty list', async () => {
    expect((await build().get('/api/settings/camunda')).body.installs).toEqual([]);
  });
});

describe('the Camunda version sent with the first message', () => {
  it('is kept on the project and reaches the command and the first prompt', async () => {
    const { post, spawned } = build({ runs: [{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }] });
    await createProject(post);
    expect((await send(post, { engine: 'camunda', engineVersion: '8.9' })).status).toBe(202);
    await settle();
    expect(env.store.get('loan-approval').engineVersion).toBe('8.9');
    const prompt = spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];
    expect(prompt.split('\n')[0]).toMatch(/--engine-version 8\.9$/);
    expect(prompt).toContain('Camunda version: 8.9 (chosen by the user; do not ask)');
  });

  it('keeps the first choice for good', async () => {
    const { post } = build({ runs: [{ lines: [ev.result()] }, { lines: [ev.result()] }] });
    await createProject(post);
    await send(post, { engine: 'camunda', engineVersion: '8.7' });
    await settle();
    expect((await send(post, { engine: 'camunda', engineVersion: '8.10' })).status).toBe(202);
    await settle();
    expect(env.store.get('loan-approval').engineVersion).toBe('8.7');
  });

  it.each([
    ['the migration engine, which has its own page', { engine: 'migration', engineVersion: '8.9' }],
    ['the engine the agent decides', { engine: 'auto', engineVersion: '8.9' }],
    ['a version the table does not list', { engine: 'camunda', engineVersion: '8.5' }],
    ['a version that is not text', { engine: 'camunda', engineVersion: 8.9 }],
  ])('refuses a version for %s with a plain 400 and logs nothing', async (_name, body) => {
    const { post, spawned } = build();
    await createProject(post);
    const before = env.hub.read('loan-approval').length;
    const res = await send(post, body);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(env.hub.read('loan-approval')).toHaveLength(before);
    expect(env.store.get('loan-approval').engineVersion).toBeNull();
    expect(spawned.calls).toHaveLength(0);
  });

  it('is absent for a project that never chose one, and an old project record loads without it', async () => {
    const { post } = build();
    await createProject(post);
    expect(env.store.get('loan-approval').engineVersion).toBeNull();
    const file = path.join(env.store.brdPath('loan-approval'), '.studio.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf-8'));
    delete old.engineVersion;
    fs.writeFileSync(file, JSON.stringify(old));
    expect(env.store.get('loan-approval').engineVersion).toBeNull();
  });
});

describe('the old Camunda 8 Run path setting', () => {
  it('is gone from the configuration: STUDIO_C8RUN_PATH is no longer read', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(loadConfig({ STUDIO_C8RUN_PATH: 'C:/somewhere/c8run.exe' })).not.toHaveProperty('c8runPath');
  });
});
