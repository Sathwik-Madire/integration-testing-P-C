import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;
// A made-up value that only exists to prove it never travels or is kept.
const FAKE_KEY = 'sk-test-NOT-A-REAL-KEY-0000000000';
// The same made-up key written as a legal variable name, so only the key-like rule can stop it.
const FAKE_KEY_AS_NAME = 'sk_test_NOT_A_REAL_KEY_0000000000';

function build() {
  env = makeEnv();
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }]);
  const settings = claudeSettings({ camundaVersion: null });
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => [], undefined, undefined, undefined, async () => null /* this file is about the first message; the bootstrap has its own tests */);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
  return { spawned, get: (url: string) => request(app).get(url).set('Host', HOST), post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN) };
}
type Built = ReturnType<typeof build>;

/** Creates the project the way the New project page does: multipart, the agentic choice as one JSON field. */
function create(post: Built['post'], fields: Record<string, unknown> = {}) {
  let r = post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
  for (const [k, v] of Object.entries(fields)) r = r.field(k, typeof v === 'string' ? v : JSON.stringify(v));
  return r;
}

const openai = { provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const groq = { provider: 'groq', model: 'llama', secretName: 'GROQ_API_KEY' };
const YES2 = { enabled: true, ...openai, providers: [openai, { ...groq, baseUrl: 'https://api.groq.com/openai/v1' }] };
const promptOf = (spawned: Built['spawned']) => spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];

describe('POST /api/projects with the build choices', () => {
  it('keeps no choices when none are sent (a project made the old way)', async () => {
    const { post } = build();
    expect((await create(post)).status).toBe(201);
    expect(env.store.get('loan-approval')).toMatchObject({ engine: null, engineVersion: null, agentic: null });
  });

  it.each(['8.9', '8.10'])('keeps Camunda %s exactly as chosen', async (version) => {
    const { post } = build();
    expect((await create(post, { engine: 'camunda', engineVersion: version })).status).toBe(201);
    expect(env.store.get('loan-approval').engineVersion).toBe(version);
  });

  it('refuses Camunda with no version or an unknown one, and creates nothing', async () => {
    for (const fields of [{ engine: 'camunda' }, { engine: 'camunda', engineVersion: '' }, { engine: 'camunda', engineVersion: '8.5' }]) {
      const { post } = build();
      const res = await create(post, fields);
      expect(res.status).toBe(400);
      expect(env.store.exists('loan-approval')).toBe(false);
      env.cleanup();
    }
  });

  it('refuses a Camunda message that carries no version and has none saved', async () => {
    const { post } = build();
    await create(post, { engine: 'camunda', engineVersion: '8.10' });
    env.store.update('loan-approval', { engineVersion: null });
    const res = await post('/api/projects/loan-approval/messages').send({ text: 'build it', engine: 'camunda' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Choose the Camunda 8 version/);
  });

  it('keeps Camunda with no options', async () => {
    const { post } = build();
    const res = await create(post, { engine: 'camunda', engineVersion: '8.9' });
    expect(res.status).toBe(201);
    expect(res.body.summary.engine).toBe('camunda');
    expect(env.store.get('loan-approval')).toMatchObject({ engine: 'camunda', engineVersion: '8.9', agentic: null });
  });

  it('keeps Camunda 8.9 with an agentic yes and two providers', async () => {
    const { post } = build();
    const res = await create(post, { engine: 'camunda', engineVersion: '8.9', agentic: YES2 });
    expect(res.status).toBe(201);
    expect(env.store.get('loan-approval')).toMatchObject({ engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, providers: [openai, { ...groq, baseUrl: 'https://api.groq.com/openai/v1' }] } });
  });

  it('keeps Camunda 8.9 with an agentic yes, and with an agentic no', async () => {
    const a = build();
    expect((await create(a.post, { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai } })).status).toBe(201);
    expect(env.store.get('loan-approval').agentic).toMatchObject({ enabled: true, provider: 'openai' });
    env.cleanup();
    const b = build();
    expect((await create(b.post, { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } })).status).toBe(201);
    expect(env.store.get('loan-approval').agentic).toEqual({ enabled: false });
  });

  it.each([
    ['an unknown engine', { engine: 'nope' }, /Choose one of the engines/],
    ['the migration engine', { engine: 'migration' }, /Choose one of the engines/],
    ['options without an engine', { engineVersion: '8.9' }, /Choose what you are building with/],
    ['Camunda 8.7 with an agent', { engine: 'camunda', engineVersion: '8.7', agentic: { enabled: true, ...openai } }, /needs Camunda 8\.8 or newer/],
    ['an unknown version', { engine: 'camunda', engineVersion: '7.1' }, /Choose one of the versions/],
    ['a key typed as the secret name', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, secretName: FAKE_KEY } }, /environment variable name/],
    ['a key shaped like a variable name as the secret name', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, secretName: FAKE_KEY_AS_NAME } }, /looks like a key/],
    ['a key typed as the secret name of a backup', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, providers: [openai, { ...groq, secretName: FAKE_KEY_AS_NAME }] } }, /looks like a key/],
    ['a key field', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, apiKey: FAKE_KEY } }, /A key is never stored/],
    ['a key field inside a provider', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, providers: [{ ...openai, apiKey: FAKE_KEY }] } }, /A key is never stored/],
    ['an agentic field that is not JSON', { engine: 'camunda', engineVersion: '8.9', agentic: '{nope' }, /Choose Yes or No/],
    ['the same secret name twice', { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: true, ...openai, providers: [openai, { ...groq, secretName: 'OPENAI_API_KEY' }] } }, /already used/],
  ])('refuses %s and creates nothing', async (_name, fields, message) => {
    const { post } = build();
    const res = await create(post, fields);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_KEY.slice(0, 12));
    expect(env.store.exists('loan-approval')).toBe(false);
  });
});

