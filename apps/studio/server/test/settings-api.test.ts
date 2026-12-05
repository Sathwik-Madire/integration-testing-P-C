import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { getAgent } from '../src/agents/index.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { detectCandidates, probeExecutable } from '../src/settings-probe.js';
import { EMPTY_SETTINGS, normalizeSettings, readSettingsFile, saveSettings, type StudioSettings } from '../src/settings.js';
import { fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

function build(options: { spawnImpl?: typeof spawn } = {}) {
  env = makeEnv();
  let stored: StudioSettings = { ...EMPTY_SETTINGS };
  const writes: StudioSettings[] = [];
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => stored);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => stored,
    writeSettings: (s) => {
      stored = { ...s };
      writes.push(stored);
      return stored;
    },
    spawnImpl: options.spawnImpl,
  });
  const get = (url: string) => request(app).get(url).set('Host', HOST);
  const send = (method: 'put' | 'post', url: string) => request(app)[method](url).set('Host', HOST).set('Origin', ORIGIN);
  return { get, put: (url: string) => send('put', url), post: (url: string) => send('post', url), writes, app, runner };
}

const NODE = process.execPath;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-settings-api-'));

interface ScriptedChild {
  out?: string | Buffer;
  err?: string;
  code?: number;
  error?: NodeJS.ErrnoException;
  hang?: boolean;
}

/** A spawn() whose child prints what it is told and exits; `hang` leaves it running until it is killed. */
function scriptedSpawn(script: ScriptedChild | ((file: string, args: string[]) => ScriptedChild)) {
  const calls: { file: string; args: string[]; options: Record<string, unknown> }[] = [];
  const impl = ((file: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ file, args, options });
    const plan = typeof script === 'function' ? script(file, args) : script;
    const child = new EventEmitter() as ChildProcess & { killed: boolean };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, killed: false });
    child.kill = (() => {
      child.killed = true;
      stdout.end();
      setImmediate(() => child.emit('close', null));
      return true;
    }) as ChildProcess['kill'];
    setImmediate(() => {
      if (plan.error) return void child.emit('error', plan.error);
      if (plan.out) stdout.write(plan.out);
      if (plan.err) stderr.write(plan.err);
      if (plan.hang) return;
      stdout.end();
      setImmediate(() => child.emit('close', plan.code ?? 0));
    });
    return child;
  }) as unknown as typeof spawn;
  return { impl, calls };
}

const errno = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

describe('GET /api/settings', () => {
  it('answers nothing chosen on a fresh machine', async () => {
    const { get } = build();
    const res = await get('/api/settings');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ agentId: null, executablePath: null, wsl: null, camundaVersion: null });
  });
});

