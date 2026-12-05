import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { BundleEntry, DocumentReport } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { loadBundleLimits } from '../src/bundle.js';
import type { BundleCheck } from '../src/guardrails.js';
import { Runner } from '../src/runner.js';
import { ZipWriter } from '../src/zip.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, REPO_ROOT, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
const leftovers: string[] = [];
afterEach(() => {
  env?.cleanup();
  leftovers.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** A zip with exactly these names (a hostile one too), written with the project's own zip writer. */
async function zipOf(entries: [string, Buffer | string][]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const zip = new ZipWriter((c) => void chunks.push(c));
  for (const [name, data] of entries) await zip.add(name, Buffer.from(data), new Date(2024, 0, 1));
  await zip.finish();
  return Buffer.concat(chunks);
}

const entry = (p: string, verdict: BundleEntry['verdict'] = 'ok', type: BundleEntry['type'] = 'text', id?: string): BundleEntry => ({
  path: p, size: 3, type, verdict, findings: id ? [{ id, severity: verdict === 'block' ? 'block' : 'warn', message: `${p} needs a look.` }] : [],
});

/** What the checker says for a zip, by the zip's name: `warn*` has one warned file, `bad*` a blocked one, `crash*` throws, the rest are clean. */
function fakeBundle(calls: { cleaned: number; names: string[] }) {
  return async (file: { name: string; buffer: Buffer }): Promise<BundleCheck> => {
    calls.names.push(file.name);
    if (file.name.startsWith('crash')) throw new Error('boom');
    const entries = file.name.startsWith('bad')
      ? [entry('Loan BRD/brd.md'), entry('Loan BRD/evil.ps1', 'block', 'file', 'zip-dangerous-entry')]
      : file.name.startsWith('warn')
        ? [entry('Loan BRD/brd.md', 'warn', 'text', 'inject-ignore'), entry('Loan BRD/screens/page-1.png', 'ok', 'image')]
        : [entry('Loan BRD/brd.md'), entry('Loan BRD/screens/page-1.png', 'ok', 'image'), entry('Loan BRD/screens/page-2.png', 'ok', 'image')];
    const blocked = entries.some((e) => e.verdict === 'block');
    const warned = entries.some((e) => e.verdict === 'warn');
    const report: DocumentReport = {
      name: file.name, verdict: blocked ? 'block' : warned ? 'warn' : 'ok', looksLikeBrd: null,
      findings: blocked ? [{ id: 'zip-dangerous-entry', severity: 'block', message: '"Loan BRD/evil.ps1" is a script, which is not accepted.' }] : [],
      bundle: {
        entries, ignored: [{ path: '.DS_Store', reason: 'a system file added by the computer that made the zip' }], ignoredCount: 1,
        counts: { documents: 0, text: 1, images: entries.length - 1 }, keptCount: entries.length, totalBytes: 9, topFolder: 'Loan BRD', suggestedName: 'Loan BRD',
      },
    };
    if (blocked) return { report, extracted: null };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bundle-'));
    leftovers.push(dir);
    const paths = entries.map((e) => e.path);
    for (const p of paths) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), p.endsWith('.png') ? PNG : '# Loan BRD\n');
    }
    return { report, extracted: { dir, paths, topFolder: 'Loan BRD', cleanup: () => { calls.cleaned++; fs.rmSync(dir, { recursive: true, force: true }); } } };
  };
}

function build() {
  env = makeEnv({ maxFiles: 5 });
  const calls = { cleaned: 0, names: [] as string[] };
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing,
    bundleLimits: loadBundleLimits(REPO_ROOT, {}), checkBundle: fakeBundle(calls),
  });
  const post = (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN);
  return { app, post, calls, get: (url: string) => request(app).get(url).set('Host', HOST) };
}

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();

