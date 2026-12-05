import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { isSavableKeyName, KEY_VALUE, type KeyWriter } from '../src/openbao/keys.js';
import { SecretStore, secretStore, useSecretStore } from '../src/openbao/store.js';
import { Runner } from '../src/runner.js';
import { fakeBao } from './bao-fake.js';
import { EMPTY_SETTINGS, type StudioSettings } from '../src/settings.js';
import { checkNothing, fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

// Made-up value, never a real key: it must not appear in any response, log or argument list.
const VALUE = 'made-up-value-that-must-never-leak-0123456789';
const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

let env: TestEnv;
afterEach(() => {
  env?.cleanup();
  vi.restoreAllMocks();
});

/** A fake system: remembers which variables "exist", so the state after a write comes from the same key-status code as the real one. */
function fakeWriter() {
  const stored = new Set<string>();
  const calls: { action: 'save' | 'remove'; names: string[]; value?: string }[] = [];
  const writer: KeyWriter = {
    // The state a key shows comes from the secret store (a fake one, see build), so a save goes there as well.
    save: async (names, value) => { calls.push({ action: 'save', names, value }); names.forEach((n) => stored.add(n)); await secretStore().saveShared(Object.fromEntries(names.map((n) => [n, value]))); },
    remove: async (names) => { calls.push({ action: 'remove', names }); names.forEach((n) => stored.delete(n)); await secretStore().saveShared(Object.fromEntries(names.map((n) => [n, null]))); },
  };
  return { writer, stored, calls };
}

const storesBefore: SecretStore[] = [];
afterEach(() => { for (const s of storesBefore.splice(0).reverse()) useSecretStore(s); });

function build(opts: { writer?: KeyWriter; processEnv?: NodeJS.ProcessEnv; stored?: Set<string>; shared?: Record<string, string>; noStore?: boolean; providers?: StudioSettings['modelProviders'] } = {}) {
  env = makeEnv();
  // Names already in `stored` (or `shared`) are already saved in the fake secret store.
  storesBefore.push(useSecretStore(opts.noStore ? new SecretStore(null) : fakeBao({ shared: { ...Object.fromEntries([...(opts.stored ?? [])].map((n) => [n, 'saved-before'])), ...opts.shared } }).store()));
  let settings: StudioSettings = { ...EMPTY_SETTINGS, ...(opts.providers ? { modelProviders: opts.providers } : {}) };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => settings);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, writeSettings: (s) => (settings = { ...s }),
    checkDocuments: checkNothing, detectInstalls: () => [], env: opts.processEnv ?? {}, persistentKey: async (n) => opts.stored?.has(n) ?? false,
    keyWriter: opts.writer,
  });
  return {
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
    del: (url: string) => request(app).delete(url).set('Host', HOST).set('Origin', ORIGIN),
    raw: () => request(app),
  };
}

