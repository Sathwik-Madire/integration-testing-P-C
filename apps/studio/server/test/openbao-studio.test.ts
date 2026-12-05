// Studio reading and writing credentials through the secret store: what the routes answer, what the programs Studio starts are given, and what is never
// answered, logged or written to a file. The store is the fake of bao-fake.ts; every value is made up here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { connectorSecrets, requiredEnvStatus, withDeclaredEnv } from '../src/openbao/required-env.js';
import { Runner } from '../src/runner.js';
import { secretStore, useSecretStore, SecretStore } from '../src/openbao/store.js';
import { type StudioSettings } from '../src/settings.js';
import { fakeBao } from './bao-fake.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, settle, type TestEnv, TEST_HOST, TEST_ORIGIN, writeState } from './helpers.js';

const made = (tag: string) => `${tag}-${crypto.randomBytes(9).toString('hex')}`;

let env: TestEnv;
let before: SecretStore | undefined;
afterEach(() => {
  if (before) useSecretStore(before);
  before = undefined;
  env?.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const NAMES = ['SAVED_PASSWORD', 'SHARED_API_KEY', 'FILE_PASSWORD', 'DOTENV_TOKEN', 'MISSING_ONE'];

function world(options: { settings?: Partial<StudioSettings> } = {}) {
  env = makeEnv();
  const values = { saved: made('saved'), shared: made('shared'), file: made('file'), dotenv: made('dotenv'), other: made('other'), hub: made('hub') };
  const bao = fakeBao({
    shop: { SAVED_PASSWORD: values.saved, FILE_PASSWORD: values.file, NOT_DECLARED_PASSWORD: values.saved },
    other: { OTHER_PASSWORD: values.other },
    shared: { SHARED_API_KEY: values.shared, SECRET_SHARED_API_KEY: values.shared, ORKEST_HUB_CLIENT_SECRET: values.hub },
  });
  before = useSecretStore(bao.store(['studio-custom-model']));
  const studio = path.join(env.root, 'studio-home');
  const appEnv: NodeJS.ProcessEnv = { STUDIO_SETTINGS_FILE: path.join(studio, 'settings.json') };
  for (const [slug, name] of [['shop', 'Shop'], ['other', 'Other']]) {
    env.store.create(slug, name, { engine: 'camunda', engineVersion: '8.9' });
    writeState(env, slug, { engine: 'camunda', engineVersion: '8.9', stages: {} });
  }
  const dir = path.join(env.cfg.projectsDir, 'shop', 'requirements');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'shop-required-env.json'), JSON.stringify({ variables: NAMES.map((name) => ({ name, purpose: 'test setting' })) }));
  fs.writeFileSync(path.join(env.cfg.repoRoot, '.env'), `DOTENV_TOKEN=${values.dotenv}\n`);
  let settings: StudioSettings = { ...claudeSettings(), ...options.settings };
  const spawned = fakeSpawn(Array.from({ length: 3 }, () => ({ lines: [], hold: true })));
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, env: appEnv, readSettings: () => settings, writeSettings: (s) => (settings = { ...s }),
    checkDocuments: checkNothing, detectInstalls: () => [], persistentKey: async () => false,
  });
  const get = (url: string) => request(app).get(url).set('Host', TEST_HOST);
  const send = (method: 'put' | 'post' | 'delete', url: string, body?: object) => {
    const sent = request(app)[method](url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN);
    return body ? sent.send(body) : sent;
  };
  return { bao, values, studio, appEnv, app, get, send, runner, spawned, settings: () => settings };
}

const allText = (folder: string): string => (fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).map((e) => (e.isDirectory() ? allText(path.join(folder, e.name)) : fs.readFileSync(path.join(folder, e.name), 'utf-8'))).join('\n') : '');
const URL = '/api/projects/shop/required-env';
const shown = (body: { variables: { name: string; present: boolean; source: string | null }[] }) => body.variables.map((v) => [v.name, v.present, v.source]);

