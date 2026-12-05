import request from 'supertest';
import { agentHeadersFor, TEST_AGENT_TOKENS } from './agent-test-secret.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { CamundaInstall } from '../src/camunda-install.js';
import type { Probe, RuntimeDeps, RuntimeFamily } from '../src/runtime.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const C8: CamundaInstall = { version: '8.9.19', minor: '8.9', dir: 'C:/camunda/c8run', runnable: true };
const C7: CamundaInstall = { version: '7.24.0', minor: '7.24', dir: 'C:/camunda/camunda-bpm-run-7.24.0', runnable: true };

/** A computer with one runtime that is up or down; every start and stop is recorded and none is real. */
function fakeRuntime(up: Partial<Record<RuntimeFamily, boolean>> = {}) {
  const running: Record<RuntimeFamily, boolean> = { c8: up.c8 ?? false, c7: up.c7 ?? false };
  const calls: string[] = [];
  const deps: RuntimeDeps = {
    installs: (family) => (family === 'c8' ? [C8] : [C7]),
    processes: () => [],
    runStop: (family) => (calls.push(`stop ${family}`), (running[family] = false), true),
    kill: (pid) => void calls.push(`kill ${pid}`),
    probe: async (family): Promise<Probe> => ({ up: running[family], version: running[family] ? (family === 'c8' ? '8.9.19' : '7.24.0') : null }),
    portBusy: async () => running.c8 || running.c7,
    start: (family, install, startEnv) => (calls.push(`start ${family} ${install.version} ${JSON.stringify(startEnv)}`), void (running[family] = true)),
    port: () => 8080,
    sleep: async () => {},
  };
  return { deps, calls, running };
}

function build(options: { up?: Partial<Record<RuntimeFamily, boolean>> } = {}) {
  env = makeEnv();
  const runtime = fakeRuntime(options.up);
  const settings = claudeSettings();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => settings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], runtimeDeps: runtime.deps, agentTokens: TEST_AGENT_TOKENS });
  return {
    runtime,
    get: (url: string) => request(app).get(url).set('Host', TEST_HOST).set(agentHeadersFor(url)),
    post: (url: string) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).set(agentHeadersFor(url)),
  };
}

describe('the agent routes: /api/agent/runtime/:family/:action', () => {
  it('starts Camunda 7 Run at the version asked for and answers in a sentence', async () => {
    const s = build();
    const res = await s.post('/api/agent/runtime/c7/start').send({ version: '7.24.0' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ family: 'c7', action: 'start', version: '7.24.0', ready: true, stoppedOther: null, message: 'Camunda 7 Run 7.24.0 is running at http://localhost:8080/camunda/app/.' });
    expect(s.runtime.calls).toEqual(['start c7 7.24.0 {}']);
  });

  it('uses the registry default version when none is sent', async () => {
    const s = build();
    expect((await s.post('/api/agent/runtime/c7/start').send({})).body.version).toBe('7.24.0');
  });

  it('stops Camunda 8 Run first when Camunda 7 Run is started, and says so', async () => {
    const s = build({ up: { c8: true } });
    const res = await s.post('/api/agent/runtime/c7/restart').send({ version: '7.24.0' });
    expect(res.body.stoppedOther).toMatchObject({ family: 'c8', label: 'Camunda 8 Run' });
    expect(res.body.message).toContain('was stopped first');
    expect(s.runtime.calls).toContain('stop c8');
  });

  it('answers status without changing anything', async () => {
    const s = build({ up: { c7: true } });
    const res = await s.post('/api/agent/runtime/c7/status').send({});
    expect(res.body).toMatchObject({ family: 'c7', running: true, runningVersion: '7.24.0' });
    expect(s.runtime.calls).toEqual([]);
  });

  it('refuses an unknown runtime, an unknown action, a bad version and a path or setting nobody may send', async () => {
    const s = build();
    expect((await s.post('/api/agent/runtime/c9/start').send({})).status).toBe(404);
    expect((await s.post('/api/agent/runtime/c7/kill').send({})).status).toBe(404);
    expect((await s.post('/api/agent/runtime/c7/start').send({ version: 'C:\\evil' })).status).toBe(400);
    expect((await s.post('/api/agent/runtime/c7/start').send({ version: '7.24.0', dir: 'C:/x' })).status).toBe(200);
    expect((await s.post('/api/agent/runtime/c7/start').send({ env: { JAVA_TOOL_OPTIONS: '-javaagent:x' } })).status).toBe(400);
    expect(s.runtime.calls.filter((c) => c.startsWith('start'))).toEqual(['start c7 7.24.0 {}']);
  });

  it('refuses a request from another site, like every other agent route', async () => {
    const s = build();
    const res = await request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner: new Runner(env.cfg, env.store, env.hub), checkDocuments: checkNothing, detectInstalls: () => [], runtimeDeps: s.runtime.deps, agentTokens: TEST_AGENT_TOKENS })).post('/api/agent/runtime/c7/start').set('Host', TEST_HOST).set('Origin', 'http://evil.example').set(agentHeadersFor('/api/agent/')).send({});
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(s.runtime.calls).toEqual([]);
  });

  it('keeps the older Camunda 8 routes working', async () => {
    const s = build();
    // The older routes use the restart code of Camunda 8 Run; with no install found (none is, here) they answer in plain words and touch nothing.
    const res = await s.post('/api/agent/camunda/stop').send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('No Camunda 8 Run with its start program was found');
  });
});