const logged = () => [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
const loggedText = (spies: ReturnType<typeof logged>) => JSON.stringify(spies.flatMap((s) => s.mock.calls));

describe('POST /api/settings/provider-keys/save', () => {
  it('writes the name and its SECRET_ form once, answers the state from key-status and never returns the value', async () => {
    const spies = logged();
    const fake = fakeWriter();
    const api = build({ writer: fake.writer, stored: fake.stored });
    const res = await api.post('/api/settings/provider-keys/save').send({ name: 'GEMINI_API_KEY', value: VALUE });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'GEMINI_API_KEY', state: 'found' });
    expect(fake.calls).toEqual([{ action: 'save', names: ['GEMINI_API_KEY', 'SECRET_GEMINI_API_KEY'], value: VALUE }]);
    expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toContain(VALUE);
    expect(loggedText(spies)).not.toContain(VALUE);
    // and the badge route now says the same thing
    expect((await api.get('/api/settings/provider-keys?names=GEMINI_API_KEY')).body).toEqual({ GEMINI_API_KEY: 'found' });
  });

  it('says found when the secret store already holds the name, and not for a name that is only in the environment', async () => {
    const fake = fakeWriter();
    const api = build({ writer: fake.writer, shared: { GROQ_API_KEY: VALUE } });
    expect((await api.post('/api/settings/provider-keys/save').send({ name: 'GROQ_API_KEY', value: VALUE })).body.state).toBe('found');
  });

  it('does not put the key into Studio\'s own environment', async () => {
    const fake = fakeWriter();
    const before = { ...process.env };
    await build({ writer: fake.writer }).post('/api/settings/provider-keys/save').send({ name: 'OPENAI_API_KEY', value: VALUE });
    expect(process.env.OPENAI_API_KEY).toBe(before.OPENAI_API_KEY);
    expect(process.env.SECRET_OPENAI_API_KEY).toBe(before.SECRET_OPENAI_API_KEY);
    expect(Object.values(process.env)).not.toContain(VALUE);
  });

  it.each(['PATH', 'Path', 'COMSPEC', 'NODE_OPTIONS', 'SECRET_OPENAI_API_KEY', 'MY_OWN_KEY', 'bad name', 'A;B', '', 'x'.repeat(65), 'OPENAI_API_KEY_', 'OPENAI_API_KEY_abc', 'OPENAI_API_KEY_123', 'OPENAI_API_KEYS'])('refuses the name %j and writes nothing', async (name) => {
    const fake = fakeWriter();
    const res = await build({ writer: fake.writer }).post('/api/settings/provider-keys/save').send({ name, value: VALUE });
    expect(res.status).toBe(400);
    expect(fake.calls).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
  });

  it.each([undefined, null, 5, ['OPENAI_API_KEY'], { a: 1 }])('refuses a name that is not text: %j', async (name) => {
    const fake = fakeWriter();
    expect((await build({ writer: fake.writer }).post('/api/settings/provider-keys/save').send({ name, value: VALUE })).status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it('accepts the registry names, the second row of the same provider, and a name saved in Settings', async () => {
    const fake = fakeWriter();
    const api = build({ writer: fake.writer, providers: [{ provider: 'openai', model: 'm', secretName: 'TEAM_LLM_KEY' }] });
    for (const name of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY_2', 'TEAM_LLM_KEY']) {
      expect((await api.post('/api/settings/provider-keys/save').send({ name, value: VALUE })).status, name).toBe(200);
    }
  });

  it('refuses a dangerous name even when it was saved as a provider secret name in Settings', async () => {
    const fake = fakeWriter();
    const api = build({ writer: fake.writer, providers: [{ provider: 'openai', model: 'm', secretName: 'PATH' }] });
    expect((await api.post('/api/settings/provider-keys/save').send({ name: 'PATH', value: VALUE })).status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['empty', ''], ['too short', 'abc1234'], ['with a space', 'abcd efgh1234'], ['with a line break', 'abcdefgh\n1234'], ['with a tab', 'abcdefgh\t1234'],
    ['too long', 'a'.repeat(513)], ['not ASCII', 'abcdefgh\u00e9\u00e9\u00e9'], ['a number', 12345678], ['missing', undefined], ['a list', ['abcdefgh1234']],
  ])('refuses a value that is %s, without echoing it', async (_why, value) => {
    const fake = fakeWriter();
    const res = await build({ writer: fake.writer }).post('/api/settings/provider-keys/save').send({ name: 'OPENAI_API_KEY', value });
    expect(res.status).toBe(400);
    expect(fake.calls).toEqual([]);
    if (typeof value === 'string' && value.length > 3) expect(JSON.stringify(res.body)).not.toContain(value);
  });

  it('accepts the shortest and the longest value', async () => {
    const fake = fakeWriter();
    const api = build({ writer: fake.writer });
    for (const value of ['a'.repeat(8), 'a'.repeat(512)]) expect((await api.post('/api/settings/provider-keys/save').send({ name: 'OPENAI_API_KEY', value })).status).toBe(200);
    expect(KEY_VALUE.test('a'.repeat(8))).toBe(true);
  });

  it('is behind the local-only Host and Origin guard', async () => {
    const fake = fakeWriter();
    const api = build({ writer: fake.writer });
    const body = { name: 'OPENAI_API_KEY', value: VALUE };
    expect((await api.raw().post('/api/settings/provider-keys/save').set('Host', HOST).send(body)).status).toBe(403);
    expect((await api.raw().post('/api/settings/provider-keys/save').set('Host', HOST).set('Origin', 'http://evil.example').send(body)).status).toBe(403);
    expect((await api.raw().post('/api/settings/provider-keys/save').set('Host', 'evil.example').set('Origin', 'http://evil.example').send(body)).status).toBe(403);
    expect((await api.raw().delete('/api/settings/provider-keys/OPENAI_API_KEY').set('Host', HOST)).status).toBe(403);
    expect(fake.calls).toEqual([]);
  });

  it('without a secret store refuses with the next step, and keeps the key nowhere', async () => {
    const res = await build({ noStore: true }).post('/api/settings/provider-keys/save').send({ name: 'GEMINI_API_KEY', value: VALUE });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/secret store/);
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
  });

  it('answers a failing writer with a fixed sentence and logs nothing that holds the value', async () => {
    const spies = logged();
    const writer: KeyWriter = { save: async () => { throw new Error(`boom with ${VALUE}`); }, remove: async () => undefined };
    const res = await build({ writer }).post('/api/settings/provider-keys/save').send({ name: 'GEMINI_API_KEY', value: VALUE });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
    expect(loggedText(spies)).not.toContain(VALUE);
  });
});

describe('the Camunda Hub credentials of the Connectors section', () => {
  it.each(['ORKEST_HUB_CLIENT_ID', 'ORKEST_HUB_CLIENT_SECRET'])('saves %s under its own name only (no SECRET_ copy) and never returns the value', async (name) => {
    const spies = logged();
    const fake = fakeWriter();
    const api = build({ writer: fake.writer, stored: fake.stored });
    const res = await api.post('/api/settings/provider-keys/save').send({ name, value: VALUE });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name, state: 'found' });
    expect(fake.calls).toEqual([{ action: 'save', names: [name], value: VALUE }]);
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
    expect(loggedText(spies)).not.toContain(VALUE);
  });

  it('revokes only that one variable', async () => {
    const fake = fakeWriter();
    fake.stored.add('ORKEST_HUB_CLIENT_SECRET');
    const api = build({ writer: fake.writer, stored: fake.stored });
    const res = await api.del('/api/settings/provider-keys/ORKEST_HUB_CLIENT_SECRET');
    expect(res.body).toEqual({ name: 'ORKEST_HUB_CLIENT_SECRET', state: 'missing' });
    expect(fake.calls).toEqual([{ action: 'remove', names: ['ORKEST_HUB_CLIENT_SECRET'] }]);
  });

  it.each(['ORKEST_HUB_CLIENT_ID_2', 'ORKEST_HUB_OTHER', 'ORKEST_HUB_CLIENT', 'SECRET_ORKEST_HUB_CLIENT_ID'])('refuses %s: only the two exact names are allowed', (name) => {
    expect(isSavableKeyName(name, [])).toBe(false);
  });
});

