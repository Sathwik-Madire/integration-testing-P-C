import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { c7StartScript, launcherPath, type CamundaInstall } from '../src/camunda-install.js';
import { inferBackend } from '../src/live-infer.js';
import { LiveService, validateLive } from '../src/live.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-backend-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function project(files: Record<string, string | object>): void {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
}
const install = (version: string, runnable = true): CamundaInstall => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir: 'C:/camunda/c8run', runnable });
const none = { engine: null, engineVersion: null, installs: [] };
const SPRING_POM = '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>';

describe('inferBackend: Spring', () => {
  it('reads server.port from a nested application.yml and starts with the Maven goal from the project folder', () => {
    project({ 'backend/pom.xml': SPRING_POM, 'backend/src/main/resources/application.yml': 'camunda:\n  client:\n    rest-address: http://localhost:8080\nserver:\n  port: 8090\n' });
    expect(inferBackend(dir, none)).toEqual({
      baseUrl: 'http://localhost:8090/',
      start: [{ name: 'Backend', cwd: '.', command: 'mvn -f backend/pom.xml spring-boot:run' }],
      prerequisites: [],
    });
  });

  it('reads the dotted form, application.properties, and a default inside a placeholder', () => {
    project({ 'backend/pom.xml': SPRING_POM, 'backend/src/main/resources/application.properties': 'server.port=9001\n' });
    expect(inferBackend(dir, none)?.baseUrl).toBe('http://localhost:9001/');
    fs.rmSync(path.join(dir, 'backend/src/main/resources/application.properties'));
    project({ 'backend/src/main/resources/application.yml': 'server:\n  port: ${PORT:9002}\n' });
    expect(inferBackend(dir, none)?.baseUrl).toBe('http://localhost:9002/');
  });

  it('uses 8080 when nothing sets a port, and ignores a port that belongs to another section', () => {
    project({ 'backend/pom.xml': SPRING_POM, 'backend/src/main/resources/application.yml': 'management:\n  server:\n    port: 9999\n' });
    expect(inferBackend(dir, none)?.baseUrl).toBe('http://localhost:8080/');
  });

  it('adds the actuator health address only when the actuator dependency is there', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    expect(inferBackend(dir, none)?.healthUrl).toBeUndefined();
    project({ 'backend/pom.xml': SPRING_POM.replace('spring-boot-starter-web', 'spring-boot-starter-actuator') });
    expect(inferBackend(dir, none)?.healthUrl).toBe('http://localhost:8080/actuator/health');
  });
});

describe('inferBackend: workers', () => {
  it('starts a Node worker from its package.json, with no address of its own', () => {
    project({ 'backend/package.json': { name: 'worker', scripts: { build: 'tsc', worker: 'node dist/worker.js', start: 'node dist/index.js' } } });
    expect(inferBackend(dir, none)).toEqual({ baseUrl: null, start: [{ name: 'Backend', cwd: 'backend', command: 'npm run worker' }], prerequisites: [] });
  });

  it('takes a port written in the start script', () => {
    project({ 'server/package.json': { scripts: { start: 'PORT=4500 node index.js' } } });
    const backend = inferBackend(dir, none);
    expect(backend?.baseUrl).toBe('http://localhost:4500/');
    expect(backend?.start).toEqual([{ name: 'Backend', cwd: 'server', command: 'npm start' }]);
  });

  it('does not take the frontend for the backend', () => {
    project({ 'frontend/package.json': { scripts: { dev: 'vite' } } });
    expect(inferBackend(dir, none)).toBeNull();
  });

  it('finds a Go and a Python worker entry', () => {
    project({ 'backend/go.mod': 'module x', 'backend/cmd/worker/main.go': 'package main' });
    expect(inferBackend(dir, none)?.start).toEqual([{ name: 'Backend', cwd: 'backend', command: 'go run ./cmd/worker' }]);
    fs.rmSync(path.join(dir, 'backend'), { recursive: true });
    project({ 'backend/worker.py': 'print(1)' });
    expect(inferBackend(dir, none)?.start).toEqual([{ name: 'Backend', cwd: 'backend', command: 'python worker.py' }]);
  });

  it('finds nothing in an empty project', () => {
    expect(inferBackend(dir, none)).toBeNull();
  });
});

