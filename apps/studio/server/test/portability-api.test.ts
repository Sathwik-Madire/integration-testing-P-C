import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { EMPTY_SETTINGS, type StudioSettings } from '../src/settings.js';
import type { DoctorReport } from '../../shared/types.js';
import { fakeSpawn, makeEnv, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
const dirs: string[] = [];
afterEach(() => {
  env?.cleanup();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

/** A spawn that finds no program at all, so Detect never starts wsl.exe or anything else. */
const noPrograms = (() => {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}) as never;

function build(doctor?: (deps: unknown) => Promise<DoctorReport>) {
  env = makeEnv();
  let stored: StudioSettings = { ...EMPTY_SETTINGS };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => stored);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => stored,
    writeSettings: (s) => ((stored = { ...s }), stored),
    spawnImpl: noPrograms,
    ...(doctor ? { doctor: doctor as never } : {}),
  });
  return {
    get: (url: string) => request(app).get(url).set('Host', HOST),
    put: (url: string) => request(app).put(url).set('Host', HOST).set('Origin', ORIGIN),
    post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
    stored: () => stored,
  };
}

const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-port-api-'));
  dirs.push(d);
  return d;
};

describe('GET /api/doctor', () => {
  it('returns the report, passing the engine and that Studio is running', async () => {
    const seen: unknown[] = [];
    const report: DoctorReport = { checks: [{ id: 'node', label: 'Node.js', status: 'ok', detail: 'Version 24.', fix: null }], verdict: 'ready', headline: 'This computer is ready.' };
    const { get } = build(async (deps) => (seen.push(deps), report));
    const res = await get('/api/doctor?engine=camunda');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(report);
    expect(seen[0]).toMatchObject({ engine: 'camunda', running: true });
  });

  it('hands any engine id to the doctor, which ignores one the registry does not know', async () => {
    const { get } = build();
    const res = await get('/api/doctor?engine=nonsense');
    expect(res.status).toBe(200);
    expect(res.body.note).toMatch(/does not know/);
    expect(res.body.checks.map((c: { id: string }) => c.id)).not.toContain('java');
  }, 60_000);

  it('passes the version of the project when it looks like one', async () => {
    const seen: unknown[] = [];
    const { get } = build(async (deps) => (seen.push(deps), { checks: [], verdict: 'ready', headline: 'x' }));
    await get('/api/doctor?engine=camunda&version=8.9');
    await get('/api/doctor?engine=camunda&version=../x');
    expect(seen[0]).toMatchObject({ engine: 'camunda', engineVersion: '8.9' });
    expect(seen[1]).toMatchObject({ engineVersion: null });
  });

  it('runs the real checks with the shape the panel reads', async () => {
    const { get } = build();
    const res = await get('/api/doctor');
    expect(res.status).toBe(200);
    expect(['ready', 'attention', 'blocked']).toContain(res.body.verdict);
    expect(res.body.checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['node', 'python', 'agent', 'port']));
    // The report may NAME a credential found outside the secret store (credentials-ignored row), so only a key field or a name=value pair is refused.
    expect(JSON.stringify(res.body)).not.toMatch(/apiKey|[A-Z_]+(?:TOKEN|SECRET)=/i);
  }, 60_000);
});

describe('PUT /api/settings with a pasted path', () => {
  it('trims quotes and spaces', async () => {
    const { put, stored } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: `  "${process.execPath}"  ` });
    expect(res.status).toBe(200);
    expect(stored().executablePath).toBe(process.execPath);
  });

  it('takes the first line that is a real file out of several pasted lines', async () => {
    const { put, stored } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: `${path.join(tmp(), 'nothing')}\r\n${process.execPath}\r\n` });
    expect(res.status).toBe(200);
    expect(stored().executablePath).toBe(process.execPath);
  });

  it('keeps a path with spaces', async () => {
    const dir = path.join(tmp(), 'Program Files', 'Agent');
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, process.platform === 'win32' ? 'agent.exe' : 'agent');
    fs.writeFileSync(exe, '');
    const { put, stored } = build();
    expect((await put('/api/settings').send({ agentId: 'claude', executablePath: `"${exe}"` })).status).toBe(200);
    expect(stored().executablePath).toBe(exe);
  });

  it('stores the detected version when it looks like one, and ignores anything else', async () => {
    const { put, stored } = build();
    await put('/api/settings').send({ agentId: 'claude', executablePath: process.execPath, cliVersion: '2.1.302' });
    expect(stored().cliVersion).toBe('2.1.302');
    await put('/api/settings').send({ agentId: 'claude', executablePath: process.execPath, cliVersion: '$(evil)' });
    expect(stored()).not.toHaveProperty('cliVersion');
  });

  it.skipIf(process.platform !== 'win32')('refuses a plain script Windows cannot start, saying so', async () => {
    const dir = tmp();
    const script = path.join(dir, 'claude');
    fs.writeFileSync(script, '#!/bin/sh\n');
    const { put } = build();
    const res = await put('/api/settings').send({ agentId: 'claude', executablePath: script });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Windows cannot run this kind of file/);
    expect(JSON.stringify(res.body)).not.toContain(dir);
  });
});

describe('POST /api/settings/detect', () => {
  it('answers the folders it searched as well as the files it found', async () => {
    const { post } = build();
    const res = await post('/api/settings/detect').send({ agentId: 'claude' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.candidates)).toBe(true);
    expect(Array.isArray(res.body.searched)).toBe(true);
    expect(res.body.searched.length).toBeGreaterThan(0);
  });
});
