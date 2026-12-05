import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, testPython, type TestEnv, TEST_HOST } from './helpers.js';

let env: TestEnv;
let outside: string;
const HOST = TEST_HOST;

function put(rel: string, content: string | Buffer) {
  const file = path.join(env.cfg.projectsDir, 'loan', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeEach(() => {
  env = makeEnv();
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  env.store.create('loan', 'Loan');
  fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan'), { recursive: true });
});
afterEach(() => {
  env.cleanup();
  fs.rmSync(outside, { recursive: true, force: true });
});

function get(url: string, zipLimits?: { bytes: number; entries: number }) {
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, zipLimits });
  return request(app).get(url).set('Host', HOST).buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
}

/** Lists and reads the archive with Python's zipfile, the reference reader. */
function listing(bytes: Buffer): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-zipread-'));
  try {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, bytes);
    const script = 'import sys, json, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({i.filename: z.read(i).decode("utf-8") for i in z.infolist()}))';
    const run = spawnSync(testPython().file, [...testPython().args, '-I', '-c', script, file], { encoding: 'utf-8' });
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('GET /api/projects/:slug/code.zip', () => {
  it('sends the files the tree shows, under a folder named for the project, with download headers', async () => {
    put('backend/pom.xml', '<project/>');
    put('backend/src/App.java', 'class App {}');
    put('README.md', '# Loan');
    put('.env.example', 'TOKEN=');
    const res = await get('/api/projects/loan/code.zip');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="loan-code.zip"');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(listing(res.body)).toEqual({
      'loan/backend/pom.xml': '<project/>', 'loan/backend/src/App.java': 'class App {}', 'loan/README.md': '# Loan', 'loan/.env.example': 'TOKEN=',
    });
  });

  it('ships .env.example (names only) and never a real .env of any kind, in any folder', async () => {
    const sentinel = `synthetic-${Math.random().toString(36).slice(2)}`;
    put('backend/pom.xml', '<project/>');
    put('backend/.env.example', 'ALPHA_ONE=');
    put('ui/.env.example', 'ALPHA_ONE=');
    for (const name of ['.env', '.env.local', '.env.production', '.env.test', 'ui/.env', 'backend/.env.development.local', 'backend/.env.local']) put(name, `ALPHA_ONE=${sentinel}`);
    const body = (await get('/api/projects/loan/code.zip')).body;
    const files = listing(body);
    expect(Object.keys(files).sort()).toEqual(['loan/backend/.env.example', 'loan/backend/pom.xml', 'loan/ui/.env.example']);
    expect(JSON.stringify(files)).not.toContain(sentinel);
  });

  it('sends only the migrated application and models for a migration project, not the Camunda 7 copy or the documents', async () => {
    env.store.update('loan', { engine: 'migration' });
    put('app/pom.xml', '<project/>');
    put('resources/loan.bpmn', '<bpmn/>');
    put('c7-source/loan.bpmn', '<old/>');
    put('docs/loan-assessment-v1.md', '# Assessment');
    expect(Object.keys(listing((await get('/api/projects/loan/code.zip')).body)).sort()).toEqual(['loan/app/pom.xml', 'loan/resources/loan.bpmn']);
  });

  it('keeps the real Java package folder in the archive, never the hyphenated project name the tree shows', async () => {
    put('backend/src/main/java/loanapproval/App.java', 'package loanapproval;');
    put('backend/src/test/java/loanapproval/AppTest.java', 'package loanapproval;');
    const names = Object.keys(listing((await get('/api/projects/loan/code.zip')).body)).sort();
    expect(names).toEqual(['loan/backend/src/main/java/loanapproval/App.java', 'loan/backend/src/test/java/loanapproval/AppTest.java']);
    expect(names.some((n) => n.includes('loan-approval'))).toBe(false);
  });

  it('leaves out dependencies, build output, secrets, keys, links and its own earlier download', async () => {
    put('keep.txt', 'ok');
    put('node_modules/x/index.js', 'x');
    put('backend/target/app.jar', 'x');
    put('.git/config', 'x');
    put('.agents/state.json', 'x');
    put('.env', 'TOKEN=abc');
    put('backend/.env.production', 'TOKEN=abc');
    put('certs/server.pem', 'x');
    put('certs/id_rsa', 'x');
    put('loan-code.zip', 'old');
    fs.symlinkSync(outside, path.join(env.cfg.projectsDir, 'loan', 'escape'), 'junction');
    const res = await get('/api/projects/loan/code.zip');
    expect(Object.keys(listing(res.body))).toEqual(['loan/keep.txt']);
    expect(res.body.includes(Buffer.from('top secret'))).toBe(false);
  });

  it('is a valid, empty archive for a project with no files', async () => {
    const res = await get('/api/projects/loan/code.zip');
    expect(res.status).toBe(200);
    expect(listing(res.body)).toEqual({});
  });

  it('is a plain 404 for an unknown project and is refused from another host', async () => {
    const res = await get('/api/projects/nope/code.zip');
    expect(res.status).toBe(404);
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const other = await request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings })).get('/api/projects/loan/code.zip').set('Host', 'evil.test');
    expect(other.status).toBe(403);
  });

  it('answers 413 in plain words when the files are over the size cap', async () => {
    put('big.txt', 'x'.repeat(3000));
    const res = await get('/api/projects/loan/code.zip', { bytes: 2048, entries: 3000 });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(JSON.parse(res.body.toString()).error).toMatch(/too large to download.*limit of 2\.0 KB/);
  });

  it('answers 413 when there are more files than the cap', async () => {
    for (let i = 0; i < 6; i++) put(`f${i}.txt`, 'x');
    const res = await get('/api/projects/loan/code.zip', { bytes: 1024 * 1024, entries: 4 });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body.toString()).error).toMatch(/more than 4 files/);
  });
});

