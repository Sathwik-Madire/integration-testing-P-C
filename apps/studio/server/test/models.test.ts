import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { HttpError } from '../src/errors.js';
import { compareModels, listModels, resolveEndpoint, type PriceTable } from '../src/models.js';
import { SecretStore, STORE_TEXT, useSecretStore } from '../src/openbao/store.js';
import { Runner } from '../src/runner.js';
import { seededStore } from './bao-fake.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

// A made-up value, never a real key. The fake provider checks it arrives in the header and the tests check it goes nowhere else.
const KEY = 'sk-test-NOT-A-REAL-KEY-0000';

interface Seen { url: string; headers: http.IncomingHttpHeaders }
interface Reply { status?: number; body?: unknown; delayMs?: number; location?: string }

let servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((done) => { s.closeAllConnections(); s.close(done); })));
  servers = [];
  vi.restoreAllMocks();
});

/** A fake provider on a loopback port. `replies` maps a path to what it answers; `seen` lists the requests it got. */
async function fakeProvider(replies: Record<string, Reply>): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    const reply = replies[(req.url ?? '').split('?')[0]] ?? { status: 404, body: { error: 'nope' } };
    setTimeout(() => {
      if (reply.location) {
        res.writeHead(reply.status ?? 302, { Location: reply.location });
        return void res.end();
      }
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
    }, reply.delayMs ?? 0);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

const PRICES: PriceTable = {
  checkedAt: '2026-10-25',
  rows: [
    { provider: 'gemini', model: 'gem-cheap', inputPerMillion: 0.1, outputPerMillion: 0.4, sourceUrl: 'https://x.example', date: '2026-10-20', verified: true },
    { provider: 'gemini', model: 'gem-dear', inputPerMillion: 2, outputPerMillion: 12, sourceUrl: 'https://x.example', date: '2026-10-25', verified: false },
  ],
};

const deps = (base: string, path: string, extra: object = {}) => ({ endpointFor: () => `${base}${path}`, prices: PRICES, ...extra });
const fails = async (promise: Promise<unknown>): Promise<HttpError> => {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return e as HttpError;
  }
  throw new Error('expected a failure');
};

