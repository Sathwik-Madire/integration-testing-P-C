import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { activeEngineIds, engineOptions, isActiveEngine } from '../src/engines.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

const only = (value: string | undefined): NodeJS.ProcessEnv => (value === undefined ? {} : { ORKEST_ENGINES: value });

describe('ORKEST_ENGINES', () => {
  it('shows Camunda 8, its migration and Camunda 7 when nothing is set', () => {
    expect(activeEngineIds(only(undefined))).toEqual(['camunda', 'migration', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
    expect(activeEngineIds(only('  '))).toEqual(['camunda', 'migration', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
  });

  it('shows only the engine it names, and the migration only with Camunda', () => {
    expect(activeEngineIds(only('camunda'))).toEqual(['camunda', 'migration', 'pega-camunda8']);
    expect(activeEngineIds(only('camunda7'))).toEqual(['camunda7', 'pega-camunda7']);
    expect(activeEngineIds(only('temporal'))).toEqual(['temporal']);
    expect(activeEngineIds(only('Kogito'))).toEqual(['kogito']);
  });

  it('takes a mix, in the registry order whatever the order written', () => {
    expect(activeEngineIds(only('kogito, temporal'))).toEqual(['temporal', 'kogito']);
    expect(activeEngineIds(only('temporal,camunda'))).toEqual(['camunda', 'migration', 'temporal', 'pega-camunda8']);
    expect(activeEngineIds(only('camunda7,temporal'))).toEqual(['temporal', 'camunda7', 'pega-camunda7']);
  });

  it('all shows every engine that builds from a requirements document, and the Pega engines built on the ones shown', () => {
    expect(activeEngineIds(only('all'))).toEqual(['camunda', 'migration', 'temporal', 'kogito', 'pega-camunda8', 'camunda7', 'pega-camunda7']);
  });

  it('refuses a name that is not an engine, naming the choices, and Studio does not start on it', () => {
    expect(() => activeEngineIds(only('camunda,tmporal'))).toThrow(/'tmporal', which is not an engine\. Use camunda, temporal, kogito, camunda7/);
    // The migration follows Camunda; it is not chosen by name.
    expect(() => activeEngineIds(only('migration'))).toThrow(/not an engine/);
    // The Pega engines start from the Pega tab, so they cannot be switched on by name either.
    expect(() => activeEngineIds(only('pega-camunda7'))).toThrow(/not an engine/);
    expect(() => activeEngineIds(only('pega-camunda8'))).toThrow(/not an engine/);
    expect(() => loadConfig({ ORKEST_ENGINES: 'nope' })).toThrow(/ORKEST_ENGINES/);
  });

  it('carries the Camunda-only capabilities on Camunda alone', () => {
    const served = (value: string) => engineOptions(null, only(value));
    expect(served('camunda').find((e) => e.id === 'camunda')?.capabilities).toEqual(['hub', 'connectors', 'c8run', 'versions']);
    expect(served('camunda7').flatMap((e) => e.capabilities).filter((c) => c !== 'c7-connectors')).toEqual([]);
    expect(served('temporal').flatMap((e) => e.capabilities)).toEqual([]);
    expect(served('kogito').flatMap((e) => e.capabilities)).toEqual([]);
  });

  it('a single-engine setting serves no word of the other engines', () => {
    for (const [value, id] of [['camunda', 'camunda'], ['temporal', 'temporal'], ['kogito', 'kogito']] as const) {
      const body = JSON.stringify(engineOptions(null, only(value))).toLowerCase();
      for (const other of ['camunda', 'temporal', 'kogito'].filter((o) => o !== id)) expect(body).not.toContain(other);
    }
  });

  it('serves Camunda 7 with its one version, and without the agentic question', () => {
    const c7 = engineOptions(null, only('camunda7')).find((e) => e.id === 'camunda7');
    expect(c7).toMatchObject({ label: 'Camunda 7', versions: [{ id: '7.24.0', label: '7.24.0' }], defaultVersion: null, ownPage: false, agentic: null });
    // Nothing is preselected unless the person chose it; the Settings preference is a Camunda 8 minor and never leaks into Camunda 7.
    expect(engineOptions('8.10', only('camunda7'))[0].defaultVersion).toBeNull();
    expect(engineOptions({ camundaVersion: '8.10', camunda7Version: '7.24.0' }, only('camunda7'))[0].defaultVersion).toBe('7.24.0');
  });

  it('a project with no engine yet belongs to whatever is shown; one with a hidden engine does not', () => {
    expect(isActiveEngine(null, only('temporal'))).toBe(true);
    expect(isActiveEngine('camunda', only('temporal'))).toBe(false);
    expect(isActiveEngine('migration', only('temporal'))).toBe(false);
    expect(isActiveEngine('migration', only('camunda'))).toBe(true);
    expect(isActiveEngine('camunda7', only('camunda'))).toBe(false);
    expect(isActiveEngine('camunda7', only(undefined))).toBe(true);
  });
});

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
function build(engines: string | undefined) {
  env = makeEnv();
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }]);
  const settings = claudeSettings({ camundaVersion: null });
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => []);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], env: { ...process.env, ...only(engines) } });
  return {
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', `http://${HOST}`),
  };
}

describe('the server follows the setting', () => {
  it('GET /api/config serves only the engines shown', async () => {
    const { get } = build('temporal');
    const served = (await get('/api/config')).body.engines as { id: string }[];
    expect(served.map((e) => e.id)).toEqual(['temporal']);
  });

  it('refuses to start a project with an engine that is switched off', async () => {
    const { post } = build('temporal');
    const res = await post('/api/projects').field('name', 'Loan Approval').field('engine', 'camunda').field('engineVersion', '8.9').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Choose one of the engines: Temporal/);
  });

  it('does not list a project whose engine is switched off, and lists it again when it is on', async () => {
    env = makeEnv();
    env.store.create('loan-approval', 'Loan Approval', { engine: 'camunda', engineVersion: '8.9' });
    env.store.create('money-transfer', 'Money Transfer', { engine: 'temporal' });
    const listed = async (engines: string | undefined) => {
      const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }]);
      const settings = claudeSettings({ camundaVersion: null });
      const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => []);
      const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], env: { ...process.env, ...only(engines) } });
      return ((await request(app).get('/api/projects').set('Host', HOST)).body as { slug: string }[]).map((p) => p.slug).sort();
    };
    expect(await listed('temporal')).toEqual(['money-transfer']);
    expect(await listed(undefined)).toEqual(['loan-approval']);
    expect(await listed('all')).toEqual(['loan-approval', 'money-transfer']);
  });
});