describe('what a code base leaves out', () => {
  const OMITTED = [
    // virtual environments and dependencies
    '.venv/bin/python', 'venv/pyvenv.cfg', 'env/pyvenv.cfg', 'env/lib/site.py', 'node_modules/x/index.js', 'backend/node_modules/y/index.js',
    // build output
    'target/app.jar', 'backend/target/classes/A.txt', 'build/out.txt', 'dist/bundle.js', 'out/x.txt', '.next/cache/a', '.nuxt/a', '.turbo/a', '.parcel-cache/a', '.gradle/a',
    // caches and tests output
    '__pycache__/m.txt', 'pkg/__pycache__/m.txt', '.pytest_cache/a', '.mypy_cache/a', '.ruff_cache/a', '.tox/a', 'mylib.egg-info/PKG-INFO', '.cache/a', 'coverage/lcov.info', '.nyc_output/a',
    // compiled and leftover files
    'pkg/m.pyc', 'pkg/m.pyo', 'A.class', 'run.log', 'logs/app.txt', 'app.iml', 'notes.swp', 'notes.txt~', 'x.tmp', 'x.bak', '.DS_Store', 'sub/Thumbs.db',
    // editors, version control, pipeline state
    '.idea/a.xml', '.vscode/settings.json', '.git/config', '.agents/state.json', 'graphify-out/graph.json',
    // secrets
    '.env', '.env.local', 'backend/.env.production', 'k/server.pem', 'k/server.key', 'k/id_rsa', 'k/store.p12', 'k/store.pfx', 'k/app.keystore',
    // the project's own .gitignore
    'generated/a.txt', 'secret-notes.txt', 'backend/scratch/b.txt', 'backend/only-here.txt',
  ];
  const KEPT = [
    '.gitignore', 'backend/.gitignore', 'README.md', 'backend/pom.xml', 'frontend/package.json', 'backend/src/App.java', 'frontend/src/App.tsx', '.env.example',
    'backend/env/config.yaml', 'docs/architecture.md', 'keep-me.txt', 'backend/src/only-here.txt',
  ];

  it('omits every category from the tree and the zip, and keeps the source, manifests, .env.example and .gitignore', async () => {
    for (const rel of KEPT) put(rel, rel === '.gitignore' ? 'generated/\n*.txt.orig\nsecret-*.txt\n' : rel === 'backend/.gitignore' ? '/scratch/\n/only-here.txt\n' : `kept ${rel}`);
    for (const rel of OMITTED) if (rel !== '.gitignore') put(rel, `omitted ${rel}`);
    const zip = await get('/api/projects/loan/code.zip');
    const inZip = Object.keys(listing(zip.body)).map((n) => n.replace(/^loan\//, '')).sort();
    expect(inZip).toEqual([...KEPT].sort());
    const { listCodeTree } = await import('../src/code.js');
    const inTree: string[] = [];
    const walk = (nodes: { path: string; type: string; children?: unknown[] }[]) => nodes.forEach((n) => (n.type === 'file' ? inTree.push(n.path) : walk((n.children ?? []) as never)));
    walk(listCodeTree(env.store.projectPath('loan'), 'loan').children ?? []);
    expect(inTree.sort()).toEqual([...KEPT].sort());
  });

  it('refuses to read an omitted file through the code route too', async () => {
    put('.gitignore', 'generated/\n');
    put('generated/a.txt', 'x');
    put('node_modules/x/i.js', 'x');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings });
    for (const rel of ['generated/a.txt', 'node_modules/x/i.js']) {
      const res = await request(app).get(`/api/projects/loan/code?path=${encodeURIComponent(rel)}`).set('Host', HOST);
      expect(res.status).toBe(404);
    }
  });
});