describe('inferBackend: what has to run first', () => {
  const spring = () => project({ 'backend/pom.xml': SPRING_POM });

  it('Camunda needs the Camunda 8 Run of the project version, started from the detected folder', () => {
    spring();
    const backend = inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [install('8.7.4'), install('8.9.19')] });
    expect(backend?.prerequisites).toEqual([{ name: 'Camunda 8 Run 8.9.19', command: `${launcherPath(install('8.9.19'))} start` }]);
    expect(backend?.note).toBeUndefined();
  });

  it('says plainly which version is missing when only another one is installed, and gives no command for it', () => {
    spring();
    const backend = inferBackend(dir, { engine: 'camunda', engineVersion: '8.7', installs: [install('8.9.19')] });
    expect(backend?.prerequisites).toEqual([]);
    expect(backend?.note).toBe('Camunda 8 Run 8.7 is not installed on this computer. Install Camunda 8 Run 8.7 to run this project. Camunda 8 Run 8.9.19 is installed.');
  });

  it('says so when the start program of the right version is missing', () => {
    spring();
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [install('8.9.19', false)] })?.note).toContain('start program is missing');
  });

  it('a Camunda project with no recorded version still gets its prerequisite from the newest install', () => {
    spring();
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: null, installs: [install('8.9.19')] })?.prerequisites).toHaveLength(1);
  });

  it('a Camunda project with no version and nothing installed says Camunda 8 Run is not installed', () => {
    spring();
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: null, installs: [] })?.note).toBe('Camunda 8 Run is not installed on this computer.');
  });

  it('puts quotes around a start program whose folder has a space', () => {
    spring();
    const spaced = { ...install('8.9.19'), dir: 'C:/Program Files/c8run' };
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [spaced] })?.prerequisites[0].command).toBe(`"${launcherPath(spaced)}" start`);
  });
});

describe('validateLive: the backend the pipeline wrote', () => {
  const backend = { baseUrl: 'http://localhost:8090/', healthUrl: 'http://localhost:8090/actuator/health', start: [{ name: 'Backend', cwd: 'backend', command: 'mvn spring-boot:run' }], prerequisites: [{ name: 'Camunda 8 Run', command: './c8run start' }] };

  it('keeps a well-formed backend', () => {
    const { live, problems } = validateLive({ baseUrl: 'http://localhost:5173/', backend });
    expect(problems).toBe(0);
    expect(live?.backend).toEqual(backend);
  });

  it('is optional', () => {
    expect(validateLive({ baseUrl: 'http://localhost:5173/' }).live?.backend).toBeNull();
  });

  it('drops an address that is not on this computer and counts it', () => {
    const { live, problems } = validateLive({ backend: { ...backend, baseUrl: 'http://example.com/' } });
    expect(live?.backend).toBeNull();
    expect(problems).toBe(1);
  });

  it('drops a health address off this computer, a folder that leaves the project and incomplete steps, counting each', () => {
    const { live, problems } = validateLive({ backend: { ...backend, healthUrl: 'https://localhost:1/', start: [{ name: 'a', cwd: '../x', command: 'c' }, { name: 'b' }], prerequisites: [{ name: 'only a name' }] } });
    expect(live?.backend).toEqual({ baseUrl: 'http://localhost:8090/', start: [], prerequisites: [] });
    expect(problems).toBe(4);
  });

  it('a backend that is not an object is one problem', () => {
    expect(validateLive({ backend: 'x' })).toMatchObject({ live: { backend: null }, problems: 1 });
  });
});

// ---- the served answer ----
let env: TestEnv;
const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
  env?.cleanup();
});
async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

function build(installs: CamundaInstall[] = [], installs7: CamundaInstall[] = []) {
  env = makeEnv();
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const live = new LiveService(env.store, { timeoutMs: 300, cacheMs: 0, detectInstalls: () => installs, detectInstalls7: () => installs7 });
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, live });
  env.store.create('shop', 'Shop');
  const root = path.join(env.cfg.projectsDir, 'shop');
  const write = (name: string, body: string | object) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), typeof body === 'string' ? body : JSON.stringify(body));
  };
  const get = () => request(app).get('/api/projects/shop/live').set('Host', TEST_HOST);
  return { write, get };
}