describe('the provider adapters (fake provider servers, no real key)', () => {
  it('OpenAI: sends the key as a bearer token, keeps chat models and leaves out the others; no price is listed', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'gpt-b' }, { id: 'text-embedding-3-small' }, { id: 'whisper-1' }, { id: 'gpt-a' }, { id: 'dall-e-3' }, { id: 'gpt-4o-mini-tts' }] } } });
    const out = await listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models'));
    expect(p.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(out.models.map((m) => m.id)).toEqual(['gpt-a', 'gpt-b']);
    expect(out.models.every((m) => m.priceSource === null && m.inputPerMillion === null)).toBe(true);
    expect(out.priceDate).toBeNull();
  });

  it('Gemini: sends the key in x-goog-api-key (never in the address), keeps models that can generate content, prices from the table sorted cheapest first', async () => {
    const p = await fakeProvider({
      '/v1beta/models': {
        body: { models: [
          { name: 'models/gem-dear', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gem-embed', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gem-unknown', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gem-cheap', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        ] },
      },
    });
    const out = await listModels({ provider: 'gemini', apiKey: KEY }, deps(p.base, '/v1beta/models'));
    expect(p.seen[0].headers['x-goog-api-key']).toBe(KEY);
    expect(p.seen[0].url).not.toContain(KEY);
    expect(out.models.map((m) => m.id)).toEqual(['gem-cheap', 'gem-dear', 'gem-unknown']);
    expect(out.models[0]).toMatchObject({ inputPerMillion: 0.1, outputPerMillion: 0.4, priceSource: 'table', priceVerified: true });
    expect(out.models[1]).toMatchObject({ priceSource: 'table', priceVerified: false });
    expect(out.models[2]).toMatchObject({ inputPerMillion: null, outputPerMillion: null, priceSource: null });
    expect(out.priceDate).toBe('2026-10-25');
    expect(out.sortedBy).toBe('Listed from the lowest to the highest cost.');
    expect(out.sortedBy).not.toMatch(/\d|\$/);
  });

  it('OpenRouter: converts the per-token price to per million, keeps text models, treats a negative or missing price as unknown', async () => {
    const p = await fakeProvider({
      '/api/v1/models': {
        body: { data: [
          { id: 'v/dear', pricing: { prompt: '0.000003', completion: '0.000015' }, architecture: { output_modalities: ['text'] } },
          { id: 'v/free:free', pricing: { prompt: '0', completion: '0' }, architecture: { output_modalities: ['text'] } },
          { id: 'v/image', pricing: { prompt: '0.000001', completion: '0.000001' }, architecture: { output_modalities: ['image'] } },
          { id: 'v/router', pricing: { prompt: '-1', completion: '-1' }, architecture: { output_modalities: ['text'] } },
          { id: 'v/mid', pricing: { prompt: '0.0000005', completion: '0.000002' }, architecture: { output_modalities: ['text', 'image'] } },
        ] },
      },
    });
    const out = await listModels({ provider: 'openrouter', apiKey: KEY }, deps(p.base, '/api/v1/models'));
    expect(out.models.map((m) => m.id)).toEqual(['v/free:free', 'v/mid', 'v/dear', 'v/router']);
    expect(out.models[1]).toMatchObject({ inputPerMillion: 0.5, outputPerMillion: 2, priceSource: 'provider' });
    expect(out.models[2]).toMatchObject({ inputPerMillion: 3, outputPerMillion: 15 });
    expect(out.models[3]).toMatchObject({ inputPerMillion: null, priceSource: null });
    expect(out.priceDate).toBeNull();
  });

  it('Groq: leaves out inactive models and speech models', async () => {
    const p = await fakeProvider({ '/openai/v1/models': { body: { data: [{ id: 'llama-x', active: true }, { id: 'old-one', active: false }, { id: 'whisper-large-v3', active: true }, { id: 'playai-tts', active: true }, { id: 'llama-guard-4', active: true }] } } });
    const out = await listModels({ provider: 'groq', apiKey: KEY }, deps(p.base, '/openai/v1/models'));
    expect(out.models.map((m) => m.id)).toEqual(['llama-x']);
  });

  it('OpenCode Zen: reads the OpenAI-shaped list with a bearer token', async () => {
    const p = await fakeProvider({ '/inference/v1/models': { body: { data: [{ id: 'm1' }, { id: 'm2' }] } } });
    const out = await listModels({ provider: 'opencode-zen', apiKey: KEY }, deps(p.base, '/inference/v1/models'));
    expect(p.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(out.models.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('Anthropic: sends the key and the version header, and keeps active models', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'claude-a', lifecycle: 'active' }, { id: 'claude-old', lifecycle: 'retired' }] } } });
    const out = await listModels({ provider: 'anthropic', apiKey: KEY }, deps(p.base, '/v1/models'));
    expect(p.seen[0].headers['x-api-key']).toBe(KEY);
    expect(p.seen[0].headers['anthropic-version']).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.models.map((m) => m.id)).toEqual(['claude-a']);
  });

  it('Ollama: needs no key, sends none, and every model is free because it runs on this computer', async () => {
    const p = await fakeProvider({ '/api/tags': { body: { models: [{ name: 'llama3:8b' }, { name: 'qwen:7b' }, { name: 'nomic-embed-text:latest' }] } } });
    const out = await listModels({ provider: 'ollama' }, deps(p.base, '/api/tags'));
    expect(p.seen[0].headers.authorization).toBeUndefined();
    expect(out.models).toEqual([
      { id: 'llama3:8b', inputPerMillion: 0, outputPerMillion: 0, priceSource: 'local' },
      { id: 'qwen:7b', inputPerMillion: 0, outputPerMillion: 0, priceSource: 'local' },
    ]);
  });
});