describe('a zip of a BRD folder: the routes', () => {
  it('publishes its limits, so the web app keeps no copy', async () => {
    const { get } = build();
    const { body } = await get('/api/limits');
    expect(body.bundle).toMatchObject({ extension: '.zip', maxEntries: 500, maxDepth: 6 });
    expect(body.extensions).not.toContain('.zip');
  });

  it('shows what is inside before anything is saved, and cleans up', async () => {
    const { post, calls } = build();
    const res = await post('/api/projects/check').attach('files', await zipOf([['a.md', 'x']]), 'okay.zip');
    expect(res.status).toBe(200);
    expect(res.body.requirements[0].bundle.keptCount).toBe(3);
    expect(res.body.requirements[0].bundle.ignored[0].path).toBe('.DS_Store');
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
    expect(calls.cleaned).toBe(1);
  });

  it('creates the project with the folder structure kept, in reading order, and cleans up', async () => {
    const { post, calls } = build();
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', await zipOf([['a.md', 'x']]), 'okay.zip');
    expect(res.status).toBe(201);
    expect(files(path.join(env.cfg.brdDir, 'loan-approval')).filter((f) => !f.startsWith('.'))).toEqual(['Loan BRD/brd.md', 'Loan BRD/screens/page-1.png', 'Loan BRD/screens/page-2.png']);
    expect(Object.keys(env.store.get('loan-approval').documentChecks)).toEqual(['Loan BRD/brd.md', 'Loan BRD/screens/page-1.png', 'Loan BRD/screens/page-2.png']);
    expect(calls.cleaned).toBe(1);
  });

  it('saves loose files beside the zip, each where it belongs', async () => {
    const { post } = build();
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Notes'), 'notes.md').attach('files', await zipOf([['a.md', 'x']]), 'okay.zip');
    expect(res.status).toBe(201);
    expect(files(path.join(env.cfg.brdDir, 'loan-approval')).filter((f) => !f.startsWith('.'))).toEqual(['Loan BRD/brd.md', 'Loan BRD/screens/page-1.png', 'Loan BRD/screens/page-2.png', 'notes.md']);
  });

  it('refuses with 422, names the file inside, and saves nothing when an entry is blocked', async () => {
    const { post, calls } = build();
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', await zipOf([['a.md', 'x']]), 'bad.zip');
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/Cannot upload "bad.zip"\. "Loan BRD\/evil.ps1" is a script/);
    expect(res.body.reports.requirements[0].bundle.entries[1].verdict).toBe('block');
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
    expect(calls.cleaned).toBe(0);
  });

  it('asks for an OK on a warned file inside a zip, one OK per file, and then saves', async () => {
    const { post, calls } = build();
    const zip = await zipOf([['a.md', 'x']]);
    const first = await post('/api/projects').field('name', 'Loan Approval').attach('files', zip, 'warn.zip');
    expect(first.status).toBe(409);
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
    expect(calls.cleaned).toBe(1);
    const wrong = await post('/api/projects').field('name', 'Loan Approval').field('acknowledged', 'warn.zip').attach('files', zip, 'warn.zip');
    expect(wrong.status).toBe(409);
    const ok = await post('/api/projects').field('name', 'Loan Approval').field('acknowledged', 'warn.zip!Loan BRD/brd.md').attach('files', zip, 'warn.zip');
    expect(ok.status).toBe(201);
    expect(env.store.get('loan-approval').documentChecks['Loan BRD/brd.md'].verdict).toBe('warn');
  });

  it('counts a checker that crashes as a block', async () => {
    const { post } = build();
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', await zipOf([['a.md', 'x']]), 'crash.zip');
    expect(res.status).toBe(422);
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('refuses a second zip in the same request', async () => {
    const { post } = build();
    const zip = await zipOf([['a.md', 'x']]);
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', zip, 'one.zip').attach('files', zip, 'two.zip');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/one zip at a time/i);
  });

  it('adds a zip to an existing project, and never overwrites a folder that is already there', async () => {
    const { post } = build();
    await post('/api/projects').field('name', 'Loan Approval').attach('files', Buffer.from('# Loan'), 'brd.md');
    const zip = await zipOf([['a.md', 'x']]);
    expect((await post('/api/projects/loan-approval/files').attach('files', zip, 'okay.zip')).status).toBe(201);
    expect((await post('/api/projects/loan-approval/files').attach('files', zip, 'okay.zip')).status).toBe(201);
    const saved = files(path.join(env.cfg.brdDir, 'loan-approval')).filter((f) => !f.startsWith('.'));
    expect(saved).toContain('Loan BRD/brd.md');
    expect(saved).toContain('Loan BRD (2)/brd.md');
    expect(saved).toContain('brd.md');
  });

  it('takes a zip on the Organization Artifacts routes, unpacked file by file (see org-zip.test.ts)', async () => {
    const { post } = build();
    const zip = await zipOf([['a.md', 'x']]);
    const org = await post('/api/organization/rules').attach('files', zip, 'rules.zip').field('paths', 'rules.zip');
    expect(org.status).toBe(201);
    // A check that names no group cannot say how the files inside are taken, so it does not pass them.
    const check = await post('/api/projects/check').attach('organizationFiles', zip, 'brand.zip');
    expect(check.body.organization[0].verdict).toBe('block');
    expect(check.body.organization[0].findings[0].id).toBe('unsupported-type');
  });
});

// The real checker (Python), the real limits and a real zip: nothing is faked below.
describe('a zip of a BRD folder: the real checker', () => {
  function real(overrides: Parameters<typeof makeEnv>[0] = {}) {
    env = makeEnv({ repoRoot: REPO_ROOT, maxFiles: 5, maxFileBytes: 5 * 1024 * 1024, ...overrides });
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings });
    return (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN);
  }
  const BRD = '# Loan Approval Workflow\n\n## Scope\nIn scope: intake and approval.\n\n## Functional Requirements\n- REQ-1 The system shall register every application.\n- REQ-2 The system must run a credit check.\n- REQ-3 An officer should review large loans.\n\n## Process Steps\n1. The applicant submits the form.\n2. The system checks the credit score.\n3. The officer decides.\n';

  it('saves a folder of page images and a Markdown file in order, and ignores system files', { timeout: 60_000 }, async () => {
    const post = real();
    const zip = await zipOf([
      ['Loan BRD/screens/page-10.png', PNG], ['Loan BRD/screens/page-2.png', PNG], ['Loan BRD/screens/page-1.png', PNG],
      ['Loan BRD/brd.md', BRD], ['Loan BRD/.DS_Store', 'x'],
    ]);
    const checked = await post('/api/projects/check').attach('files', zip, 'whatever.zip');
    const bundle = checked.body.requirements[0].bundle;
    expect(checked.body.requirements[0].verdict).toBe('ok');
    expect(bundle.entries.map((e: BundleEntry) => e.path)).toEqual(['Loan BRD/brd.md', 'Loan BRD/screens/page-1.png', 'Loan BRD/screens/page-2.png', 'Loan BRD/screens/page-10.png']);
    expect(bundle.ignored.map((i: { path: string }) => i.path)).toEqual(['Loan BRD/.DS_Store']);
    expect(bundle.suggestedName).toBe('Loan Approval Workflow');
    const created = await post('/api/projects').field('name', 'Loan Approval Workflow').attach('files', zip, 'whatever.zip');
    expect(created.status).toBe(201);
    expect(files(path.join(env.cfg.brdDir, 'loan-approval-workflow')).filter((f) => !f.startsWith('.'))).toEqual([
      'Loan BRD/brd.md', 'Loan BRD/screens/page-1.png', 'Loan BRD/screens/page-10.png', 'Loan BRD/screens/page-2.png',
    ]);
  });

  it('refuses a hostile zip with the entry named, and writes nothing outside the project folder', { timeout: 60_000 }, async () => {
    const post = real();
    const marker = path.join(env.root, 'evil.md');
    const zip = await zipOf([['../evil.md', BRD], ['brd.md', BRD], ['inner.zip', 'PK\u0003\u0004x'], ['run.ps1', 'Write-Host hi']]);
    const res = await post('/api/projects').field('name', 'Loan Approval').attach('files', zip, 'brd.zip');
    expect(res.status).toBe(422);
    expect(res.body.error).toContain('"../evil.md"');
    const ids = res.body.reports.requirements[0].bundle.entries.flatMap((e: BundleEntry) => e.findings.map((f) => f.id));
    expect(ids).toEqual(expect.arrayContaining(['zip-path', 'nested-archive', 'zip-dangerous-entry']));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(env.cfg.brdDir)).toEqual([]);
  });

  it('refuses a zip over the environment limits, in plain words', { timeout: 60_000 }, async () => {
    env = makeEnv({ repoRoot: REPO_ROOT, maxFiles: 5 });
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, bundleLimits: loadBundleLimits(REPO_ROOT, { STUDIO_BUNDLE_MAX_ENTRIES: '2' }) });
    const res = await request(app).post('/api/projects/check').set('Host', HOST).set('Origin', ORIGIN)
      .attach('files', await zipOf([['a.md', BRD], ['b.md', BRD], ['c.md', BRD]]), 'many.zip');
    expect(res.body.requirements[0].verdict).toBe('block');
    expect(res.body.requirements[0].findings[0].message).toMatch(/holds 3 files, more than the 2 allowed/);
  });
});