describe("the project's runtime: /api/projects/:slug/runtime", () => {
  const camunda7 = (_s: ReturnType<typeof build>, engineVersion = '7.24.0') => env.store.create('shop', 'Shop', { engine: 'camunda7', engineVersion });

  it('reports the runtime of a Camunda 7 project against its recorded version', async () => {
    const s = build({ up: { c7: true } });
    camunda7(s);
    const res = await s.get('/api/projects/shop/runtime');
    expect(res.body).toMatchObject({ available: true, family: 'c7', label: 'Camunda 7 Run', running: true, wanted: '7.24.0', runningMismatch: false });
  });

  it('says the installed version is not the project one', async () => {
    const s = build();
    camunda7(s, '7.23.0');
    const res = await s.get('/api/projects/shop/runtime');
    expect(res.body.problem).toBe('Camunda 7 Run 7.24.0 is installed, but this project needs 7.23.0. Install Camunda 7 Run 7.23.0 to run this project.');
    expect(res.body.install).toBeNull();
  });

  it('gives a Camunda 8 project Camunda 8 Run, judged by its minor version', async () => {
    const s = build();
    env.store.create('loans', 'Loans', { engine: 'camunda', engineVersion: '8.9' });
    expect((await s.get('/api/projects/loans/runtime')).body).toMatchObject({ available: true, family: 'c8', label: 'Camunda 8 Run', wanted: '8.9', install: '8.9.19' });
  });

  it('gives a Pega project the runtime of the engine it is built on', async () => {
    const s = build();
    env.store.create('pega7', 'Pega 7', { engine: 'pega-camunda7', engineVersion: '7.24.0' });
    env.store.create('pega8', 'Pega 8', { engine: 'pega-camunda8', engineVersion: '8.9' });
    expect((await s.get('/api/projects/pega7/runtime')).body.family).toBe('c7');
    expect((await s.get('/api/projects/pega8/runtime')).body.family).toBe('c8');
  });

  it('shows nothing for an engine that needs no local runtime, and refuses to start one', async () => {
    const s = build();
    env.store.create('flows', 'Flows', { engine: 'temporal' });
    expect((await s.get('/api/projects/flows/runtime')).body).toEqual({ available: false });
    expect((await s.post('/api/projects/flows/runtime/start').send({})).status).toBe(404);
    expect(s.runtime.calls).toEqual([]);
  });

  it('starts, stops and restarts the project runtime, never taking a path or a version from the request', async () => {
    const s = build();
    camunda7(s);
    expect((await s.post('/api/projects/shop/runtime/start').send({ version: '7.99.0', dir: 'C:/x' })).body).toMatchObject({ family: 'c7', version: '7.24.0', ready: true });
    expect((await s.post('/api/projects/shop/runtime/restart').send({})).body.action).toBe('restart');
    expect((await s.post('/api/projects/shop/runtime/stop').send({})).body.message).toBe('Camunda 7 Run 7.24.0 was stopped.');
    expect((await s.post('/api/projects/shop/runtime/delete').send({})).status).toBe(404);
    expect((await s.post('/api/projects/nope/runtime/start').send({})).status).toBe(404);
  });

  it('refuses a second action while one runs', async () => {
    const s = build();
    camunda7(s);
    let release: () => void = () => undefined;
    s.runtime.deps.sleep = () => new Promise<void>((resolve) => (release = resolve));
    const first = s.post('/api/projects/shop/runtime/start').send({}).then((r) => r);
    await new Promise((r) => setTimeout(r, 100));
    const second = await s.post('/api/projects/shop/runtime/stop').send({});
    expect(second.status).toBe(409);
    expect(second.body.error).toContain('being stopped or started right now');
    release();
    expect((await first).status).toBe(200);
  });

  it('refuses to start the wrong version and starts nothing', async () => {
    const s = build();
    camunda7(s, '7.23.0');
    const res = await s.post('/api/projects/shop/runtime/start').send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('is installed, but this project needs 7.23.0');
    expect(s.runtime.calls).toEqual([]);
  });
});