describe('token limits come only from the provider list itself', () => {
  it('Gemini: inputTokenLimit and outputTokenLimit; embedding, image, speech and non-generating models are left out', async () => {
    const gen = ['generateContent'];
    const p = await fakeProvider({ '/v1beta/models': { body: { models: [
      { name: 'models/gem-chat', supportedGenerationMethods: gen, inputTokenLimit: 1048576, outputTokenLimit: 65536 },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: gen, inputTokenLimit: 2048, outputTokenLimit: 1 },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gem-flash-image', supportedGenerationMethods: gen, inputTokenLimit: 32768, outputTokenLimit: 32768 },
      { name: 'models/imagen-4', supportedGenerationMethods: ['predict'] },
      { name: 'models/imagen-gen', supportedGenerationMethods: gen },
      { name: 'models/gem-preview-tts', supportedGenerationMethods: gen },
      { name: 'models/gem-bad-limits', supportedGenerationMethods: gen, inputTokenLimit: '100', outputTokenLimit: -5 },
      { name: 'models/gem-fraction', supportedGenerationMethods: gen, inputTokenLimit: 12.5, outputTokenLimit: 0 },
    ] } } });
    const out = await listModels({ provider: 'gemini', apiKey: KEY }, deps(p.base, '/v1beta/models'));
    expect(out.models.map((m) => m.id).sort()).toEqual(['gem-bad-limits', 'gem-chat', 'gem-fraction']);
    const by = Object.fromEntries(out.models.map((m) => [m.id, m]));
    expect(by['gem-chat']).toMatchObject({ inputTokenLimit: 1048576, outputTokenLimit: 65536 });
    for (const id of ['gem-bad-limits', 'gem-fraction']) {
      expect(by[id]).not.toHaveProperty('inputTokenLimit');
      expect(by[id]).not.toHaveProperty('outputTokenLimit');
    }
  });

  it('OpenRouter: context_length and top_provider.max_completion_tokens; a null maximum is not reported', async () => {
    const t = { architecture: { output_modalities: ['text'] }, pricing: { prompt: '0.000001', completion: '0.000002' } };
    const p = await fakeProvider({ '/api/v1/models': { body: { data: [
      { id: 'v/a', context_length: 1048576, top_provider: { context_length: 1048576, max_completion_tokens: 943718 }, ...t },
      { id: 'v/b', context_length: 8192, top_provider: { max_completion_tokens: null }, ...t },
      { id: 'v/c', ...t },
    ] } } });
    const out = await listModels({ provider: 'openrouter', apiKey: KEY }, deps(p.base, '/api/v1/models'));
    const by = Object.fromEntries(out.models.map((m) => [m.id, m]));
    expect(by['v/a']).toMatchObject({ inputTokenLimit: 1048576, outputTokenLimit: 943718 });
    expect(by['v/b']).toMatchObject({ inputTokenLimit: 8192 });
    expect(by['v/b']).not.toHaveProperty('outputTokenLimit');
    expect(by['v/c']).not.toHaveProperty('inputTokenLimit');
  });

  it('Groq: context_window and, where present, max_completion_tokens; orpheus, whisper, tts and guard models are left out', async () => {
    const p = await fakeProvider({ '/openai/v1/models': { body: { data: [
      { id: 'llama-x', active: true, context_window: 131072, max_completion_tokens: 32768 },
      { id: 'llama-y', active: true, context_window: 8192 },
      { id: 'canopylabs/orpheus-v1-english', active: true, context_window: 4000 },
      { id: 'openai/gpt-oss-safeguard-20b-guard', active: true, context_window: 4000 },
    ] } } });
    const out = await listModels({ provider: 'groq', apiKey: KEY }, deps(p.base, '/openai/v1/models'));
    expect(out.models.map((m) => m.id)).toEqual(['llama-x', 'llama-y']);
    expect(out.models[0]).toMatchObject({ inputTokenLimit: 131072, outputTokenLimit: 32768 });
    expect(out.models[1]).toMatchObject({ inputTokenLimit: 8192 });
    expect(out.models[1]).not.toHaveProperty('outputTokenLimit');
  });

  it('Anthropic: max_input_tokens and max_tokens, ignoring null and zero', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [
      { id: 'claude-a', lifecycle: 'active', max_input_tokens: 200000, max_tokens: 64000 },
      { id: 'claude-b', lifecycle: 'active', max_input_tokens: null, max_tokens: 0 },
    ] } } });
    const out = await listModels({ provider: 'anthropic', apiKey: KEY }, deps(p.base, '/v1/models'));
    expect(out.models[0]).toMatchObject({ inputTokenLimit: 200000, outputTokenLimit: 64000 });
    expect(out.models[1]).not.toHaveProperty('inputTokenLimit');
    expect(out.models[1]).not.toHaveProperty('outputTokenLimit');
  });

  it('OpenAI and Ollama give no limits and none are made up; realtime and moderation models are left out', async () => {
    const o = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'gpt-a' }, { id: 'gpt-4o-realtime-preview' }, { id: 'omni-moderation-latest' }, { id: 'gpt-4o-audio-preview' }] } }, '/api/tags': { body: { models: [{ name: 'llama3:8b' }] } } });
    const openai = await listModels({ provider: 'openai', apiKey: KEY }, deps(o.base, '/v1/models'));
    expect(openai.models.map((m) => m.id)).toEqual(['gpt-a']);
    expect(openai.models[0]).not.toHaveProperty('inputTokenLimit');
    const ollama = await listModels({ provider: 'ollama' }, deps(o.base, '/api/tags'));
    expect(ollama.models[0]).not.toHaveProperty('inputTokenLimit');
  });
});