describe('GET /api/projects/:slug/live: backend', () => {
  it('is inferred from the code, down when nothing answers, with the engine prerequisite from the project version', async () => {
    const { write, get } = build([install('8.9.19')]);
    write('backend/pom.xml', SPRING_POM);
    write('backend/src/main/resources/application.yml', 'server:\n  port: 1\n');
    write('.agents/generation-state.json', { engine: 'camunda', engineVersion: '8.9', projectName: 'Shop', stages: {} });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.screens).toEqual([]);
    expect(res.body.backend).toMatchObject({ baseUrl: 'http://localhost:1/', status: 'down', start: [{ name: 'Backend', cwd: '.', command: 'mvn -f backend/pom.xml spring-boot:run' }] });
    expect(res.body.backend.prerequisites).toHaveLength(1);
    expect(res.body.backend.prerequisites[0].name).toBe('Camunda 8 Run 8.9.19');
  });

  it('the project\'s own chosen version wins over the state file', async () => {
    const { write, get } = build([install('8.9.19')]);
    env.store.update('shop', { engine: 'camunda', engineVersion: '8.7' });
    write('backend/pom.xml', SPRING_POM);
    const body = (await get()).body;
    expect(body.backend.prerequisites).toEqual([]);
    expect(body.backend.note).toContain('Camunda 8 Run 8.7 is not installed');
  });

  it('is up when the address answers, and the file wins over inference', async () => {
    const { write, get } = build();
    const port = await serve((_q, r) => r.end('SECRET BODY'));
    write('backend/pom.xml', SPRING_POM);
    write('.agents/live-urls.json', { baseUrl: 'http://localhost:5173/', backend: { baseUrl: `http://127.0.0.1:${port}/`, start: [{ name: 'Backend', cwd: 'backend', command: 'run it' }] } });
    const res = await get();
    expect(res.body.backend).toEqual({ baseUrl: `http://127.0.0.1:${port}/`, status: 'up', start: [{ name: 'Backend', cwd: 'backend', command: 'run it' }], prerequisites: [] });
    expect(JSON.stringify(res.body)).not.toContain('SECRET BODY');
  });

  it('asks the health address when there is one: a failing health makes it down', async () => {
    const { write, get } = build();
    const port = await serve((q, r) => { r.statusCode = q.url === '/health' ? 503 : 200; r.end(); });
    write('.agents/live-urls.json', { backend: { baseUrl: `http://127.0.0.1:${port}/`, healthUrl: `http://127.0.0.1:${port}/health`, start: [], prerequisites: [] } });
    expect((await get()).body.backend.status).toBe('down');
  });

  it('a worker with no address has no status', async () => {
    const { write, get } = build();
    write('backend/package.json', { scripts: { worker: 'node w.js' } });
    expect((await get()).body.backend).toMatchObject({ baseUrl: null, status: null });
  });

  it('is null when the code says nothing, and the screens still come from the file', async () => {
    const { write, get } = build();
    write('.agents/live-urls.json', { baseUrl: 'http://localhost:5173/', screens: [{ name: 'Home', path: '/' }] });
    const body = (await get()).body;
    expect(body.backend).toBeNull();
    expect(body.screens).toHaveLength(1);
  });

  it('carries no log or process output: only the documented fields', async () => {
    const { write, get } = build();
    write('backend/pom.xml', SPRING_POM);
    expect(Object.keys((await get()).body.backend).sort()).toEqual(['baseUrl', 'prerequisites', 'start', 'status']);
  });
});

describe('inferBackend: the AI provider key of an agentic project', () => {
  const spring = () => project({ 'backend/pom.xml': SPRING_POM });
  const yes = { enabled: true as const, provider: 'openai', model: 'gpt-x', secretName: 'MY_LLM_KEY' };
  const setCommand = process.platform === 'win32' ? '$env:SECRET_MY_LLM_KEY = "<your key>"' : 'export SECRET_MY_LLM_KEY="<your key>"';
  const plainCommand = (name: string) => (process.platform === 'win32' ? `$env:${name} = "<your key>"` : `export ${name}="<your key>"`);

  it('lists setting the key as an environment variable first, then Camunda 8 Run, and never holds a key', () => {
    spring();
    const backend = inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [install('8.9.19')], agentic: yes });
    expect(backend?.prerequisites).toEqual([
      { name: 'Set your OpenAI key as SECRET_MY_LLM_KEY in the same window, before Camunda 8 Run starts', command: setCommand },
      { name: 'Camunda 8 Run 8.9.19', command: `${launcherPath(install('8.9.19'))} start` },
    ]);
  });

  it('still lists the key when Camunda 8 Run is missing', () => {
    spring();
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [], agentic: yes })?.prerequisites).toHaveLength(1);
  });

  it('lists one variable per provider of a chain, in order, and says the workflow keeps running on the next one', () => {
    spring();
    const chain = { ...yes, providers: [{ provider: 'openai', model: 'gpt-x', secretName: 'MY_LLM_KEY' }, { provider: 'groq', model: 'm', secretName: 'GROQ_BACKUP' }, { provider: 'ollama', model: 'llama3', secretName: 'OLLAMA_API_KEY' }] };
    const camunda = inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [], agentic: chain })?.prerequisites;
    expect(camunda?.map((p) => p.command)).toEqual([setCommand, plainCommand('SECRET_GROQ_BACKUP'), 'ollama serve']);
    expect(camunda?.[1].name).toMatch(/backup Groq key as SECRET_GROQ_BACKUP.*keeps running on it/);
    expect(JSON.stringify(camunda)).not.toMatch(/sk-/);
  });

  it('names Ollama instead of a key for a provider that runs on this computer', () => {
    spring();
    const ollama = { ...yes, provider: 'ollama', secretName: 'OLLAMA_API_KEY' };
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [], agentic: ollama })?.prerequisites[0]).toEqual({ name: 'Ollama running on this computer', command: 'ollama serve' });
  });

  it('adds nothing for agentic No, or no choice', () => {
    spring();
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [install('8.9.19')], agentic: { enabled: false } })?.prerequisites).toHaveLength(1);
    expect(inferBackend(dir, { engine: 'camunda', engineVersion: '8.9', installs: [install('8.9.19')], agentic: null })?.prerequisites).toHaveLength(1);
  });
});