describe('Environment variables', () => {
  it('shows each name as saved or missing, with where it comes from, and says the store is ready', async () => {
    const w = world();
    const res = await w.get(URL);
    // Audit STUDIO-14: a value saved for all projects is not used for this project until a person allows it; it is offered (sharedWaiting).
    expect(shown(res.body)).toEqual([
      ['SAVED_PASSWORD', true, 'this project'], ['SHARED_API_KEY', false, null], ['FILE_PASSWORD', true, 'this project'],
      ['DOTENV_TOKEN', false, null], ['MISSING_ONE', false, null],
    ]);
    expect(res.body.variables.filter((v: { sharedWaiting?: boolean }) => v.sharedWaiting).map((v: { name: string }) => v.name)).toEqual(['SHARED_API_KEY']);
    expect(res.body.store).toMatchObject({ ready: true, state: 'ready' });
    expect(res.body.storedIn).toBe('orkest-ai/shop');
  });

  it('saves a typed value to the project path in the store and writes it into no file', async () => {
    const w = world();
    const typed = made('typed');
    const res = await w.send('put', `${URL}/MISSING_ONE`, { value: typed });
    expect(res.status).toBe(200);
    expect(w.bao.saved('shop').MISSING_ONE).toBe(typed);
    expect(w.bao.saved('shared').MISSING_ONE).toBeUndefined();
    expect(res.text).not.toContain(typed);
    expect(allText(env.root)).not.toContain(typed);
  });

  it('removes a value from the store', async () => {
    const w = world();
    expect((await w.send('delete', `${URL}/SAVED_PASSWORD`)).status).toBe(200);
    expect(w.bao.saved('shop').SAVED_PASSWORD).toBeUndefined();
    const res = await w.send('delete', `${URL}/FILE_PASSWORD`);
    expect(shown(res.body).find((v) => v[0] === 'FILE_PASSWORD')).toEqual(['FILE_PASSWORD', false, null]);
  });

  it.each([
    ['locked', (b: ReturnType<typeof fakeBao>) => (b.state.sealed = true), /locked.*npm run secrets:start/s],
    ['stopped', (b: ReturnType<typeof fakeBao>) => (b.state.up = false), /not running.*npm run secrets:start/s],
    ['not set up', (b: ReturnType<typeof fakeBao>) => (b.state.initialized = false), /npm run secrets:setup/],
  ])('when the store is %s, refuses to save or remove with the next step, writes nothing to a file, and never falls back to the .env file', async (_n, break_, words) => {
    const w = world();
    break_(w.bao);
    const typed = made('typed');
    const res = await w.send('put', `${URL}/MISSING_ONE`, { value: typed });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(words);
    expect(res.text).not.toContain(typed);
    expect((await w.send('delete', `${URL}/FILE_PASSWORD`)).status).toBe(409);
    expect(allText(env.root)).not.toContain(typed);
    const view = (await w.get(URL)).body;
    expect(view.store.ready).toBe(false);
    expect(view.store.message).toMatch(words);
    expect(shown(view).filter((v) => v[1]).map((v) => v[0])).toEqual([]);
  });

  it('without a store at all (no token) refuses to save', async () => {
    const w = world();
    useSecretStore(new SecretStore(null));
    const res = await w.send('put', `${URL}/MISSING_ONE`, { value: made('typed') });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/BAO_TOKEN/);
  });
});

describe('model keys and the Custom model key', () => {
  it('saves a model key for all projects under its name and its SECRET_ form, and removes both', async () => {
    const w = world();
    const typed = made('key');
    const res = await w.send('post', '/api/settings/provider-keys/save', { name: 'OPENAI_API_KEY', value: typed });
    expect(res.body).toEqual({ name: 'OPENAI_API_KEY', state: 'found' });
    expect(w.bao.saved('shared')).toMatchObject({ OPENAI_API_KEY: typed, SECRET_OPENAI_API_KEY: typed });
    expect(res.text).not.toContain(typed);
    expect((await w.send('delete', '/api/settings/provider-keys/OPENAI_API_KEY')).body.state).toBe('missing');
    expect(Object.keys(w.bao.saved('shared'))).not.toContain('OPENAI_API_KEY');
    expect(w.bao.saved('shared').SHARED_API_KEY).toBe(w.values.shared);
  });

  it('keeps the Custom model key in the store, outside every file, and gives it to that agent only', async () => {
    const w = world({ settings: { customModel: { baseUrl: 'http://127.0.0.1:9/v1', modelId: 'm', keyEnvName: 'MY_MODEL_KEY' } } });
    const typed = made('custom');
    const res = await w.send('put', '/api/settings/custom-model/key', { value: typed });
    expect(res.body.keySource).toBe('studio');
    expect(w.bao.saved('studio-custom-model')).toEqual({ MY_MODEL_KEY: typed });
    expect(res.text).not.toContain(typed);
    expect(allText(env.root)).not.toContain(typed);
    expect((await w.send('delete', '/api/settings/custom-model/key')).body.keySource).toBeNull();
  });
});