describe('the first message of a project created with its choices', () => {
  it('starts the run from the stored values: version and agentic lines, no earlier-work summary, no question', async () => {
    const { post, spawned } = build();
    await create(post, { engine: 'camunda', engineVersion: '8.9', agentic: YES2 });
    expect((await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'camunda' })).status).toBe(202);
    await settle();
    const prompt = promptOf(spawned);
    const first = prompt.split('\n')[0];
    expect(first).toContain('/build-camunda-e2e');
    expect(first).toContain('--engine-version 8.9 --agentic yes --agentic-provider openai --agentic-model gpt-x --agentic-secret-name OPENAI_API_KEY --agentic-fallback groq:llama:GROQ_API_KEY');
    expect(prompt).toContain('Agentic workflow: yes (provider openai, model gpt-x, secret name OPENAI_API_KEY) (chosen by the user; do not ask)');
    expect(prompt).toContain('1. groq, model llama, secret name GROQ_API_KEY');
    expect(prompt).not.toContain('continues earlier work');
  });

  it('states an agentic no', async () => {
    const { post, spawned } = build();
    await create(post, { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } });
    await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'camunda' });
    await settle();
    expect(promptOf(spawned).split('\n')[0]).toMatch(/--agentic no$/);
    expect(promptOf(spawned)).toContain('Agentic workflow: no (chosen by the user; do not ask)');
  });
});

describe('a version is always chosen, never substituted', () => {
  it('refuses a Camunda build with no version (400) and creates nothing', async () => {
    const { post } = build();
    const res = await create(post, { engine: 'camunda' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Choose the Camunda 8 version to build for: 8.6/);
    expect(env.store.exists('loan-approval')).toBe(false);
  });
});

describe('Camunda 7, a build from a requirements document like Camunda 8', () => {
  it('keeps 7.24.0 as chosen and no agentic choice', async () => {
    const { post } = build();
    const res = await create(post, { engine: 'camunda7', engineVersion: '7.24.0' });
    expect(res.status).toBe(201);
    expect(env.store.get('loan-approval')).toMatchObject({ engine: 'camunda7', engineVersion: '7.24.0', agentic: null });
  });

  it.each([
    ['no version', { engine: 'camunda7' }, /Choose the Camunda 7 version to build for: 7.24.0/],
    ['a Camunda 8 version', { engine: 'camunda7', engineVersion: '8.9' }, /Choose one of the versions in the list: 7.24.0/],
    ['an agentic choice (the engine has no such option)', { engine: 'camunda7', engineVersion: '7.24.0', agentic: { enabled: false } }, /no agentic option/],
    ['a Pega engine (it starts from the Pega tab)', { engine: 'pega-camunda7', engineVersion: '7.24.0' }, /Choose one of the engines/],
  ])('refuses %s and creates nothing', async (_name, fields, message) => {
    const { post } = build();
    const res = await create(post, fields);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(env.store.exists('loan-approval')).toBe(false);
  });

  it('starts /build-camunda7-e2e with its version and no agentic line', async () => {
    const { post, spawned } = build();
    await create(post, { engine: 'camunda7', engineVersion: '7.24.0' });
    expect((await post('/api/projects/loan-approval/messages').send({ text: 'Build it', engine: 'camunda7' })).status).toBe(202);
    await settle();
    const prompt = promptOf(spawned);
    expect(prompt.split('\n')[0]).toMatch(/^\/build-camunda7-e2e .*--engine-version 7.24.0$/);
    expect(prompt).not.toContain('--agentic');
    expect(prompt).not.toContain('Agentic workflow: yes');
  });

  it('refuses a run for a Camunda 7 project that has no valid version, and never asks for Camunda 8 Run', async () => {
    const { post, spawned } = build();
    await create(post, { engine: 'camunda7', engineVersion: '7.24.0' });
    env.store.update('loan-approval', { engineVersion: null });
    const res = await post('/api/projects/loan-approval/messages').send({ text: 'build it', engine: 'camunda7' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Choose the Camunda 7 version/);
    expect(spawned.calls).toHaveLength(0);
  });
});