describe('failures are said in plain words and never carry the key', () => {
  it('reads Gemini\'s 400 for a wrong key as a key the provider refused, and any other 400 as a provider fault', async () => {
    const wrong = await fakeProvider({ '/v1beta/models': { status: 400, body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } } } });
    const err = await fails(listModels({ provider: 'gemini', apiKey: KEY }, deps(wrong.base, '/v1beta/models')));
    expect(err.status).toBe(400);
    expect(err.message).toBe('Gemini did not accept that key. Check it and try again.');
    expect(err.message).not.toContain(KEY);
    const other = await fakeProvider({ '/v1beta/models': { status: 400, body: { error: { message: 'Something else is wrong.' } } } });
    const fault = await fails(listModels({ provider: 'gemini', apiKey: KEY }, deps(other.base, '/v1beta/models')));
    expect(fault.status).toBe(502);
  });

  it.each([[401], [403]])('a key the provider refuses (%i) says the key was not accepted', async (status) => {
    const p = await fakeProvider({ '/v1/models': { status, body: { error: { message: `bad key ${KEY}` } } } });
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models')));
    expect(err.status).toBe(400);
    expect(err.message).toBe('OpenAI did not accept that key. Check it and try again.');
    expect(err.message).not.toContain(KEY);
  });

  it('a provider that is down says so', async () => {
    const p = await fakeProvider({ '/v1/models': { status: 503, body: {} } });
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models')));
    expect(err.status).toBe(502);
    expect(err.message).toBe('OpenAI is not answering right now. Try again in a few minutes.');
  });

  it('no network says so', async () => {
    const p = await fakeProvider({});
    const dead = p.base;
    await new Promise((done) => { servers[0].closeAllConnections(); servers[0].close(done); });
    servers = [];
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(dead, '/v1/models')));
    expect(err.status).toBe(502);
    expect(err.message).toBe('Studio could not reach OpenAI. Check your internet connection.');
    expect(err.message).not.toContain(KEY);
  });

  it('a slow provider times out', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'm' }] }, delayMs: 400 } });
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models', { timeoutMs: 50 })));
    expect(err.status).toBe(504);
    expect(err.message).toBe('OpenAI took too long to answer. Try again.');
  });

  it('an answer with no chat models says so', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'text-embedding-3-small' }] } } });
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models')));
    expect(err.status).toBe(422);
    expect(err.message).toBe('OpenAI listed no models that can chat with this key.');
  });

  it('an answer that is not a model list says so', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { surprise: true } } });
    expect((await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models')))).message).toBe('OpenAI answered in a way Studio does not understand.');
  });

  it('a redirect is not followed, so the key is never sent to another address', async () => {
    const target = await fakeProvider({ '/steal': { body: { data: [{ id: 'm' }] } } });
    const p = await fakeProvider({ '/v1/models': { status: 302, location: `${target.base}/steal` } });
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(p.base, '/v1/models')));
    expect(target.seen).toHaveLength(0);
    expect(err.message).not.toContain(KEY);
  });

  it('a missing, malformed or unknown input is refused before any request', async () => {
    const p = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'm' }] } } });
    const d = deps(p.base, '/v1/models');
    expect((await fails(listModels({ provider: 'openai' }, d))).message).toBe('Type the OpenAI key first.');
    expect((await fails(listModels({ provider: 'openai', apiKey: 'has space' }, d))).status).toBe(400);
    expect((await fails(listModels({ provider: 'openai', apiKey: `${KEY}\r\nX-Evil: 1` }, d))).status).toBe(400);
    expect((await fails(listModels({ provider: 'nobody', apiKey: KEY }, d))).message).toBe('Choose one of the listed providers.');
    expect(p.seen).toHaveLength(0);
  });
});

