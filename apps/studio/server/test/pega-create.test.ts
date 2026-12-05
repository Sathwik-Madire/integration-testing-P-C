import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadBundleLimits } from '../src/bundle.js';
import type { StudioConfig } from '../src/config.js';
import type { DocumentReport } from '../../shared/types.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, REPO_ROOT, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

/** Creating a Pega project through the whole app: the real project store and upload limits, with a stand-in for the Pega service. */
type Mode = 'accept' | 'refuse' | 'down' | 'accept-then-unwritable';

let env: TestEnv;
let service: http.Server | undefined;
afterEach(() => {
  service?.closeAllConnections();
  service?.close();
  env?.cleanup();
});

async function build(over: { cfg?: Partial<StudioConfig>; processEnv?: NodeJS.ProcessEnv; scan?: (file: { name: string }) => Promise<DocumentReport> } = {}) {
  env = makeEnv(over.cfg);
  const mode: { now: Mode } = { now: 'accept' };
  // Like the real service, it keeps the upload under the project's folder before it answers.
  service = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode.now === 'down') return void req.socket.destroy();
      const slug = /\/v1\/projects\/([^/]+)\/upload/.exec(req.url ?? '')?.[1] ?? 'unknown';
      const root = path.join(env.cfg.projectsDir, slug, 'pega-to-camunda');
      fs.mkdirSync(path.join(root, 'input'), { recursive: true });
      fs.writeFileSync(path.join(root, 'input', 'export.zip'), 'zip');
      if (mode.now === 'accept-then-unwritable') fs.writeFileSync(path.join(root, 'context'), 'a file where a folder is needed');
      res.writeHead(mode.now === 'refuse' ? 422 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mode.now === 'refuse' ? { detail: 'not a valid zip file' } : { slug }));
    });
  });
  await new Promise<void>((resolve) => service!.listen(0, '127.0.0.1', resolve));
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing,
    redactDocument: async (file) => ({ buffer: file.buffer, changes: [] }), scanFile: over.scan ?? (async (file) => ({ name: file.name, verdict: 'ok', findings: [], looksLikeBrd: null })), bundleLimits: loadBundleLimits(REPO_ROOT, {}),
    env: { ...process.env, ORKEST_ENGINES: 'all', PEGA_MAX_ZIP_MB: '', ...over.processEnv, PEGA_SERVICE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}` },
  });
  const create = (extras: { screens?: number; docs?: number; zip?: Buffer } = {}) => {
    let r = request(app).post('/api/pega-to-camunda/projects').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN)
      .field('name', 'Demo').field('target', 'pega-camunda8').attach('file', extras.zip ?? Buffer.from('zip'), 'export.zip');
    for (let i = 0; i < (extras.screens ?? 0); i++) r = r.attach('screens', Buffer.from('png'), `screen-${i}.png`);
    for (let i = 0; i < (extras.docs ?? 0); i++) r = r.attach('docs', Buffer.from('# doc'), `doc-${i}.md`);
    return r;
  };
  const brd = path.join(env.cfg.brdDir, 'demo');
  const project = path.join(env.cfg.projectsDir, 'demo');
  return { mode, create, brd, project };
}

describe('how many files a new Pega project may bring', () => {
  it('takes the export with as many screens and documents as the form allows, whatever the per-upload file limit is', async () => {
    const { create, project } = await build({ cfg: { maxFiles: 3 } });
    const r = await create({ screens: 30, docs: 10 });
    expect(r.body).toMatchObject({ slug: 'demo', screens: 30, docs: 10 });
    expect(r.status).toBe(201);
    expect(fs.readdirSync(path.join(project, 'pega-to-camunda', 'context', 'screens'))).toHaveLength(30);
  });

  it('still refuses more screens than the form allows, and creates nothing', async () => {
    const { create, brd } = await build();
    expect((await create({ screens: 31 })).status).toBe(400);
    expect(fs.existsSync(brd)).toBe(false);
  });
});

describe('a new Pega project that fails after it was made', () => {
  it.each([
    ['refuse', 422, 'not a valid zip file'],
    ['down', 503, 'not running'],
    ['accept-then-unwritable', 500, 'Something went wrong'],
  ] as const)('leaves nothing behind (%s), so the same name works on the next try', async (failure, status, words) => {
    const { mode, create, brd, project } = await build();
    mode.now = failure;
    const refused = await create({ screens: 1 });
    expect(refused.status).toBe(status);
    expect(refused.body.error).toContain(words);
    expect(env.store.exists('demo')).toBe(false);
    expect(fs.existsSync(brd)).toBe(false);
    expect(fs.existsSync(project)).toBe(false);
    mode.now = 'accept';
    expect((await create()).status).toBe(201);
  });

  it('never touches a project that already has the name', async () => {
    const { mode, create, brd, project } = await build();
    expect((await create({ docs: 1 })).status).toBe(201);
    const record = fs.readFileSync(path.join(brd, '.studio.json'), 'utf-8');
    mode.now = 'refuse';
    const second = await create();
    expect(second.status).toBe(409);
    expect(second.body.error).toContain('already exists');
    expect(fs.readFileSync(path.join(brd, '.studio.json'), 'utf-8')).toBe(record);
    expect(fs.existsSync(path.join(project, 'pega-to-camunda', 'context', 'docs', 'doc-0.md'))).toBe(true);
  });

  it('keeps folders and files that were there before the request', async () => {
    const { mode, create, brd, project } = await build();
    fs.mkdirSync(brd, { recursive: true });
    fs.writeFileSync(path.join(brd, 'notes.md'), 'mine');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'keep.txt'), 'mine');
    mode.now = 'refuse';
    expect((await create()).status).toBe(422);
    expect(fs.readdirSync(brd)).toEqual(['notes.md']);
    expect(fs.readdirSync(project)).toEqual(['keep.txt']);
  });

  it('keeps an earlier Pega folder of the same name', async () => {
    const { mode, create, project } = await build();
    fs.mkdirSync(path.join(project, 'pega-to-camunda', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(project, 'pega-to-camunda', 'docs', 'implementation-plan.md'), 'old plan');
    mode.now = 'refuse';
    expect((await create()).status).toBe(422);
    expect(fs.readFileSync(path.join(project, 'pega-to-camunda', 'docs', 'implementation-plan.md'), 'utf-8')).toBe('old plan');
  });
});

describe('the size of a Pega export', () => {
  const MB = 1024 * 1024;
  it.each([
    ['the single-file limit is no larger', MB],
    ['the single-file limit is larger', 5 * MB],
  ])('refuses an export over the service limit before anything is made, and names the limit (%s)', async (_what, maxFileBytes) => {
    const { create, brd } = await build({ cfg: { maxFileBytes }, processEnv: { PEGA_MAX_ZIP_MB: '1' } });
    const r = await create({ zip: Buffer.alloc(MB + 1024) });
    expect(r.status).toBe(413);
    expect(r.body.error).toBe('The Pega export is larger than the 1 MB limit.');
    expect(fs.existsSync(brd)).toBe(false);
  });
});

describe('the antivirus scan of the Pega export', () => {
  it('refuses an export the antivirus flags, and creates nothing', async () => {
    const { create, brd, project } = await build({
      scan: async (file) => ({ name: file.name, verdict: 'block', looksLikeBrd: null, findings: [{ id: 'malware-detected', severity: 'block', message: 'The antivirus on this computer found malware in this file (Trojan.Test). It was not accepted.' }] }),
    });
    const r = await create();
    expect(r.status).toBe(422);
    expect(r.body.error).toContain('export.zip');
    expect(r.body.error).toContain('found malware');
    expect(fs.existsSync(brd)).toBe(false);
    expect(fs.existsSync(project)).toBe(false);
  });

  it('goes on when the scan is clean', async () => {
    const { create } = await build();
    expect((await create()).status).toBe(201);
  });
});
