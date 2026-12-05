import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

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

function get(url: string) {
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  return request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings })).get(url).set('Host', HOST);
}
const code = (rel: string) => get(`/api/projects/loan/code?path=${encodeURIComponent(rel)}`);
const names = (nodes: { name: string }[] | undefined) => (nodes ?? []).map((n) => n.name);

describe('GET /api/projects/:slug/tree', () => {
  it('lists the generated folder, folders first then names without regard to case', async () => {
    put('backend/pom.xml', '<project/>');
    put('backend/src/main/java/App.java', 'class App {}');
    put('frontend/src/App.tsx', 'export {}');
    put('README.md', '# hi');
    put('Zeta.txt', 'z');
    put('alpha.txt', 'a');
    const res = await get('/api/projects/loan/tree');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'loan', path: '', type: 'dir', truncated: false });
    expect(names(res.body.children)).toEqual(['backend', 'frontend', 'alpha.txt', 'README.md', 'Zeta.txt']);
    const backend = res.body.children[0];
    expect(backend).toMatchObject({ path: 'backend', type: 'dir' });
    expect(names(backend.children)).toEqual(['src', 'pom.xml']);
    const pom = backend.children[1];
    expect(pom).toMatchObject({ path: 'backend/pom.xml', type: 'file', size: 10 });
    expect(backend.children[0].children[0].children[0].children[0].path).toBe('backend/src/main/java/App.java');
  });

  it('omits heavy and internal folders, and secrets', async () => {
    put('node_modules/x/index.js', '1');
    for (const dir of ['target', '.git', '.venv', 'venv', 'dist', 'build', 'out', '.gradle', '.idea', '.vscode', '__pycache__', 'coverage', '.agents']) put(`${dir}/f.txt`, '1');
    put('backend/node_modules/y.js', '1');
    for (const name of ['.env', '.env.local', 'cert.pem', 'tls.KEY', 'a.p12', 'b.pfx', 'id_rsa', 'id_rsa.pub', 'store.keystore']) put(name, 'secret');
    put('.env.example', 'PORT=1');
    put('src/app.ts', 'ok');
    const res = await get('/api/projects/loan/tree');
    expect(names(res.body.children)).toEqual(['backend', 'src', '.env.example']);
    expect(res.body.children[0].children).toEqual([]);
  });

  it('skips links and never follows them', async () => {
    put('real.txt', 'x');
    fs.symlinkSync(outside, path.join(env.cfg.projectsDir, 'loan', 'escape'), 'junction');
    const res = await get('/api/projects/loan/tree');
    expect(names(res.body.children)).toEqual(['real.txt']);
  });

  it('stops listing at the cap and says so', async () => {
    for (let i = 0; i < 12; i++) put(`d${i}/f.txt`, 'x');
    const { listCodeTree } = await import('../src/code.js');
    const tree = listCodeTree(env.store.projectPath('loan'), 'loan', 5);
    expect(tree.truncated).toBe(true);
    let count = 0;
    const walk = (n: { children?: unknown[] }) => (n.children ?? []).forEach((c) => { count++; walk(c as { children?: unknown[] }); });
    walk(tree);
    expect(count).toBe(5);
  });

  it('is an empty tree for a project that has generated nothing, and a plain 404 for an unknown project', async () => {
    fs.rmSync(path.join(env.cfg.projectsDir, 'loan'), { recursive: true });
    const empty = await get('/api/projects/loan/tree');
    expect(empty.status).toBe(200);
    expect(empty.body.children).toEqual([]);
    const unknown = await get('/api/projects/nope/tree');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Unknown project.' });
  });
});

