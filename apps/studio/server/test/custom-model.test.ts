import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { customAdapter } from '../src/agents/custom/index.js';
import { agentIds, agentOptions, getAgent } from '../src/agents/index.js';
import { checkConnection, registerCustomModelRoutes } from '../src/custom-model.js';
import { customConfigContent } from '../src/custom-model-run.js';
import { CUSTOM_MODEL_CONFIG, cleanBaseUrl, cleanKeyName, parseCustomModel } from '../src/custom-model-shape.js';
import { HttpError } from '../src/errors.js';
import { secretStore, useSecretStore, type SecretStore } from '../src/openbao/store.js';
import { fakeBao } from './bao-fake.js';
import { loadSettings, normalizeSettings, saveSettings } from '../src/settings.js';
import { parseSettingsInput } from '../src/settings-input.js';

const KEY = 'sk-test-0123456789-SECRET-VALUE';
let dir: string;
let env: NodeJS.ProcessEnv;
const servers: http.Server[] = [];
const BASE_SETTINGS = { agentId: null, executablePath: null, wsl: null, camundaVersion: null };

// Every test has its own empty secret store (a fake): nothing reaches a real one, whatever this computer holds.
let before: SecretStore;
beforeEach(() => {
  before = useSecretStore(fakeBao().store([CUSTOM_MODEL_CONFIG.envFolderPseudoProject]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-custom-'));
  env = { STUDIO_SETTINGS_FILE: path.join(dir, 'settings.json') };
  process.env.STUDIO_SETTINGS_FILE = env.STUDIO_SETTINGS_FILE;
});
afterEach(async () => {
  useSecretStore(before);
  delete process.env.STUDIO_SETTINGS_FILE;
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Seen { method: string; url: string; auth: string | undefined; body: string }
/** A tiny OpenAI-compatible server. `mode` decides how it answers the tool request. */
async function mock(opts: { mode?: 'tools-ok' | 'tools-refused'; needKey?: string; noModels?: boolean; models?: string[] } = {}): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (opts.needKey && req.headers.authorization !== `Bearer ${opts.needKey}`) return send(401, { error: 'bad key' });
      if (req.url === '/v1/models') return opts.noModels ? send(404, {}) : send(200, { data: (opts.models ?? ['alpha', 'beta']).map((id) => ({ id })) });
      if (req.url === '/v1/chat/completions') {
        if (opts.mode === 'tools-refused') return send(400, { error: { message: '"auto" tool choice requires --enable-auto-tool-choice' } });
        return send(200, { choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      }
      send(404, {});
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function withApp(app: express.Express, run: (base: string) => Promise<void>): Promise<void> {
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ error: error instanceof Error ? error.message : 'error' });
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { await new Promise((r) => server.close(() => r(null))); }
}

describe('custom model entry', () => {
  it('accepts a clean address and drops the trailing slash', () => {
    expect(cleanBaseUrl('https://gw.example/v1/ ')).toEqual({ ok: true, value: 'https://gw.example/v1' });
  });
  it.each([['', /address/], ['ftp://x/v1', /http/], ['https://user:pw@x/v1', /password/], ['https://x/v1?key=1', /\?/], ['not a url', /web address/]])('refuses %s without repeating it', (value, why) => {
    const r = cleanBaseUrl(value);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.problem).toMatch(why); expect(r.problem).not.toContain(value || '\0'); }
  });
  it('sends a key over plain http only to this computer, and never to a link-local address', () => {
    expect(cleanBaseUrl('http://127.0.0.1:11434/v1').ok).toBe(true);
    expect(cleanBaseUrl('http://localhost:8080/v1').ok).toBe(true);
    expect(cleanBaseUrl('http://gw.example/v1').ok).toBe(false);
    expect(cleanBaseUrl('https://169.254.169.254/latest').ok).toBe(false);
    expect(cleanBaseUrl('https://gw.example/v1').ok).toBe(true);
    expect(cleanBaseUrl('http://127.0.0.1.gw.example/v1').ok).toBe(false);
    expect(cleanBaseUrl('http://127.example.com/v1').ok).toBe(false);
    expect(cleanBaseUrl('https://[::ffff:169.254.169.254]/v1').ok).toBe(false);
    expect(cleanBaseUrl('https://0.0.0.0/v1').ok).toBe(false);
  });
  it('takes only the NAME of a key variable, never a value or a system variable', () => {
    expect(cleanKeyName('MY_MODEL_API_KEY')).toEqual({ ok: true, value: 'MY_MODEL_API_KEY' });
    expect(cleanKeyName('')).toEqual({ ok: true, value: null });
    expect(cleanKeyName('PATH').ok).toBe(false);
    expect(cleanKeyName('sk-abc').ok).toBe(false);
    expect(cleanKeyName(KEY).ok).toBe(false);
  });
  it('is read leniently from settings: a bad entry is dropped, a good one kept, and a key is not a field', () => {
    expect(normalizeSettings({ customModel: { baseUrl: 'https://x/v1', modelId: 'm', keyEnvName: 'X_API_KEY', apiKey: KEY } }).customModel).toEqual({ baseUrl: 'https://x/v1', modelId: 'm', keyEnvName: 'X_API_KEY' });
    expect(normalizeSettings({ customModel: { baseUrl: 'javascript:1', modelId: 'm' } }).customModel).toBeUndefined();
  });
  it('is registered as a coding agent, last, and its model is chosen in its own card', () => {
    expect(agentIds[agentIds.length - 1]).toBe(CUSTOM_MODEL_CONFIG.agentId);
    expect(agentOptions().find((a) => a.id === CUSTOM_MODEL_CONFIG.agentId)).toMatchObject({ label: CUSTOM_MODEL_CONFIG.agentLabel, ownModelCard: true, verified: false });
    expect(getAgent('claude')).not.toHaveProperty('ownModelCard');
  });
});

describe('run configuration: the key never reaches a file or a command line', () => {
  const entry = { baseUrl: 'https://gw.example/v1', modelId: 'org/llama:8b', keyEnvName: 'MY_MODEL_API_KEY' };

  it('builds one provider block that names the key variable and keeps the shell rules', () => {
    const config = JSON.parse(customConfigContent(entry, JSON.stringify({ permission: { bash: { '*': 'allow' } } })));
    expect(config.permission.bash).toEqual({ '*': 'allow' });
    expect(config.model).toBe(`${CUSTOM_MODEL_CONFIG.providerId}/org/llama:8b`);
    const provider = config.provider[CUSTOM_MODEL_CONFIG.providerId];
    expect(provider.npm).toBe(CUSTOM_MODEL_CONFIG.npmPackage);
    expect(provider.options).toEqual({ baseURL: 'https://gw.example/v1', apiKey: '{env:MY_MODEL_API_KEY}' });
    expect(Object.keys(provider.models)).toEqual(['org/llama:8b']);
  });

  it('leaves out the key line for a server that needs none', () => {
    const { keyEnvName: _none, ...open } = entry;
    expect(JSON.parse(customConfigContent(open)).provider[CUSTOM_MODEL_CONFIG.providerId].options).toEqual({ baseURL: 'https://gw.example/v1' });
  });

  it('passes the key to the run only through the environment, by name; argv, the inline config and every settings file hold none', async () => {
    saveSettings({ ...BASE_SETTINGS, customModel: entry }, env);
    // The person types the key in the Studio card: kept in the secret store, and in no file.
    const api = express().use(express.json());
    registerCustomModelRoutes(api, { readSettings: () => loadSettings(env), writeSettings: (s) => saveSettings(s, env), env, studioDir: dir });
    await withApp(api, async (base) => {
      const put = await fetch(`${base}/settings/custom-model/key`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: KEY }) });
      expect(put.status).toBe(200);
      expect(await put.text()).not.toContain(KEY);
    });

    const ctx = { prompt: 'build it', sessionId: null, extraDirs: [], style: 'plain', allowedTools: [] };
    const argv = customAdapter.buildArgs(ctx);
    const launch = customAdapter.launchEnv!(ctx);
    expect(argv[argv.indexOf('-m') + 1]).toBe(`${CUSTOM_MODEL_CONFIG.providerId}/org/llama:8b`);
    expect(argv.join('\n')).not.toContain(KEY);
    expect(launch.OPENCODE_CONFIG_CONTENT).not.toContain(KEY);
    expect(launch.OPENCODE_CONFIG_CONTENT).toContain('{env:MY_MODEL_API_KEY}');
    expect(launch.MY_MODEL_API_KEY).toBe(KEY);

    const holders: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (fs.readFileSync(f, 'utf-8').includes(KEY)) holders.push(path.relative(dir, f)); } };
    walk(dir);
    expect(holders).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')).not.toContain(KEY);
  });

  it('adds nothing for the key when none is stored (the inherited environment may hold it)', () => {
    saveSettings({ ...BASE_SETTINGS, customModel: entry }, env);
    const launch = customAdapter.launchEnv!({ prompt: '', sessionId: null, extraDirs: [], style: '', allowedTools: [] });
    expect(Object.keys(launch)).toEqual(['OPENCODE_CONFIG_CONTENT']);
  });
});

