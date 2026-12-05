import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { agenticArgs, agenticChoice, agenticStatements, isKeyLike, validateProviders } from '../src/agentic.js';
import { runDoctor } from '../src/doctor.js';
import { SecretStore, useSecretStore } from '../src/openbao/store.js';
import { Runner } from '../src/runner.js';
import { EMPTY_SETTINGS, MIGRATIONS, migrateSettings, normalizeSettings, saveSettings, SETTINGS_SCHEMA_VERSION, type StudioSettings } from '../src/settings.js';
import { fakeBao, seededStore } from './bao-fake.js';
import { checkNothing, fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const OPENAI = { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const GROQ = { provider: 'groq', model: 'llama-3', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' };
const ANTHROPIC = { provider: 'anthropic', model: 'claude-x', secretName: 'ANTHROPIC_API_KEY' };
const SPENT = 'a-value-that-must-never-appear-0123456789';

describe('agenticChoice with backup providers', () => {
  const choice = (extra: object) => agenticChoice({ enabled: true, ...OPENAI, ...extra }, 'camunda', '8.9');

  it('keeps the list in order and the flat fields as the alias of entry 0', () => {
    const got = choice({ providers: [OPENAI, GROQ] });
    expect(got).toMatchObject({ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] });
  });

  it('adds the registry base URL of an OpenAI-compatible backup like it does for the primary', () => {
    const got = choice({ providers: [OPENAI, { provider: 'groq', model: 'm', secretName: 'GROQ_API_KEY' }] });
    expect((got as { providers: { baseUrl?: string }[] }).providers[1].baseUrl).toBe('https://api.groq.com/openai/v1');
  });

  it('is unchanged when no list is sent', () => {
    expect(choice({})).toEqual({ enabled: true, ...OPENAI });
  });

  it.each([
    ['five providers', { providers: [OPENAI, GROQ, ANTHROPIC, { ...GROQ, secretName: 'K4' }, { ...GROQ, secretName: 'K5' }] }, /at most 4/],
    ['a repeated secret name', { providers: [OPENAI, { ...GROQ, secretName: 'OPENAI_API_KEY' }] }, /already used/],
    ['a key where the name goes', { providers: [OPENAI, { ...GROQ, secretName: 'sk_proj_abcdefghijklmnopqrstuvwxyz0123456789' }] }, /looks like a key/],
    ['a key field in an entry', { providers: [OPENAI, { ...GROQ, apiKey: SPENT }] }, /never stored/],
    ['a list whose first entry is not the primary', { providers: [GROQ, OPENAI] }, /first provider/],
    ['a provider that is not offered', { providers: [OPENAI, { ...GROQ, provider: 'evil' }] }, /provider/i],
    ['an empty list', { providers: [] }, /at least one/],
    ['something that is not a list', { providers: 'groq' }, /list/],
  ])('refuses %s', (_name, extra, message) => {
    expect(() => choice(extra)).toThrow(message);
  });

  it('refuses a key in the primary secret name too', () => {
    expect(() => agenticChoice({ enabled: true, ...OPENAI, secretName: 'sk_proj_abcdefghijklmnopqrstuvwxyz0123456789' }, 'camunda', '8.9')).toThrow(/looks like a key/);
  });
});

describe('isKeyLike', () => {
  it.each(['sk_proj_abcdefghijklmnopqrstuvwxyz0123456789', 'gsk_abcdefghijklmnopqrstuvwxyz', 'AIzaSyabcdefghijklmnopqrstuvwxyz012345', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'])('says yes to %s', (name) => expect(isKeyLike(name)).toBe(true));
  it.each(['OPENAI_API_KEY', 'MY_COMPANY_GROQ_KEY_2', 'GEMINI_API_KEY', 'SECRET_X'])('says no to %s', (name) => expect(isKeyLike(name)).toBe(false));
});

describe('validateProviders', () => {
  it('accepts an empty list only when asked to', () => {
    expect(validateProviders([], { allowEmpty: true })).toEqual([]);
    expect(() => validateProviders([])).toThrow(/at least one/);
  });
});

describe('the prompt for a chain', () => {
  const YES = agenticChoice({ enabled: true, ...OPENAI, providers: [OPENAI, GROQ] }, 'camunda', '8.9')!;
  it('passes every backup as --agentic-fallback provider:model:SECRET[:baseUrl]', () => {
    expect(agenticArgs(YES)).toBe(' --agentic yes --agentic-provider openai --agentic-model gpt-x --agentic-secret-name OPENAI_API_KEY --agentic-fallback groq:llama-3:GROQ_API_KEY:https://api.groq.com/openai/v1');
  });
  it('lists the backups in order and says the workflow keeps running on the next provider', () => {
    const text = agenticStatements(YES).join('\n');
    expect(text).toContain('Backup model providers, in order');
    expect(text).toContain('1. groq, model llama-3, secret name GROQ_API_KEY');
    expect(text).toMatch(/stays on|keeps running/);
  });
  it('says nothing more when there is no backup', () => {
    expect(agenticStatements({ enabled: true, ...OPENAI }).join('\n')).not.toContain('Backup');
    expect(agenticArgs({ enabled: true, ...OPENAI })).not.toContain('fallback');
  });
});

describe('settings: modelProviders', () => {
  it('is a new schema version with a step that removes anything but the four known fields', () => {
    expect(SETTINGS_SCHEMA_VERSION).toBe(MIGRATIONS.length);
    expect(SETTINGS_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    const migrated = migrateSettings({ schemaVersion: 1, modelProviders: [{ ...OPENAI, apiKey: SPENT, token: SPENT }] }, 1);
    expect(JSON.stringify(migrated)).not.toContain(SPENT);
    expect((migrated.modelProviders as unknown[])[0]).toEqual(OPENAI);
  });

  it('keeps up to four valid entries and drops the rest', () => {
    const many = [OPENAI, GROQ, ANTHROPIC, { ...GROQ, secretName: 'K4' }, { ...GROQ, secretName: 'K5' }, { provider: 'nope', model: 'm', secretName: 'X' }, { ...OPENAI, secretName: 'bad name' }];
    expect(normalizeSettings({ modelProviders: many }).modelProviders).toEqual([OPENAI, GROQ, ANTHROPIC, { ...GROQ, secretName: 'K4' }]);
    expect(normalizeSettings({}).modelProviders).toBeUndefined();
  });

  it('drops a repeated secret name and a key-like name', () => {
    const got = normalizeSettings({ modelProviders: [OPENAI, { ...GROQ, secretName: 'OPENAI_API_KEY' }, { ...GROQ, secretName: 'sk_proj_abcdefghijklmnopqrstuvwxyz0123456789' }] });
    expect(got.modelProviders).toEqual([OPENAI]);
  });

  it('is written without a key field, whatever the caller put in', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-mp-'));
    const file = path.join(dir, 'settings.json');
    try {
      saveSettings({ ...EMPTY_SETTINGS, modelProviders: [{ ...OPENAI, apiKey: SPENT } as never] }, { STUDIO_SETTINGS_FILE: file });
      const text = fs.readFileSync(file, 'utf-8');
      expect(text).not.toContain(SPENT);
      expect(JSON.parse(text).modelProviders).toEqual([OPENAI]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

const storesBefore: SecretStore[] = [];
afterEach(() => { for (const s of storesBefore.splice(0).reverse()) useSecretStore(s); });

/** `saved` are the keys saved in the (fake) secret store for all projects: the only place a key is read from. */
function build(processEnv: NodeJS.ProcessEnv = {}, persistentKey?: (name: string) => Promise<boolean>, saved: Record<string, string> = {}) {
  env = makeEnv();
  storesBefore.push(useSecretStore(fakeBao({ shared: saved }).store()));
  let stored: StudioSettings = { ...EMPTY_SETTINGS };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => stored);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => stored, writeSettings: (s) => (stored = { ...s }),
    checkDocuments: checkNothing, detectInstalls: () => [], env: processEnv, persistentKey,
  });
  return {
    get: (url: string) => request(app).get(url).set('Host', HOST),
    put: (url: string) => request(app).put(url).set('Host', HOST).set('Origin', ORIGIN),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
    stored: () => stored,
  };
}

describe('GET /api/settings/provider-keys', () => {
  it('says which names Studio itself can see, as booleans, never a value', async () => {
    const api = build({ EMPTY_ONE: SPENT }, undefined, { OPENAI_API_KEY: SPENT, SECRET_GROQ_API_KEY: SPENT });
    const res = await api.get('/api/settings/provider-keys?names=OPENAI_API_KEY,GROQ_API_KEY,EMPTY_ONE,NOT_SET');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ OPENAI_API_KEY: 'found', GROQ_API_KEY: 'found', EMPTY_ONE: 'missing', NOT_SET: 'missing' });
    expect(JSON.stringify(res.body)).not.toContain(SPENT);
  });

  it('ignores a name that is only in the environment or in the Windows settings: it is missing until it is saved in Studio', async () => {
    const asked: string[] = [];
    const api = build({ LATE_KEY: SPENT }, async (name) => (asked.push(name), name === 'LATE_KEY'));
    const res = await api.get('/api/settings/provider-keys?names=LATE_KEY,NOT_SET');
    expect(res.body).toEqual({ LATE_KEY: 'missing', NOT_SET: 'missing' });
    expect(asked).toEqual([]);
  });

  it('answers for the saved default list when no names are asked about', async () => {
    const api = build({ OPENAI_API_KEY: SPENT }, undefined, { GROQ_API_KEY: SPENT });
    await api.put('/api/settings/model-providers').send({ providers: [OPENAI, GROQ] });
    expect((await api.get('/api/settings/provider-keys')).body).toEqual({ OPENAI_API_KEY: 'missing', GROQ_API_KEY: 'found' });
  });

  it.each(['bad name', 'a;b', 'x'.repeat(65), Array.from({ length: 9 }, (_, i) => `N${i}`).join(',')])('refuses the names %s', async (names) => {
    expect((await build().get(`/api/settings/provider-keys?names=${encodeURIComponent(names)}`)).status).toBe(400);
  });
});

describe('PUT /api/settings/model-providers', () => {
  it('saves the default list and serves it on its own', async () => {
    const api = build();
    const res = await api.put('/api/settings/model-providers').send({ providers: [OPENAI, GROQ] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ providers: [OPENAI, GROQ] });
    expect((await api.get('/api/settings/model-providers')).body).toEqual({ providers: [OPENAI, GROQ] });
    // The coding agent form never carries them, so saving that form cannot change them.
    expect(JSON.stringify((await api.get('/api/settings')).body)).not.toContain('modelProviders');
  });

  it('is kept when the coding agent settings are saved without it', async () => {
    const api = build();
    await api.put('/api/settings/model-providers').send({ providers: [OPENAI] });
    await api.put('/api/settings').send({ agentId: null, executablePath: null, camundaVersion: null });
    expect(api.stored().modelProviders).toEqual([OPENAI]);
  });

  it('can be emptied', async () => {
    const api = build();
    await api.put('/api/settings/model-providers').send({ providers: [OPENAI] });
    expect((await api.put('/api/settings/model-providers').send({ providers: [] })).body).toEqual({ providers: [] });
    expect(api.stored().modelProviders).toBeUndefined();
  });

  it.each([
    ['a key field', { providers: [{ ...OPENAI, apiKey: SPENT }] }],
    ['five entries', { providers: [OPENAI, GROQ, ANTHROPIC, { ...GROQ, secretName: 'K4' }, { ...GROQ, secretName: 'K5' }] }],
    ['a repeated name', { providers: [OPENAI, { ...GROQ, secretName: 'OPENAI_API_KEY' }] }],
    ['a key as the name', { providers: [{ ...OPENAI, secretName: 'sk_proj_abcdefghijklmnopqrstuvwxyz0123456789' }] }],
    ['no list', {}],
  ])('refuses %s and the key is not echoed', async (_name, body) => {
    const api = build();
    const res = await api.put('/api/settings/model-providers').send(body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(SPENT);
    expect(api.stored().modelProviders).toBeUndefined();
  });
});

describe('PUT /api/projects/:slug/model-providers', () => {
  const create = (api: ReturnType<typeof build>) => api.post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');

  it('changes the order for the next run of an agentic project and keeps the primary alias', async () => {
    const api = build();
    await create(api);
    env.store.update('loan-approval', { agentic: { enabled: true, ...OPENAI } });
    const res = await api.put('/api/projects/loan-approval/model-providers').send({ providers: [GROQ, OPENAI] });
    expect(res.status).toBe(200);
    expect(env.store.get('loan-approval').agentic).toMatchObject({ enabled: true, provider: 'groq', model: 'llama-3', secretName: 'GROQ_API_KEY', providers: [GROQ, OPENAI] });
  });

  it.each([[null], [{ enabled: false }]])('is refused when the workflow is not agentic (%j)', async (agentic) => {
    const api = build();
    await create(api);
    env.store.update('loan-approval', { agentic: agentic as never });
    expect((await api.put('/api/projects/loan-approval/model-providers').send({ providers: [OPENAI] })).status).toBe(409);
  });

  it('validates like the first choice does', async () => {
    const api = build();
    await create(api);
    env.store.update('loan-approval', { agentic: { enabled: true, ...OPENAI } });
    expect((await api.put('/api/projects/loan-approval/model-providers').send({ providers: [OPENAI, { ...GROQ, apiKey: SPENT }] })).status).toBe(400);
    expect(JSON.stringify(env.store.get('loan-approval'))).not.toContain(SPENT);
  });
});

describe('the Check this computer rows for model keys', () => {
  const base = { cfg: undefined as never, settings: EMPTY_SETTINGS };
  async function rows(providers: unknown[], environment: NodeJS.ProcessEnv, persistentKey?: (name: string) => Promise<boolean>, saved: Record<string, string> = {}) {
    env = makeEnv();
    storesBefore.push(useSecretStore(seededStore({ shared: saved })));
    const report = await runDoctor({
      cfg: env.cfg, settings: EMPTY_SETTINGS, providers: providers as never, env: environment, platform: 'linux', running: true, persistentKey,
      runTool: async () => ({ found: true, ok: true, output: '1.0.0' }), python: () => ({ found: null, tried: [] }), portFree: async () => true, writable: () => true, installs: () => [],
    });
    return report.checks.filter((c) => c.id.startsWith('model-key-'));
  }
  void base;

  it('has one row per provider, a warning when the name is not visible and never a fail', async () => {
    const got = await rows([OPENAI, GROQ], { GROQ_API_KEY: SPENT }, undefined, { OPENAI_API_KEY: SPENT });
    expect(got.map((c) => [c.id, c.status])).toEqual([['model-key-OPENAI_API_KEY', 'ok'], ['model-key-GROQ_API_KEY', 'warn']]);
    expect(got[1].detail).toContain('GROQ_API_KEY');
    expect(JSON.stringify(got)).not.toContain(SPENT);
  });

  it('counts the SECRET_ form the Camunda connector runtime reads', async () => {
    expect((await rows([GROQ], {}, undefined, { SECRET_GROQ_API_KEY: SPENT }))[0].status).toBe('ok');
  });

  it('warns, and says to save the key in Studio, when the name is only in the environment or the Windows settings', async () => {
    const [row] = await rows([GROQ], { GROQ_API_KEY: SPENT }, async (name) => name === 'GROQ_API_KEY');
    expect(row.status).toBe('warn');
    expect(row.detail).toMatch(/not saved in the secret store/);
    expect(row.fix).toMatch(/Save the key for GROQ_API_KEY in Studio/);
    expect(JSON.stringify(row)).not.toContain(SPENT);
  });

  it('has no rows when no provider is chosen, and none for a local provider', async () => {
    expect(await rows([], {})).toEqual([]);
    expect(await rows([{ provider: 'ollama', model: 'llama3', secretName: 'OLLAMA_API_KEY' }], {})).toEqual([]);
  });
});

describe('audit STUDIO-15: a project may only use secret names and addresses an administrator approved', () => {
  const OTHER_SECRET = { ...OPENAI, secretName: 'PAYMENTS_DB_PASSWORD' };
  const OTHER_ADDRESS = { ...GROQ, baseUrl: 'https://evil.example/v1' };

  it('keeps allowing a provider with its own secret name and address, with an empty approved list', () => {
    expect(validateProviders([OPENAI, GROQ], { approved: [] })).toEqual([OPENAI, GROQ]);
    expect(agenticChoice({ enabled: true, ...OPENAI }, 'camunda', '8.9', [])).toMatchObject({ enabled: true, ...OPENAI });
  });

  it('refuses another secret name that nobody approved, with a message that names the way out', () => {
    expect(() => validateProviders([OTHER_SECRET], { approved: [] })).toThrow(/not one an administrator has approved.*Use OPENAI_API_KEY/s);
    expect(() => agenticChoice({ enabled: true, ...OTHER_SECRET }, 'camunda', '8.9', [])).toThrow(/administrator/);
  });

  it('refuses another address that nobody approved, even with the right secret name', () => {
    expect(() => validateProviders([OTHER_ADDRESS], { approved: [] })).toThrow(/evil\.example/);
  });

  it('accepts exactly what the administrator saved, and nothing next to it', () => {
    expect(validateProviders([OTHER_SECRET], { approved: [OTHER_SECRET] })).toEqual([OTHER_SECRET]);
    // same secret name approved for another provider, or with another address, does not carry over
    expect(() => validateProviders([{ ...OTHER_SECRET, provider: 'groq' }], { approved: [OTHER_SECRET] })).toThrow(/administrator/);
    expect(() => validateProviders([{ ...OTHER_ADDRESS, secretName: 'GROQ_API_KEY' }], { approved: [GROQ] })).toThrow(/administrator/);
  });

  it('does not restrict the administrator\'s own list (no approved list is passed)', () => {
    expect(validateProviders([OTHER_SECRET, OTHER_ADDRESS], { allowEmpty: true })).toHaveLength(2);
  });
});

describe('audit STUDIO-15 through the routes', () => {
  const create = (api: ReturnType<typeof build>) => api.post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
  const CUSTOM = { ...OPENAI, secretName: 'PAYMENTS_DB_PASSWORD' };

  it('a project cannot be pointed at a secret nobody approved, and nothing is stored', async () => {
    const api = build();
    await create(api);
    env.store.update('loan-approval', { agentic: { enabled: true, ...OPENAI } });
    const res = await api.put('/api/projects/loan-approval/model-providers').send({ providers: [CUSTOM] });
    expect(res.status).toBe(403);
    expect(JSON.stringify(env.store.get('loan-approval'))).not.toContain('PAYMENTS_DB_PASSWORD');
  });

  it('the same secret is accepted once the administrator saved it in Settings', async () => {
    const api = build();
    await create(api);
    env.store.update('loan-approval', { agentic: { enabled: true, ...OPENAI } });
    expect((await api.put('/api/settings/model-providers').send({ providers: [CUSTOM] })).status).toBe(200);
    const res = await api.put('/api/projects/loan-approval/model-providers').send({ providers: [CUSTOM] });
    expect(res.status).toBe(200);
    expect(env.store.get('loan-approval').agentic).toMatchObject({ secretName: 'PAYMENTS_DB_PASSWORD' });
  });

  it('a new project cannot start with an unapproved secret either', async () => {
    const api = build();
    const res = await api.post('/api/projects').field('name', 'Loan Approval').field('engine', 'camunda').field('engineVersion', '8.9')
      .field('agentic', JSON.stringify({ enabled: true, ...CUSTOM })).attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
    expect(res.status).toBe(403);
  });
});