describe('inferBackend: Camunda 7 Run', () => {
  const install7 = (version: string, runnable = true): CamundaInstall => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir: `C:/camunda/camunda-bpm-run-${version}`, runnable });
  const ctx = (installs7: CamundaInstall[], engineVersion: string | null = '7.24.0') => ({ engine: 'camunda7', engineVersion, installs: [], installs7 });

  it('names Camunda 7 Run of exactly the project version, with its start script', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    const backend = inferBackend(dir, ctx([install7('7.23.0'), install7('7.24.0')]));
    expect(backend?.prerequisites).toEqual([{ name: 'Camunda 7 Run 7.24.0', command: c7StartScript(install7('7.24.0')) }]);
    expect(backend?.note).toBeUndefined();
  });
  it('quotes a start script with a space in its path', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    const spaced = { ...install7('7.24.0'), dir: 'C:/Program Files/camunda/camunda-bpm-run-7.24.0' };
    expect(inferBackend(dir, ctx([spaced]))?.prerequisites[0].command).toBe(`"${c7StartScript(spaced)}"`);
  });
  it('says installed 7.23.0 but the project needs 7.24.0, and names no program to start', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    const backend = inferBackend(dir, ctx([install7('7.23.0')]));
    expect(backend?.prerequisites).toEqual([]);
    expect(backend?.note).toBe('Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0. Install Camunda 7 Run 7.24.0 to run this project.');
  });
  it('says when it is not installed or its start program is missing', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    expect(inferBackend(dir, ctx([]))?.note).toContain('Camunda 7 Run 7.24.0 is not installed');
    expect(inferBackend(dir, ctx([install7('7.24.0', false)]))?.note).toContain('start program is missing');
  });
  it('reads a Pega to Camunda 7 project the same way', () => {
    project({ 'backend/pom.xml': SPRING_POM });
    expect(inferBackend(dir, { ...ctx([install7('7.24.0')]), engine: 'camunda7' })?.prerequisites).toHaveLength(1);
  });
});

describe('GET /api/projects/:slug/live: Camunda 7 backend', () => {
  it('names Camunda 7 Run from the full version in the state file', async () => {
    const { write, get } = build([], [{ version: '7.24.0', minor: '7.24', dir: 'C:/camunda/camunda-bpm-run-7.24.0', runnable: true }]);
    write('backend/pom.xml', SPRING_POM);
    write('.agents/generation-state.json', { engine: 'camunda7', engineVersion: '7.24.0', projectName: 'Shop', stages: {} });
    const body = (await get()).body;
    expect(body.backend.prerequisites.map((p: { name: string }) => p.name)).toEqual(['Camunda 7 Run 7.24.0']);
  });
  it('says plainly that the installed version is not the one the project records', async () => {
    const { write, get } = build([], [{ version: '7.23.0', minor: '7.23', dir: 'C:/camunda/camunda-bpm-run-7.23.0', runnable: true }]);
    env.store.update('shop', { engine: 'camunda7', engineVersion: '7.24.0' });
    write('backend/pom.xml', SPRING_POM);
    const body = (await get()).body;
    expect(body.backend.prerequisites).toEqual([]);
    expect(body.backend.note).toContain('Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0');
  });
});