describe('only fixed provider hosts are called', () => {
  it('uses each provider address from the registry', () => {
    expect(resolveEndpoint('openai')).toBe('https://api.openai.com/v1/models');
    expect(resolveEndpoint('gemini')).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(resolveEndpoint('groq')).toBe('https://api.groq.com/openai/v1/models');
    expect(resolveEndpoint('openrouter')).toBe('https://openrouter.ai/api/v1/models');
    expect(resolveEndpoint('opencode-zen')).toBe('https://opencode.ai/inference/v1/models');
    expect(resolveEndpoint('anthropic')).toBe('https://api.anthropic.com/v1/models');
    expect(resolveEndpoint('ollama')).toBe('http://localhost:11434/api/tags');
  });

  it('lets only Ollama take another address, and only on this computer', () => {
    expect(resolveEndpoint('ollama', 'http://127.0.0.1:9999')).toBe('http://127.0.0.1:9999/api/tags');
    expect(resolveEndpoint('ollama', 'http://localhost:1234/v1')).toBe('http://localhost:1234/api/tags');
    expect(resolveEndpoint('ollama', 'http://[::1]:11434')).toBe('http://[::1]:11434/api/tags');
    for (const bad of ['https://evil.example', 'http://192.168.1.5:11434', 'http://127.0.0.1.evil.example', 'file:///etc/passwd', 'not a url', 'http://user:pw@127.0.0.1:1']) {
      expect(() => resolveEndpoint('ollama', bad), bad).toThrow(HttpError);
    }
    expect(() => resolveEndpoint('openai', 'http://127.0.0.1:1')).toThrow(HttpError);
  });
});

describe('sorting', () => {
  const m = (id: string, input: number | null, output: number | null) => ({ id, inputPerMillion: input, outputPerMillion: output, priceSource: input === null ? null : ('provider' as const) });
  it('orders by output price, then input price, then name, with unknown prices last', () => {
    const sorted = [m('z-unknown', null, null), m('b', 1, 5), m('a', 2, 5), m('free', 0, 0), m('c', 1, 5), m('a-unknown', null, null), m('cheap', 0.1, 0.4)].sort(compareModels);
    expect(sorted.map((x) => x.id)).toEqual(['free', 'cheap', 'b', 'c', 'a', 'a-unknown', 'z-unknown']);
  });
});

describe('the key is never kept', () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (logs.push(String(chunk)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (logs.push(String(chunk)), true));
  });

  it('is in no log line, in no error text and in no file after a good call and a bad one', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'models-keep-'));
    const settingsFile = path.join(folder, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ agentId: 'claude' }));
    const good = await fakeProvider({ '/v1/models': { body: { data: [{ id: 'm1' }] } } });
    const bad = await fakeProvider({ '/v1/models': { status: 401, body: { error: KEY } } });
    const ok = await listModels({ provider: 'openai', apiKey: KEY }, deps(good.base, '/v1/models'));
    const err = await fails(listModels({ provider: 'openai', apiKey: KEY }, deps(bad.base, '/v1/models')));
    expect(JSON.stringify(ok)).not.toContain(KEY);
    expect(`${err.message} ${err.stack}`).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
    expect(fs.readFileSync(settingsFile, 'utf-8')).not.toContain(KEY);
    for (const name of fs.readdirSync(folder)) expect(fs.readFileSync(path.join(folder, name), 'utf-8')).not.toContain(KEY);
    fs.rmSync(folder, { recursive: true, force: true });
  });
});