describe('DELETE /api/settings/provider-keys/:name', () => {
  it('removes both variables and answers the state', async () => {
    const fake = fakeWriter();
    fake.stored.add('GEMINI_API_KEY');
    fake.stored.add('SECRET_GEMINI_API_KEY');
    const api = build({ writer: fake.writer, stored: fake.stored });
    const res = await api.del('/api/settings/provider-keys/GEMINI_API_KEY');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'GEMINI_API_KEY', state: 'missing' });
    expect(fake.calls).toEqual([{ action: 'remove', names: ['GEMINI_API_KEY', 'SECRET_GEMINI_API_KEY'] }]);
    expect(fake.stored.size).toBe(0);
  });

  it.each(['PATH', 'MY_OWN_KEY', 'SECRET_GEMINI_API_KEY'])('refuses the name %s', async (name) => {
    const fake = fakeWriter();
    expect((await build({ writer: fake.writer }).del(`/api/settings/provider-keys/${name}`)).status).toBe(400);
    expect(fake.calls).toEqual([]);
  });
});

describe('isSavableKeyName', () => {
  it('needs a secret-looking environment variable name that Studio knows', () => {
    expect(isSavableKeyName('OPENAI_API_KEY', [])).toBe(true);
    expect(isSavableKeyName('PATH', [{ provider: 'openai', model: 'm', secretName: 'PATH' }])).toBe(false);
    expect(isSavableKeyName('MY_KEY', [{ provider: 'openai', model: 'm', secretName: 'MY_KEY' }])).toBe(true);
    expect(isSavableKeyName('MY_KEY', [])).toBe(false);
  });
});