describe('PUT /api/settings', () => {
  it('saves an agent with an existing executable and shows it in /api/config', async () => {
    const { put, get, writes } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: NODE, wsl: null, camundaVersion: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ agentId: 'claude', executablePath: NODE, wsl: null, camundaVersion: null });
    expect(writes).toHaveLength(1);
    expect((await get('/api/config')).body.selectedAgent).toBe('claude');
    expect((await get('/api/settings')).body.executablePath).toBe(NODE);
  });

  it('accepts clearing the choice', async () => {
    const { put } = build();
    await put('/api/settings').send({ agentId: 'claude', executablePath: NODE });
    const res = await put('/api/settings').send({ agentId: null, executablePath: null, wsl: null, camundaVersion: null });
    expect(res.status).toBe(200);
    expect(res.body.agentId).toBeNull();
  });

  it('stores the switch for runs outside the protected environment, serves it back, and turns it off when it is left out', async () => {
    const { put, get } = build();
    const on = await put('/api/settings').send({ agentId: 'claude', executablePath: NODE, allowUnprotectedRuns: true });
    expect([on.status, on.body.allowUnprotectedRuns]).toEqual([200, true]);
    expect((await get('/api/settings')).body.allowUnprotectedRuns).toBe(true);
    const left = await put('/api/settings').send({ agentId: 'claude', executablePath: NODE });
    expect(left.body).not.toHaveProperty('allowUnprotectedRuns');
    const off = await put('/api/settings').send({ agentId: 'claude', executablePath: NODE, allowUnprotectedRuns: false });
    expect(off.body).not.toHaveProperty('allowUnprotectedRuns');
  });

  it.each(['true', 1, 'yes', {}, []])('refuses %j for the switch: only on or off', async (value) => {
    const { put, writes } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: NODE, allowUnprotectedRuns: value });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/must be on or off/);
    expect(writes).toHaveLength(0);
  });

  it('refuses an agent that is not registered', async () => {
    const { put, writes } = build();
    const res = await put('/api/settings').send({ agentId: 'nope', executablePath: NODE });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/choose one of the coding agents/i);
    expect(writes).toHaveLength(0);
  });

  it('refuses a missing file, a folder, and a value that is not text', async () => {
    const { put } = build();
    const dir = tmpDir();
    try {
      const missing = await put('/api/settings').send({ agentId: 'claude', executablePath: path.join(dir, 'nothing.exe') });
      expect(missing.status).toBe(400);
      expect(missing.body.error).toMatch(/does not exist/i);
      const folder = await put('/api/settings').send({ agentId: 'claude', executablePath: dir });
      expect(folder.status).toBe(400);
      expect(folder.body.error).toMatch(/folder/i);
      const odd = await put('/api/settings').send({ agentId: 'claude', executablePath: 42 });
      expect(odd.status).toBe(400);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never repeats the path a person typed in its error message', async () => {
    const { put } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: 'C:\\secret-place\\agent.exe' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('secret-place');
  });

  it('asks for the executable when an agent is chosen without one', async () => {
    const { put } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: null });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/where .* is installed/i);
  });

  it('takes a Linux path and a plain distro name when running through WSL, without checking the path on Windows', async () => {
    const { put } = build();
    const ok = await put('/api/settings').send({ agentId: 'opencode', executablePath: '/home/me/.local/bin/opencode', wsl: { distro: 'Ubuntu-22.04' } });
    expect(ok.status).toBe(200);
    expect(ok.body.wsl).toEqual({ distro: 'Ubuntu-22.04' });
    const relative = await put('/api/settings').send({ agentId: 'opencode', executablePath: 'opencode', wsl: { distro: 'Ubuntu' } });
    expect(relative.status).toBe(400);
    expect(relative.body.error).toMatch(/linux path/i);
  });

  it.each(['Ubuntu; rm -rf /', 'a b', '', '../x', 'x\ny'])('refuses the distro name %j', async (distro) => {
    const { put } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: '/usr/bin/claude', wsl: { distro } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/distro/i);
  });

  it('saves the Camunda 7 version a person chose and refuses one the Camunda 7 table does not list', async () => {
    const { put, get } = build();
    const ok = await put('/api/settings').send({ agentId: null, executablePath: null, camunda7Version: '7.24.0' });
    expect(ok.status).toBe(200);
    expect(ok.body.camunda7Version).toBe('7.24.0');
    expect((await get('/api/settings')).body.camunda7Version).toBe('7.24.0');
    const bad = await put('/api/settings').send({ agentId: null, camunda7Version: '8.9' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/7\.24\.0/);
    expect((await put('/api/settings').send({ agentId: null, camunda7Version: '' })).body.camunda7Version).toBeUndefined();
  });

  it('saves the Camunda version a person chose and refuses one the table does not list', async () => {
    const { put, get } = build();
    const ok = await put('/api/settings').send({ agentId: null, executablePath: null, camundaVersion: '8.10' });
    expect(ok.status).toBe(200);
    expect(ok.body.camundaVersion).toBe('8.10');
    expect((await get('/api/settings')).body.camundaVersion).toBe('8.10');
    const bad = await put('/api/settings').send({ agentId: null, camundaVersion: '7.17' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/8\.6, 8\.7, 8\.8, 8\.9, 8\.10/);
    expect((await put('/api/settings').send({ agentId: null, camundaVersion: '' })).body.camundaVersion).toBeNull();
  });

  it('has no approver name any more: one sent is ignored and neither stored nor returned, and a stored old one is not an error and is dropped on the next save', async () => {
    const { put, get, writes } = build();
    expect((await get('/api/settings')).body).not.toHaveProperty('approverName');
    for (const sent of ['  Jane Smith ', '', '--approved-by', 'a'.repeat(81), 42]) {
      const res = await put('/api/settings').send({ agentId: null, approverName: sent });
      expect([JSON.stringify(sent), res.status]).toEqual([JSON.stringify(sent), 200]);
      expect(res.body).not.toHaveProperty('approverName');
    }
    expect(JSON.stringify(writes)).not.toContain('approverName');
    expect(JSON.stringify(writes)).not.toContain('Jane');
    // A settings file written before: read without complaint, the name is not offered, and a save does not bring it back.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-old-settings-'));
    try {
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, agentId: null, approverName: 'Jane Smith', futureThing: 1 }));
      const read = readSettingsFile({ STUDIO_SETTINGS_FILE: file });
      expect(read.status).toBe('ok');
      expect(read.settings).not.toHaveProperty('approverName');
      expect(read.extras).toEqual({ futureThing: 1 });
      saveSettings(read.settings, { STUDIO_SETTINGS_FILE: file });
      expect(fs.readFileSync(file, 'utf-8')).not.toContain('approverName');
      expect(fs.readFileSync(file, 'utf-8')).not.toContain('Jane');
      expect(normalizeSettings({ agentId: null, approverName: 'Jane Smith' })).not.toHaveProperty('approverName');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a c8runPath from an older client: no path is stored or checked', async () => {
    const { put, writes } = build();
    const res = await put('/api/settings').send({ agentId: null, executablePath: null, c8runPath: path.join(os.tmpdir(), 'no-such-c8run.exe') });
    expect(res.status).toBe(200);
    expect(JSON.stringify(writes[0])).not.toContain('c8run');
  });

  it('keeps only the known settings and never stores a key', async () => {
    const { put, writes } = build();
    await put('/api/settings').send({ agentId: 'claude', executablePath: NODE, apiKey: 'sk-should-not-be-kept', token: 'x' });
    expect(Object.keys(writes[0]).sort()).toEqual(['agentId', 'camundaVersion', 'executablePath', 'wsl']);
    expect(JSON.stringify(writes[0])).not.toContain('sk-should');
  });

  it('needs Studio\'s own origin', async () => {
    const { app } = build();
    const res = await request(app).put('/api/settings').set('Host', HOST).send({ agentId: null });
    expect(res.status).toBe(403);
  });

  it('writes nothing in the repository and runs no tool when an agent is chosen, and adds no note', async () => {
    const { put } = build();
    const dir = path.join(env.root, '.claude', 'skills', 'orkest-core', 'scripts', 'agent-sync');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sync.js'), "require('node:fs').writeFileSync('sync-ran.txt', 'ran');");
    for (const agentId of ['opencode', 'codex', 'claude']) {
      const res = await put('/api/settings').send({ agentId, executablePath: NODE });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('note');
    }
    expect(fs.existsSync(path.join(env.root, 'sync-ran.txt'))).toBe(false);
    expect(fs.readdirSync(env.root).filter((n) => ['.codex', '.opencode', '.agents'].includes(n))).toEqual([]);
  });

  it('refuses Run through WSL for an agent that has to be the Windows install, and keeps what was saved', async () => {
    const { put, writes } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: '/home/me/.local/bin/claude', wsl: { distro: 'Ubuntu' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Claude Code has to be the Windows install; WSL is not supported for it.');
    expect(writes).toHaveLength(0);
  });

  it('accepts Run through WSL for an agent that supports it', async () => {
    const { put } = build();
    const res = await put('/api/settings').send({ agentId: 'opencode', executablePath: '/home/me/.local/bin/opencode', wsl: { distro: 'Ubuntu' } });
    expect(res.status).toBe(200);
  });

  it('serves supportsWsl for every agent in the config', async () => {
    const { get } = build();
    const agents = (await get('/api/config')).body.agents as { id: string; supportsWsl: boolean }[];
    expect(agents.find((a) => a.id === 'claude')?.supportsWsl).toBe(false);
    expect(agents.find((a) => a.id === 'opencode')?.supportsWsl).toBe(true);
  });
});