describe('Check the connection', () => {
  it('lists the models, sends the key as a bearer header, and sees that tools are accepted', async () => {
    const m = await mock({ needKey: KEY });
    // The key is read from the secret store only; one in the environment would be ignored.
    await secretStore().saveShared({ MY_MODEL_API_KEY: KEY });
    const api = express().use(express.json());
    registerCustomModelRoutes(api, { readSettings: () => ({ ...BASE_SETTINGS, customModel: { baseUrl: m.url, modelId: 'alpha', keyEnvName: 'MY_MODEL_API_KEY' } }), writeSettings: (s) => s, env: {}, studioDir: dir });
    await withApp(api, async (base) => {
      const res = await fetch(`${base}/settings/custom-model/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ baseUrl: m.url, modelId: 'alpha', keyEnvName: 'MY_MODEL_API_KEY' }) });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(m.url);
      expect(JSON.parse(text)).toMatchObject({ ok: true, reachable: true, models: ['alpha', 'beta'], modelListed: true, tools: 'yes' });
    });
    expect(m.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /v1/models', 'POST /v1/chat/completions']);
    expect(m.seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
    expect(JSON.parse(m.seen[1].body).tools).toHaveLength(1);
  });

  it('says plainly when the model cannot use tools', async () => {
    const m = await mock({ mode: 'tools-refused' });
    const r = await checkConnection({ baseUrl: m.url, modelId: 'alpha' }, { env: {}, studioDir: dir });
    expect(r).toMatchObject({ ok: false, reachable: true, tools: 'no' });
    expect(r.message).toMatch(/cannot use tools/);
  });

  it('says so when the model is not in the server list, and does not try tools', async () => {
    const m = await mock();
    const r = await checkConnection({ baseUrl: m.url, modelId: 'gamma' }, { env: {}, studioDir: dir });
    expect(r).toMatchObject({ ok: false, modelListed: false });
    expect(m.seen).toHaveLength(1);
  });

  it('only lists models when none is named', async () => {
    const m = await mock();
    expect(await checkConnection({ baseUrl: m.url }, { env: {}, studioDir: dir })).toMatchObject({ ok: true, models: ['alpha', 'beta'], tools: 'unknown' });
    expect(m.seen).toHaveLength(1);
  });

  it('reports a refused key without the key', async () => {
    const m = await mock({ needKey: KEY });
    const r = await checkConnection({ baseUrl: m.url, modelId: 'alpha', keyEnvName: 'MY_MODEL_API_KEY' }, { env: { MY_MODEL_API_KEY: 'wrong-value-xyz' }, studioDir: dir });
    expect(r).toMatchObject({ ok: false, reachable: true });
    expect(JSON.stringify(r)).not.toContain('wrong-value-xyz');
  });

  it('explains a missing /models path and a server that cannot be reached', async () => {
    const m = await mock({ noModels: true });
    expect((await checkConnection({ baseUrl: m.url }, { env: {}, studioDir: dir })).message).toMatch(/\/v1/);
    const closed = await mock();
    const url = closed.url;
    await new Promise((r) => servers.pop()!.close(() => r(null)));
    expect(await checkConnection({ baseUrl: url }, { env: {}, studioDir: dir })).toMatchObject({ ok: false, reachable: false });
  });

  it('gives up on a server that never answers', async () => {
    const hang = ((_u: unknown, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('timeout'))))) as never;
    const r = await checkConnection({ baseUrl: 'https://never.example/v1' }, { env: {}, studioDir: dir, fetchImpl: hang });
    expect(r.reachable).toBe(false);
  }, CUSTOM_MODEL_CONFIG.listTimeoutMs + 5000);
});

describe('routes and settings', () => {
  it('saves the entry apart from the agent form, refuses a bad one, and never returns a key', async () => {
    let held = loadSettings(env);
    const api = express().use(express.json());
    registerCustomModelRoutes(api, { readSettings: () => held, writeSettings: (s) => (held = s), env, studioDir: dir });
    await withApp(api, async (base) => {
      const send = (p: string, method: string, body?: unknown) => fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect((await send('/settings/custom-model', 'PUT', { baseUrl: 'https://u:p@x/v1', modelId: 'm' })).status).toBe(400);
      expect((await send('/settings/custom-model', 'PUT', { baseUrl: 'https://x/v1', modelId: 'm', keyEnvName: KEY })).status).toBe(400);
      expect((await send('/settings/custom-model/key', 'PUT', { value: KEY })).status).toBe(400); // no details saved yet
      const ok = await send('/settings/custom-model', 'PUT', { baseUrl: 'https://x/v1/', modelId: 'm', keyEnvName: 'X_API_KEY' });
      expect(await ok.json()).toEqual({ customModel: { baseUrl: 'https://x/v1', modelId: 'm', keyEnvName: 'X_API_KEY' }, keySource: null, keyNeeded: true });
      expect(await (await send('/settings/custom-model/key', 'PUT', { value: KEY })).json()).toMatchObject({ keySource: 'studio' });
      expect(await (await send('/settings/custom-model/key', 'DELETE')).json()).toMatchObject({ keySource: null });
      expect(await (await send('/settings/custom-model', 'DELETE')).json()).toMatchObject({ customModel: null });
    });
  });

  it('the agent form cannot set a custom entry', () => {
    expect(parseCustomModel({ baseUrl: 'https://x/v1', modelId: 'm' }).ok).toBe(true);
    expect(parseSettingsInput({ agentId: null, customModel: { baseUrl: 'https://x/v1', modelId: 'm' } })).not.toHaveProperty('customModel');
  });
});