describe('GET /api/projects/:slug/code', () => {
  it('returns text with its language and size', async () => {
    put('backend/src/Main.java', 'class Main {}\n');
    put('backend/src/main/resources/loan.bpmn', '<definitions/>');
    put('Makefile', 'all:');
    const java = await code('backend/src/Main.java');
    expect(java.status).toBe(200);
    expect(java.body).toEqual({ path: 'backend/src/Main.java', kind: 'text', language: 'java', size: 14, content: 'class Main {}\n' });
    expect((await code('backend/src/main/resources/loan.bpmn')).body.language).toBe('xml');
    expect((await code('Makefile')).body.language).toBe('text');
  });

  it.each([
    ['a.kt', 'kt'], ['a.json', 'json'], ['a.yml', 'yaml'], ['a.yaml', 'yaml'], ['a.properties', 'properties'], ['a.md', 'md'],
    ['a.ts', 'ts'], ['a.tsx', 'tsx'], ['a.js', 'js'], ['a.jsx', 'jsx'], ['a.css', 'css'], ['a.html', 'html'], ['a.py', 'py'], ['a.sql', 'sql'],
    ['a.sh', 'sh'], ['a.bat', 'bat'], ['a.gradle', 'gradle'], ['a.toml', 'toml'], ['a.txt', 'text'], ['a.dmn', 'xml'], ['a.svg', 'xml'],
  ])('names the language of %s', async (file, language) => {
    put(file, 'x');
    const res = await code(file);
    expect(res.body.kind).toBe('text');
    expect(res.body.language).toBe(language);
  });

  it('returns small pictures as data URLs and svg as text', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    put('frontend/public/logo.png', png);
    put('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const image = await code('frontend/public/logo.png');
    expect(image.body).toMatchObject({ kind: 'image', size: png.length });
    expect(image.body.dataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`);
    expect(image.body.content).toBeUndefined();
    expect((await code('icon.svg')).body).toMatchObject({ kind: 'text', language: 'xml' });
  });

  it('reports a picture over 1 MB as too large, without its bytes', async () => {
    put('big.png', Buffer.alloc(1024 * 1024 + 1, 1));
    const res = await code('big.png');
    expect(res.body).toEqual({ path: 'big.png', kind: 'toolarge', language: 'text', size: 1024 * 1024 + 1 });
  });

  it('reports a text file over 512 KB as too large, with its size only', async () => {
    put('huge.txt', 'a'.repeat(512 * 1024 + 1));
    const res = await code('huge.txt');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ path: 'huge.txt', kind: 'toolarge', language: 'text', size: 512 * 1024 + 1 });
  });

  it('treats a NUL byte early on, or a known binary extension, as binary', async () => {
    put('data.dat', Buffer.from([65, 66, 0, 67]));
    put('lib.jar', 'PK plain looking text');
    const dat = await code('data.dat');
    expect(dat.body).toEqual({ path: 'data.dat', kind: 'binary', language: 'text', size: 4 });
    expect((await code('lib.jar')).body.kind).toBe('binary');
  });

  it.each([
    ['dot dot', '../secret.txt'], ['inner dot dot', 'backend/../../x'], ['absolute', '/etc/passwd'], ['drive letter', 'C:/Windows/win.ini'],
    ['backslashes', '..\\secret.txt'], ['empty', ''], ['directory', 'backend'],
  ])('refuses %s', async (_name, rel) => {
    put('backend/a.txt', 'x');
    const res = await code(rel);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'That file is not available.' });
  });

  it('refuses an encoded traversal in the raw query', async () => {
    const encoded = await get('/api/projects/loan/code?path=..%2fsecret.txt');
    expect(encoded.status).toBe(404);
    const double = await get('/api/projects/loan/code?path=%2e%2e%2f%2e%2e%2fsecret.txt');
    expect(double.status).toBe(404);
    const nul = await get('/api/projects/loan/code?path=a.txt%00.png');
    expect(nul.status).toBe(404);
  });

  it('refuses a file reached through a link that leaves the project', async () => {
    fs.symlinkSync(outside, path.join(env.cfg.projectsDir, 'loan', 'escape'), 'junction');
    const res = await code('escape/secret.txt');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('top secret');
  });

  it('refuses secrets and files inside omitted folders', async () => {
    put('.env', 'TOKEN=abc');
    put('backend/.env.production', 'TOKEN=abc');
    put('keys/server.pem', 'key');
    put('node_modules/x/index.js', '1');
    put('.agents/generation-state.json', '{}');
    put('.env.example', 'PORT=1');
    for (const rel of ['.env', 'backend/.env.production', 'keys/server.pem', 'node_modules/x/index.js', '.agents/generation-state.json']) {
      expect((await code(rel)).status, rel).toBe(404);
    }
    expect((await code('.env.example')).body.content).toBe('PORT=1');
  });

  it('is a plain 404 for an unknown project or file', async () => {
    expect((await get('/api/projects/nope/code?path=a.txt')).body).toEqual({ error: 'Unknown project.' });
    expect((await code('missing.txt')).body).toEqual({ error: 'That file is not available.' });
  });
});
