import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { agenticArgs, agenticStatements } from '../src/agentic.js';
import { engineOptions } from '../src/engines.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, settle, type FakeRun, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;
// A made-up value that only exists to prove it never travels: the server must not accept a key field at all.
const FAKE_KEY = 'sk-test-NOT-A-REAL-KEY-0000';

function build(options: { runs?: FakeRun[] } = {}) {
  env = makeEnv();
  const spawned = fakeSpawn(options.runs ?? [{ lines: [ev.init('s1'), ev.result({ session: 's1' })] }]);
  const settings = claudeSettings({ camundaVersion: null });
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => []);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
  return {
    spawned,
    get: (url: string) => request(app).get(url).set('Host', HOST),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
  };
}
const createProject = (post: ReturnType<typeof build>['post']) => post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan BRD\n'), 'brd.md');
const send = (post: ReturnType<typeof build>['post'], body: object) => post('/api/projects/loan-approval/messages').send({ text: 'Build it', ...body });
const YES = { enabled: true, provider: 'openai', model: 'gpt-x', secretName: 'OPENAI_API_KEY' };
const promptOf = (spawned: ReturnType<typeof build>['spawned']) => spawned.calls[0].args[spawned.calls[0].args.indexOf('-p') + 1];

describe('GET /api/config agentic option', () => {
  it('is offered for Camunda (from 8.8) with the provider list, and never for the migration', async () => {
    const engines = engineOptions();
    expect(engines.find((e) => e.id === 'camunda')?.agentic).toMatchObject({ minVersion: '8.8' });
    expect(engines.find((e) => e.id === 'migration')?.agentic).toBeNull();
    const providers = engines.find((e) => e.id === 'camunda')!.agentic!.providers;
    expect(providers.map((p) => p.label)).toEqual(['OpenAI', 'Gemini', 'Groq', 'OpenRouter', 'Ollama', 'OpenCode Zen', 'Anthropic']);
    expect(providers.map((p) => p.secretName)).toEqual(['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'OLLAMA_API_KEY', 'OPENCODE_ZEN_API_KEY', 'ANTHROPIC_API_KEY']);
    const served = (await build().get('/api/config')).body.engines as { id: string; agentic: unknown }[];
    expect(served.find((e) => e.id === 'camunda')!.agentic).toBeTruthy();
    expect(served.find((e) => e.id === 'migration')!.agentic).toBeNull();
  });
});

describe('the agentic choice sent with the first message', () => {
  it('is kept on the project, put on the slash command and stated in the first prompt (Camunda 8.9)', async () => {
    const { post, spawned } = build();
    await createProject(post);
    expect((await send(post, { engine: 'camunda', engineVersion: '8.9', agentic: YES })).status).toBe(202);
    await settle();
    expect(env.store.get('loan-approval').agentic).toEqual(YES);
    const prompt = promptOf(spawned);
    expect(prompt.split('\n')[0]).toContain('--engine-version 8.9 --agentic yes --agentic-provider openai --agentic-model gpt-x --agentic-secret-name OPENAI_API_KEY');
    expect(prompt).toContain('Agentic workflow: yes (provider openai, model gpt-x, secret name OPENAI_API_KEY) (chosen by the user; do not ask)');
  });

  it('states a base URL for an OpenAI-compatible provider, and an agentic no', async () => {
    const a = build();
    await createProject(a.post);
    await send(a.post, { engine: 'camunda', engineVersion: '8.10', agentic: { enabled: true, provider: 'groq', model: 'llama', secretName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' } });
    await settle();
    expect(promptOf(a.spawned).split('\n')[0]).toContain('--agentic-base-url https://api.groq.com/openai/v1');
    expect(promptOf(a.spawned)).toContain('OpenAI-compatible base URL: https://api.groq.com/openai/v1');
    env.cleanup();
    const b = build();
    await createProject(b.post);
    await send(b.post, { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } });
    await settle();
    expect(promptOf(b.spawned).split('\n')[0]).toMatch(/--agentic no$/);
    expect(promptOf(b.spawned)).toContain('Agentic workflow: no (chosen by the user; do not ask)');
  });

  it('keeps the first choice for good', async () => {
    const { post } = build({ runs: [{ lines: [ev.result()] }, { lines: [ev.result()] }] });
    await createProject(post);
    await send(post, { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } });
    await settle();
    expect((await send(post, { engine: 'camunda', engineVersion: '8.9', agentic: YES })).status).toBe(202);
    await settle();
    expect(env.store.get('loan-approval').agentic).toEqual({ enabled: false });
  });

  it.each([
    ['Camunda 8.7 (the AI Agent connector needs 8.8)', { engine: 'camunda', engineVersion: '8.7', agentic: YES }, /8\.8/],
    ['Camunda 8.6', { engine: 'camunda', engineVersion: '8.6', agentic: YES }, /8\.8/],
    ['the engine the agent decides', { engine: 'auto', agentic: YES }, /no agentic/i],
    ['a provider that is not offered', { engine: 'camunda', engineVersion: '8.9', agentic: { ...YES, provider: 'evil' } }, /provider/i],
    ['a secret name that is not an environment variable name', { engine: 'camunda', engineVersion: '8.9', agentic: { ...YES, secretName: 'bad name' } }, /environment variable/i],
    ['a model with odd characters', { engine: 'camunda', engineVersion: '8.9', agentic: { ...YES, model: 'x; rm -rf' } }, /model/i],
    ['a base URL with a password', { engine: 'camunda', engineVersion: '8.9', agentic: { ...YES, baseUrl: 'https://u:p@x.example/v1' } }, /address/i],
    ['a choice that is not an object', { engine: 'camunda', engineVersion: '8.9', agentic: 'yes' }, /agentic/i],
  ])('refuses %s with a plain 400 and changes nothing', async (_name, body, pattern) => {
    const { post, spawned } = build();
    await createProject(post);
    const before = env.hub.read('loan-approval').length;
    const res = await send(post, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(pattern);
    expect(env.hub.read('loan-approval')).toHaveLength(before);
    expect(env.store.get('loan-approval').agentic).toBeNull();
    expect(spawned.calls).toHaveLength(0);
  });

  it('rejects a key field instead of storing it, and no key reaches the answer, the prompt or the project record', async () => {
    const { post, spawned } = build();
    await createProject(post);
    const res = await send(post, { engine: 'camunda', engineVersion: '8.9', agentic: { ...YES, apiKey: FAKE_KEY } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(FAKE_KEY);
    expect(spawned.calls).toHaveLength(0);
    const record = fs.readFileSync(path.join(env.store.brdPath('loan-approval'), '.studio.json'), 'utf-8');
    expect(record).not.toContain(FAKE_KEY);
  });

  it('is absent for a project that never chose one, and an old project record loads without it', async () => {
    const { post } = build();
    await createProject(post);
    expect(env.store.get('loan-approval').agentic).toBeNull();
    const file = path.join(env.store.brdPath('loan-approval'), '.studio.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf-8'));
    delete old.agentic;
    fs.writeFileSync(file, JSON.stringify(old));
    expect(env.store.get('loan-approval').agentic).toBeNull();
  });
});

describe('agentic prompt pieces', () => {
  it('builds the slash-command arguments and the statements from one choice', () => {
    expect(agenticArgs(null)).toBe('');
    expect(agenticArgs({ enabled: false })).toBe(' --agentic no');
    expect(agenticArgs(YES)).toBe(' --agentic yes --agentic-provider openai --agentic-model gpt-x --agentic-secret-name OPENAI_API_KEY');
    expect(agenticStatements(null)).toEqual([]);
    expect(agenticStatements({ enabled: false })).toEqual(['Agentic workflow: no (chosen by the user; do not ask)']);
  });
});