describe('probing an executable', () => {
  const claude = getAgent('claude')!;

  it('answers the version from a real program', async () => {
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null });
    expect(result).toEqual({ ok: true, version: process.version.replace(/^v/, '') });
  });

  it('says not found for a missing file and is a folder for a directory', async () => {
    const dir = tmpDir();
    try {
      expect(await probeExecutable({ agentId: 'claude', executablePath: path.join(dir, 'gone'), wsl: null })).toEqual({ ok: false, reason: 'That file was not found.' });
      expect(await probeExecutable({ agentId: 'claude', executablePath: dir, wsl: null })).toEqual({ ok: false, reason: 'That path is a folder, not the program itself.' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs only spawn(file, probeArgs): no shell, a time limit, a window kept hidden', async () => {
    const { impl, calls } = scriptedSpawn({ out: 'claude 2.1.4 (Claude Code)\n' });
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
    expect(result).toEqual({ ok: true, version: '2.1.4' });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(NODE);
    expect(calls[0].args).toEqual(claude.probeArgs);
    expect(calls[0].options.shell).toBeFalsy();
    expect(calls[0].options.windowsHide).toBe(true);
  });

  it('keeps secret-looking variables out of the probe', async () => {
    process.env.STUDIO_TEST_API_KEY = 'sk-leak';
    try {
      const { impl, calls } = scriptedSpawn({ out: '1.0.0' });
      await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
      const childEnv = calls[0].options.env as NodeJS.ProcessEnv;
      expect(childEnv.STUDIO_TEST_API_KEY).toBeUndefined();
      expect(childEnv.PATH ?? childEnv.Path).toBeDefined();
    } finally {
      delete process.env.STUDIO_TEST_API_KEY;
    }
  });

  it('goes through wsl.exe for a Linux path', async () => {
    const { impl, calls } = scriptedSpawn({ out: '0.9.1' });
    const result = await probeExecutable({ agentId: 'claude', executablePath: '/usr/bin/claude', wsl: { distro: 'Ubuntu' } }, { spawnImpl: impl });
    expect(result).toMatchObject({ ok: true, version: '0.9.1' });
    expect(calls[0]).toMatchObject({ file: 'wsl.exe', args: ['-d', 'Ubuntu', '-e', '/usr/bin/claude', ...claude.probeArgs] });
  });

  it('says it did not answer in time and stops the program', async () => {
    const { impl } = scriptedSpawn({ hang: true });
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl, timeoutMs: 50 });
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/^The program did not answer in time\./) });
  });

  it('says it exited with an error', async () => {
    const { impl } = scriptedSpawn({ err: 'boom at C:\\secret\\place', code: 2 });
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/^The program started but exited with an error\./) });
  });

  it('says it looks like a different program when the output is not a version, without echoing it', async () => {
    const { impl } = scriptedSpawn({ out: 'Welcome to my shell, C:\\Users\\someone\\ 1 of 1\n' });
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
    expect(result).toEqual({ ok: false, reason: 'This looks like a different program: it did not report a version.' });
  });

  it('caps what it reads from a chatty program', async () => {
    const { impl } = scriptedSpawn({ out: `${'x'.repeat(200_000)}\n9.9.9\n` });
    const result = await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl });
    expect(result.ok).toBe(false);
  });

  it.each([
    ['EACCES', /./],
    ['EPERM', /./],
    ['EFTYPE', /^That program could not be started\./],
    ['ENOENT', /^That file was not found\.$/],
  ])('maps a %s start failure to a plain sentence', async (code, reason) => {
    const { impl } = scriptedSpawn({ error: errno(code) });
    expect(await probeExecutable({ agentId: 'claude', executablePath: NODE, wsl: null }, { spawnImpl: impl })).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });
});