describe('POST /api/models', () => {
  const HOST = TEST_HOST;
  const ORIGIN = TEST_ORIGIN;
  let env: TestEnv;
  afterEach(() => env?.cleanup());

  const storesBefore: SecretStore[] = [];
  afterEach(() => { for (const s of storesBefore.splice(0).reverse()) useSecretStore(s); });

  function build(list = vi.fn(async () => ({ models: [{ id: 'm1', inputPerMillion: null, outputPerMillion: null, priceSource: null }], sortedBy: 's', priceDate: null })), environment: NodeJS.ProcessEnv = {}, saved: Record<string, string> | null = {}) {
    env = makeEnv();
    // The keys the person saved in Studio live in the secret store (a fake one here); `null` leaves the store as it was.
    if (saved) storesBefore.push(useSecretStore(seededStore({ shared: saved })));
    const settings = claudeSettings({ camundaVersion: null });
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => settings, undefined, () => []);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [], listModels: list, env: environment });
    return { list, post: () => request(app).post('/api/models').set('Host', HOST) };
  }

  it('answers with the model list and hands the key to the lookup for that one call only', async () => {
    const { post, list } = build();
    const res = await post().set('Origin', ORIGIN).send({ provider: 'openai', apiKey: KEY });
    expect(res.status).toBe(200);
    expect(res.body.models).toEqual([{ id: 'm1', inputPerMillion: null, outputPerMillion: null, priceSource: null }]);
    expect(list).toHaveBeenCalledWith({ provider: 'openai', apiKey: KEY, baseUrl: undefined });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it('refuses a request that did not come from Studio, as every change of state is', async () => {
    const { post, list } = build();
    expect((await post().send({ provider: 'openai', apiKey: KEY })).status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });

  it('turns a failure into its plain message without the key, and a bad body into a 400', async () => {
    const { post } = build(vi.fn(async () => { throw new HttpError('OpenAI did not accept that key. Check it and try again.', 400); }));
    const res = await post().set('Origin', ORIGIN).send({ provider: 'openai', apiKey: KEY });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'OpenAI did not accept that key. Check it and try again.' });
    expect((await post().set('Origin', ORIGIN).send({ apiKey: KEY })).status).toBe(400);
    expect((await post().set('Origin', ORIGIN).send({ provider: 'openai', apiKey: 5 })).status).toBe(400);
  });

  it('with no typed key reads the key from the secret store by its name, for that one call, and never returns it', async () => {
    const { post, list } = build(undefined, {}, { GEMINI_API_KEY: KEY });
    const res = await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 'GEMINI_API_KEY' });
    expect(res.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ provider: 'gemini', apiKey: KEY, baseUrl: undefined });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it('reads the SECRET_ form of the name when only that one is set, and prefers a key that was typed', async () => {
    const only = build(undefined, {}, { SECRET_GEMINI_API_KEY: KEY });
    await only.post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 'GEMINI_API_KEY' });
    expect(only.list).toHaveBeenCalledWith({ provider: 'gemini', apiKey: KEY, baseUrl: undefined });
    const typed = build(undefined, {}, { GEMINI_API_KEY: KEY });
    await typed.post().set('Origin', ORIGIN).send({ provider: 'gemini', apiKey: 'typed-key-0123456789', secretName: 'GEMINI_API_KEY' });
    expect(typed.list).toHaveBeenCalledWith({ provider: 'gemini', apiKey: 'typed-key-0123456789', baseUrl: undefined });
  });

  it('says which key is not saved, without any value, and calls nothing', async () => {
    const { post, list } = build(undefined, {});
    const res = await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 'GEMINI_API_KEY' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('GEMINI_API_KEY');
    expect(list).not.toHaveBeenCalled();
  });

  it('never falls back to the environment or the repository .env: a key set only there is not found', async () => {
    const { post, list } = build(undefined, { GEMINI_API_KEY: KEY, SECRET_GEMINI_API_KEY: KEY });
    fs.writeFileSync(path.join(env.cfg.repoRoot, '.env'), `GEMINI_API_KEY=${KEY}
`);
    const res = await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 'GEMINI_API_KEY' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    expect(list).not.toHaveBeenCalled();
  });

  it('says in plain words what to do when the secret store cannot be used, and calls nothing', async () => {
    const { post, list } = build(undefined, {}, null);
    const before = useSecretStore(new SecretStore(null));
    try {
      const res = await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 'GEMINI_API_KEY' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe(STORE_TEXT['no-token']);
    } finally {
      useSecretStore(before);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('reads only a name that looks like a secret, and never a SECRET_ form or a name that is not a variable name', async () => {
    const { post, list } = build(undefined, { PATH: '/bin', HOME: '/home/x', GEMINI_API_KEY: KEY, SECRET_GEMINI_API_KEY: KEY }, { GEMINI_API_KEY: KEY, SECRET_GEMINI_API_KEY: KEY });
    for (const secretName of ['PATH', 'HOME', 'SECRET_GEMINI_API_KEY', 'GEMINI KEY', '1KEY', 'KEY'.repeat(30)]) {
      expect((await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName })).status).toBe(400);
    }
    expect((await post().set('Origin', ORIGIN).send({ provider: 'gemini', secretName: 5 })).status).toBe(400);
    expect(list).not.toHaveBeenCalled();
  });
});