describe('what the programs Studio starts are given', () => {
  it('an agent run gets the project\'s declared names and the shared values a person approved, never another project\'s, the Hub sign-in or the token', async () => {
    const w = world();
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    expect((await w.send('post', `${URL}/SHARED_API_KEY/use-shared`)).status).toBe(200);
    vi.stubEnv('BAO_TOKEN', 'leftover-token');
    // Credentials in Studio's own environment (and the repository .env, which holds DOTENV_TOKEN here) are not given to the agent, declared or not.
    vi.stubEnv('DOTENV_TOKEN', 'from-the-computer-environment');
    vi.stubEnv('OPENAI_API_KEY', 'from-the-computer-environment');
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    await secretStore().refresh('shop');
    await secretStore().refresh('other');
    w.runner.send('shop', { text: 'Build it', engine: 'camunda' });
    await settle();
    const given = w.spawned.calls[0].env!;
    expect(given.SAVED_PASSWORD).toBe(w.values.saved);
    expect(given.SHARED_API_KEY).toBe(w.values.shared);
    expect(given.FILE_PASSWORD).toBe(w.values.file);
    expect(given.NOT_DECLARED_PASSWORD).toBeUndefined();
    expect(given.DOTENV_TOKEN).toBeUndefined();
    expect(given.OPENAI_API_KEY).toBeUndefined();
    expect(Object.values(given)).not.toContain('from-the-computer-environment');
    expect(Object.values(given)).not.toContain(w.values.dotenv);
    expect(Object.values(given)).not.toContain(w.values.other);
    expect(Object.values(given)).not.toContain(w.values.hub);
    expect(Object.keys(given).filter((k) => /^(BAO|VAULT)_TOKEN$/i.test(k))).toEqual([]);
    w.spawned.children[0].finish();
    await settle();
  });

  it('audit STUDIO-14: a value saved for all projects does NOT reach the agent until a person approves that name for this project', async () => {
    const w = world();
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    await secretStore().refresh('shop');
    w.runner.send('shop', { text: 'Build it', engine: 'camunda' });
    await settle();
    const given = w.spawned.calls[0].env!;
    expect(given.SHARED_API_KEY).toBeUndefined();
    expect(Object.values(given)).not.toContain(w.values.shared);
    expect(given.SAVED_PASSWORD).toBe(w.values.saved); // this project's own value is unaffected
    w.spawned.children[0].finish();
    await settle();
  });

  it('audit STUDIO-14: approving one name releases that name only, and withdrawing it stops again', async () => {
    const w = world();
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    const approved = await w.send('post', `${URL}/SHARED_API_KEY/use-shared`);
    expect(approved.status).toBe(200);
    expect(shown(approved.body).find((r: unknown[]) => r[0] === 'SHARED_API_KEY')).toEqual(['SHARED_API_KEY', true, 'all projects']);
    expect(approved.text).not.toContain(w.values.shared);
    const withdrawn = await w.send('delete', `${URL}/SHARED_API_KEY/use-shared`);
    expect(withdrawn.status).toBe(200);
    expect(shown(withdrawn.body).find((r: unknown[]) => r[0] === 'SHARED_API_KEY')).toEqual(['SHARED_API_KEY', false, null]);
  });

  it('audit STUDIO-14: a name the project did not declare, and one with no shared value, cannot be approved', async () => {
    const w = world();
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    expect((await w.send('post', `${URL}/NOT_DECLARED_PASSWORD/use-shared`)).status).toBe(400);
    expect((await w.send('post', `${URL}/MISSING_ONE/use-shared`)).status).toBe(409);
  });

  it('audit STUDIO-14: the approvals are a file in Studio\'s own folder, not in the project the agent writes', async () => {
    const w = world();
    vi.stubEnv('STUDIO_SETTINGS_FILE', w.appEnv.STUDIO_SETTINGS_FILE!);
    await w.send('post', `${URL}/SHARED_API_KEY/use-shared`);
    const file = path.join(path.dirname(w.appEnv.STUDIO_SETTINGS_FILE!), 'env', 'shop.shared-names.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ names: ['SHARED_API_KEY'] });
    expect(fs.readFileSync(file, 'utf-8')).not.toContain(w.values.shared);
  });

  it('a message sent from the page reads the store first, so a value saved a moment ago is used', async () => {
    const w = world();
    const fresh = made('fresh');
    w.bao.put('shop', { MISSING_ONE: fresh });
    await w.send('post', '/api/projects/shop/messages', { text: 'Build it', engine: 'camunda' });
    await settle();
    expect(w.spawned.calls[0].env!.MISSING_ONE).toBe(fresh);
    w.spawned.children[0].finish();
    await settle();
  });

  it('a Camunda start for a project gets its declared connector secrets and no undeclared shared value', async () => {
    const w = world();
    await secretStore().refresh('shop');
    const resources = path.join(env.cfg.projectsDir, 'shop', 'resources');
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, 'p.bpmn'), '<a v="{{secrets.SAVED_PASSWORD}}" w="{{secrets.NOT_DECLARED_PASSWORD}}"/>');
    expect(connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', {}, w.studio)).toEqual({ SECRET_SAVED_PASSWORD: w.values.saved });
  });

  it('uses the saved project value before the shared value and .env', async () => {
    const w = world();
    w.bao.put('shop', { FILE_PASSWORD: 'newer', DOTENV_TOKEN: 'saved-over-dotenv' });
    await secretStore().refresh('shop');
    const out = withDeclaredEnv({}, env.cfg.projectsDir, env.cfg.repoRoot, 'shop', w.studio);
    expect([out.FILE_PASSWORD, out.DOTENV_TOKEN]).toEqual(['newer', 'saved-over-dotenv']);
    expect(JSON.stringify(requiredEnvStatus(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', {}, w.studio))).not.toContain('newer');
  });
});

describe('no route returns a value', () => {
  /** Every address the app answers to a GET, with a project name put where one is asked for. */
  function getPaths(app: unknown): string[] {
    type Layer = { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: Layer[] }; name?: string };
    const found: string[] = [];
    const walk = (stack: Layer[]) => stack.forEach((layer) => {
      if (layer.route?.methods.get) found.push(layer.route.path);
      else if (layer.handle?.stack) walk(layer.handle.stack);
    });
    walk((app as { router: { stack: Layer[] } }).router.stack);
    return [...new Set(found)].filter((p) => typeof p === 'string' && !p.includes('events') && !p.includes('stream'));
  }

  it('holds for every GET address and for the answers to saving and removing', { timeout: 120_000 }, async () => {
    const w = world();
    await secretStore().refresh('shop');
    await secretStore().refresh('other');
    const paths = getPaths(w.app);
    expect(paths.length).toBeGreaterThan(25);
    expect(paths).toContain('/projects/:slug/required-env');
    const answers: string[] = [];
    for (const route of paths) {
      const url = `/api${route.replace(':slug', 'shop').replace(/:\w+/g, 'x').replace(/\*\w*|\{|\}/g, 'x')}`;
      const res = await w.get(url).timeout({ deadline: 5000 }).catch(() => null);
      if (res) answers.push(res.text ?? '', JSON.stringify(res.body ?? null), JSON.stringify(res.headers));
    }
    const typed = made('typed');
    answers.push((await w.send('put', `${URL}/MISSING_ONE`, { value: typed })).text);
    answers.push((await w.send('delete', `${URL}/MISSING_ONE`)).text);
    answers.push((await w.send('post', '/api/settings/provider-keys/save', { name: 'GROQ_API_KEY', value: typed })).text);
    answers.push((await w.send('delete', '/api/settings/provider-keys/GROQ_API_KEY')).text);
    const everything = answers.join('\n');
    for (const value of [...Object.values(w.values), typed, 'fake-studio-token']) expect(everything).not.toContain(value);
  });
});