describe('POST /api/settings/test', () => {
  it('answers ok with the version for a real program', async () => {
    const { post } = build();
    const res = await post('/api/settings/test').send({ agentId: 'claude', executablePath: NODE });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, version: process.version.replace(/^v/, '') });
  });

  it('answers a plain failure reason with status 200, and 400 for a malformed request', async () => {
    const { post } = build();
    const res = await post('/api/settings/test').send({ agentId: 'claude', executablePath: path.join(os.tmpdir(), 'no-such-agent-file') });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, reason: 'That file was not found.' });
    expect((await post('/api/settings/test').send({ agentId: 'nope', executablePath: NODE })).status).toBe(400);
    expect((await post('/api/settings/test').send({ agentId: 'claude' })).status).toBe(400);
    expect((await post('/api/settings/test').send({ agentId: 'claude', executablePath: '/x', wsl: { distro: 'a b' } })).status).toBe(400);
  });

  it('needs Studio\'s own origin', async () => {
    const { app } = build();
    expect((await request(app).post('/api/settings/test').set('Host', HOST).send({ agentId: 'claude', executablePath: NODE })).status).toBe(403);
  });
});

describe('finding the agent on this machine', () => {
  it('lists the files named like the agent on the PATH, by scanning the folders itself', async () => {
    const dir = tmpDir();
    const other = tmpDir();
    try {
      const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
      fs.writeFileSync(path.join(dir, name), '', { mode: 0o755 });
      fs.mkdirSync(path.join(other, 'claude'));
      const found = await detectCandidates(getAgent('claude')!, {
        env: { PATH: [dir, other, path.join(dir, 'missing')].join(path.delimiter), PATHEXT: '.EXE;.CMD' },
        platform: process.platform,
        home: dir,
        execPath: path.join(other, 'node'),
        spawnImpl: scriptedSpawn({ error: errno('ENOENT') }).impl,
      });
      expect(found.map((c) => c.path)).toEqual([path.join(dir, name)]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('on Windows also looks inside each WSL distro through bash and returns Linux paths', async () => {
    // wsl.exe lists distributions as UTF-16. Codex can run inside WSL, so it is looked for there.
    const utf16 = (s: string) => Buffer.from(s, 'utf16le');
    const { impl, calls } = scriptedSpawn((_file, args) => {
      if (args[0] === '-l') return { out: utf16('Ubuntu\r\ndocker-desktop\r\n') };
      if (args.includes('Ubuntu')) return { out: '/home/me/.local/bin/codex\n' };
      return { out: '' };
    });
    const found = await detectCandidates(getAgent('codex')!, { env: { PATH: '' }, platform: 'win32', home: tmpDir(), spawnImpl: impl });
    expect(found).toEqual([{ path: '/home/me/.local/bin/codex', wsl: { distro: 'Ubuntu' } }]);
    expect(calls[0]).toMatchObject({ file: 'wsl.exe', args: ['-l', '-q'] });
    const lookup = calls.find((c) => c.args.includes('Ubuntu'))!;
    expect(lookup.args).toEqual(['-d', 'Ubuntu', '-e', 'bash', '-ilc', 'command -v codex']);
    expect(calls.some((c) => c.args.includes('docker-desktop'))).toBe(false);
  });

  it('does not look inside WSL for an agent that has to be the Windows install', async () => {
    const { impl, calls } = scriptedSpawn(() => ({ out: '/home/me/.local/bin/claude\n' }));
    const found = await detectCandidates(getAgent('claude')!, { env: { PATH: '' }, platform: 'win32', home: tmpDir(), spawnImpl: impl });
    expect(found.some((c) => c.wsl)).toBe(false);
    expect(calls.some((c) => c.file === 'wsl.exe')).toBe(false);
  });

  it('skips WSL on other systems and when wsl.exe is absent', async () => {
    const { impl, calls } = scriptedSpawn({ error: errno('ENOENT') });
    expect(await detectCandidates(getAgent('claude')!, { env: { PATH: '' }, platform: 'linux', home: tmpDir(), spawnImpl: impl })).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(await detectCandidates(getAgent('claude')!, { env: { PATH: '' }, platform: 'win32', home: tmpDir(), spawnImpl: impl })).toEqual([]);
  });
});

describe('POST /api/settings/detect', () => {
  it('answers candidates for a registered agent', async () => {
    const { post } = build({ spawnImpl: scriptedSpawn({ error: errno('ENOENT') }).impl });
    const res = await post('/api/settings/detect').send({ agentId: 'claude' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.candidates)).toBe(true);
  });

  it('refuses an unknown agent and a request from elsewhere', async () => {
    const { post, app } = build();
    expect((await post('/api/settings/detect').send({ agentId: 'nope' })).status).toBe(400);
    expect((await request(app).post('/api/settings/detect').set('Host', HOST).send({ agentId: 'claude' })).status).toBe(403);
  });
});

describe('changing the coding agent while one is working', () => {
  it('refuses a new agent, model or effort while a project has a run, and says which and where', async () => {
    const b = build();
    await b.put('/api/settings').send({ agentId: 'claude', executablePath: NODE, wsl: null, camundaVersion: null }).expect(200);
    b.runner.busySlugs = () => ['interview-check'];
    const res = await b.put('/api/settings').send({ agentId: 'codex', executablePath: NODE, wsl: null, camundaVersion: null }).expect(409);
    expect(res.body.error).toMatch(/coding agent cannot be changed while the agent is working \(interview-check\)/);
    const model = await b.put('/api/settings').send({ agentId: 'claude', model: 'sonnet', executablePath: NODE, wsl: null, camundaVersion: null }).expect(409);
    expect(model.body.error).toMatch(/model cannot be changed/);
    expect(b.writes).toHaveLength(1);
  });

  it('still saves a request that leaves the agent, model and effort as they are, and any change once the agent has stopped', async () => {
    const b = build();
    await b.put('/api/settings').send({ agentId: 'claude', executablePath: NODE, wsl: null, camundaVersion: null }).expect(200);
    b.runner.busySlugs = () => ['interview-check'];
    await b.put('/api/settings').send({ agentId: 'claude', executablePath: NODE, wsl: null, camundaVersion: null }).expect(200);
    b.runner.busySlugs = () => [];
    await b.put('/api/settings').send({ agentId: 'codex', executablePath: NODE, wsl: null, camundaVersion: null }).expect(200);
  });

  it('tells the Settings page which projects have an agent working', async () => {
    const b = build();
    expect((await b.get('/api/settings/working').expect(200)).body).toEqual({ working: [] });
    b.runner.busySlugs = () => ['interview-check'];
    expect((await b.get('/api/settings/working').expect(200)).body).toEqual({ working: ['interview-check'] });
  });
});
