import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { agentHeadersFor, TEST_AGENT_TOKENS } from './agent-test-secret.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { CamundaInstall } from '../src/camunda-install.js';
import type { RestartDeps } from '../src/camunda-restart.js';
import { connectorSecrets } from '../src/openbao/required-env.js';
import { useSecretStore, type SecretStore } from '../src/openbao/store.js';
import { seededStore } from './bao-fake.js';
import { Runner } from '../src/runner.js';
import type { Probe, RuntimeDeps, RuntimeFamily } from '../src/runtime.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, settle, TEST_HOST, TEST_ORIGIN, writeState, type TestEnv } from './helpers.js';

let env: TestEnv;
let storeBefore: SecretStore | undefined;
afterEach(() => {
  if (storeBefore) useSecretStore(storeBefore);
  storeBefore = undefined;
  env?.cleanup();
});

const C8: CamundaInstall = { version: '8.9.19', minor: '8.9', dir: 'C:/camunda/c8run', runnable: true };
// Values are made up for this test; none of them is a credential.
const TYPED = 'typed-in-the-card-1';
const DOTENV = 'from-the-dotenv-file-2';
const MACHINE = 'from-the-computer-3';
const UNUSED = 'declared-but-not-used-4';
const UNDECLARED = 'used-but-not-declared-5';
const VALUES = [TYPED, DOTENV, MACHINE, UNUSED, UNDECLARED];

const BPMN = `<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0">
  <!-- {{secrets.ONLY_IN_COMMENT}} -->
  <bpmn:process id="p"><bpmn:serviceTask id="t"><bpmn:extensionElements><zeebe:ioMapping>
    <zeebe:input source="{{secrets.CARD_TOKEN}}" target="a" />
    <zeebe:input source="=&quot;Bearer &quot; + &quot;{{ secrets.DOTENV_TOKEN }}&quot;" target="b" />
    <zeebe:input source="{{secrets.MACHINE_TOKEN}}" target="c" />
    <zeebe:input source="{{secrets.NOT_DECLARED}}" target="d" />
    <zeebe:input source="{{secrets.NEVER_SET}}" target="e" />
  </zeebe:ioMapping></bpmn:extensionElements></bpmn:serviceTask></bpmn:process>
</bpmn:definitions>`;

const MACHINE_ENV: NodeJS.ProcessEnv = { MACHINE_TOKEN: MACHINE, NOT_DECLARED: UNDECLARED };
// Only the secret store counts: the same names also sit in the repository .env and in the computer's environment, and are ignored.
const EXPECTED = { SECRET_CARD_TOKEN: TYPED };

/** A project whose process uses secrets, with values in each of the three places Studio reads. */
function project(slug = 'shop', studioDir = path.join(env.root, 'studio')) {
  const dir = path.join(env.cfg.projectsDir, slug);
  fs.mkdirSync(path.join(dir, 'requirements'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'resources', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'resources', 'sub', 'p.bpmn'), BPMN);
  const variables = ['CARD_TOKEN', 'DOTENV_TOKEN', 'MACHINE_TOKEN', 'NEVER_SET', 'UNUSED_TOKEN', 'ONLY_IN_COMMENT'].map((name) => ({ name, purpose: 'test setting' }));
  fs.writeFileSync(path.join(dir, 'requirements', `${slug}-required-env.json`), JSON.stringify({ variables }));
  const was = useSecretStore(seededStore({ [slug]: { CARD_TOKEN: TYPED, UNUSED_TOKEN: UNUSED, ONLY_IN_COMMENT: UNUSED } }));
  storeBefore ??= was;
  fs.writeFileSync(path.join(env.cfg.repoRoot, '.env'), `DOTENV_TOKEN=${DOTENV}\nCARD_TOKEN=older-value\n`);
  return { dir, studioDir };
}

describe('connectorSecrets: what a Camunda 8 start of a project is given', () => {
  it('only names the process uses AND the project declared, each as SECRET_<NAME>, from the secret store only (never .env or the computer environment)', () => {
    env = makeEnv();
    const { studioDir } = project();
    expect(connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', MACHINE_ENV, studioDir)).toEqual(EXPECTED);
    expect(JSON.stringify(connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', MACHINE_ENV, studioDir))).not.toMatch(new RegExp(`${DOTENV}|${MACHINE}`));
  });

  it('gives nothing for a name that is not a project slug, even one that leads to a real folder', () => {
    env = makeEnv();
    const { studioDir } = project();
    for (const slug of ['../projects/shop', 'shop/../shop', 'SHOP', '', 'nope']) expect(connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, slug, MACHINE_ENV, studioDir)).toEqual({});
  });

  it('does not read models through a link that leaves the projects folder', () => {
    env = makeEnv();
    const { dir, studioDir } = project();
    const outside = path.join(env.root, 'outside');
    fs.renameSync(path.join(dir, 'resources'), outside);
    fs.symlinkSync(outside, path.join(dir, 'resources'), 'junction');
    expect(connectorSecrets(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', MACHINE_ENV, studioDir)).toEqual({});
  });
});

describe('the environment variables answer', () => {
  it('names the declared values the process uses as connector secrets, and carries no value', async () => {
    const s = build();
    const res = await s.get('/api/projects/shop/required-env');
    expect(res.body.connectorNames).toEqual(['CARD_TOKEN', 'DOTENV_TOKEN', 'MACHINE_TOKEN', 'NEVER_SET']);
    for (const value of VALUES) expect(res.text).not.toContain(value);
  });
});

function build() {
  env = makeEnv();
  const studioDir = path.join(env.root, 'studio');
  const processEnv: NodeJS.ProcessEnv = { ...MACHINE_ENV, STUDIO_SETTINGS_FILE: path.join(studioDir, 'settings.json') };
  const starts: { env: Record<string, string>; secrets: Record<string, string> | undefined }[] = [];
  let up = false;
  const runtimeDeps: RuntimeDeps = {
    installs: (family) => (family === 'c8' ? [C8] : []), processes: () => [], runStop: () => ((up = false), true), kill: () => {},
    probe: async (family: RuntimeFamily): Promise<Probe> => ({ up: family === 'c8' && up, version: family === 'c8' && up ? '8.9.19' : null }),
    portBusy: async () => up,
    start: (_family, _install, startEnv, secrets) => { starts.push({ env: startEnv, secrets }); up = true; },
    port: () => 8080, sleep: async () => {},
  };
  const restartDeps = (): RestartDeps => ({
    installs: () => [C8], processes: () => [], stopWithLauncher: () => ((up = false), true), kill: () => {}, isUp: async () => up,
    start: (_install, startEnv, secrets) => { starts.push({ env: startEnv, secrets }); up = true; }, sleep: async () => {},
  });
  const settings = claudeSettings();
  const spawned = fakeSpawn(Array.from({ length: 4 }, () => ({ lines: [], hold: true })));
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, env: processEnv, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [C8], runtimeDeps, restartDeps, agentTokens: TEST_AGENT_TOKENS });
  /** Starts an agent run for a project, which stays open until it is finished. */
  const run = (slug: string, name: string) => {
    env.store.create(slug, name, { engine: 'camunda', engineVersion: '8.9' });
    writeState(env, slug, { engine: 'camunda', engineVersion: '8.9', stages: {} });
    runner.send(slug, { text: 'Build it', engine: 'camunda' });
  };
  run('shop', 'Shop');
  project('shop', studioDir);
  const post = (url: string, body: object = {}) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).set(agentHeadersFor(url, typeof (body as { project?: unknown }).project === 'string' ? (body as { project: string }).project : 'shop')).send(body);
  const get = (url: string) => request(app).get(url).set('Host', TEST_HOST).set(agentHeadersFor(url));
  return { post, get, starts, run, runner, spawned };
}

/** Everything under a folder as one text, to show no value was written anywhere. */
function allText(folder: string): string {
  return fs.readdirSync(folder, { withFileTypes: true }).map((e) => (e.isDirectory() ? allText(path.join(folder, e.name)) : fs.readFileSync(path.join(folder, e.name), 'utf-8'))).join('\n');
}

const START_ROUTES: [string, object][] = [
  ['/api/projects/shop/runtime/start', {}],
  ['/api/projects/shop/runtime/restart', {}],
  ['/api/agent/runtime/c8/start', { project: 'shop' }],
  ['/api/agent/runtime/c8/restart', { project: 'shop' }],
  ['/api/agent/camunda/start', { project: 'shop' }],
  ['/api/agent/camunda/restart', { project: 'shop' }],
];

describe('starting or restarting Camunda 8 for a project gives it the connector secrets', () => {
  it.each(START_ROUTES)('%s: as a separate argument, never in the answer, a log, an event or a file', async (url, body) => {
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.join(' '))));
    const s = build();
    const res = await s.post(url, { ...body, env: { ZEEBE_CLOCK_CONTROLLED: 'true' } });
    spies.forEach((spy) => spy.mockRestore());
    expect(res.status).toBe(200);
    expect(s.starts).toHaveLength(1);
    expect(s.starts[0].secrets).toEqual(EXPECTED);
    expect(Object.keys(s.starts[0].env).filter((k) => k.startsWith('SECRET_'))).toEqual([]);
    const seen = [res.text, JSON.stringify(res.headers), logged.join('\n'), JSON.stringify(env.hub.read('shop'))].join('\n');
    for (const value of VALUES) expect(seen).not.toContain(value);
    expect(seen).not.toContain('SECRET_CARD_TOKEN');
    // The only files that hold a value are the ones the person wrote.
    expect(allText(env.cfg.projectsDir) + allText(env.cfg.brdDir)).not.toContain(TYPED);
  });

  it('an error answer carries no value either', async () => {
    const s = build();
    await s.post('/api/agent/camunda/start', { project: 'shop' });
    const again = await s.post('/api/agent/camunda/start', { project: 'shop' });
    expect(again.status).toBe(409);
    for (const value of VALUES) expect(again.text).not.toContain(value);
  });

  it('the agent cannot pass a secret or any other setting', async () => {
    const s = build();
    expect((await s.post('/api/agent/camunda/start', { project: 'shop', env: { SECRET_CARD_TOKEN: 'x' } })).status).toBe(400);
    expect((await s.post('/api/agent/runtime/c8/start', { project: 'shop', env: { SECRET_CARD_TOKEN: 'x' } })).status).toBe(400);
    await s.post('/api/agent/camunda/start', { project: 'shop', secrets: { SECRET_INJECTED: 'x' } });
    expect(s.starts.at(-1)?.secrets).toEqual(EXPECTED);
  });

  it('refuses a project name that is not one, and starts nothing', async () => {
    const s = build();
    for (const url of ['/api/agent/camunda/start', '/api/agent/runtime/c8/start']) {
      for (const bad of ['../shop', 'nope']) expect((await s.post(url, { project: bad })).status).toBe(404);
      // A name that is not text cannot be the run's project at all: refused before the route looks at it.
      expect((await s.post(url, { project: 7 })).status).toBe(403);
    }
    expect(s.starts).toEqual([]);
  });

  it('gives an agent request none when it names no project, or one Studio is not running', async () => {
    const s = build();
    await s.post('/api/agent/camunda/start');
    await s.post('/api/agent/runtime/c8/restart');
    s.spawned.children[0].finish();
    await settle();
    await s.post('/api/agent/camunda/restart', { project: 'shop' });
    expect(s.starts.map((c) => c.secrets)).toEqual([{}, {}, {}]);
  });

  // Any running agent can name any project, so a request is only known to be the named project's when no other agent is running.
  it.each(['/api/agent/camunda/restart', '/api/agent/runtime/c8/restart'])('%s: gives none while another project also has an agent running', async (url) => {
    const s = build();
    s.run('other', 'Other');
    expect(s.spawned.children).toHaveLength(2);
    await s.post(url, { project: 'shop' });
    await s.post(url, { project: 'other' });
    expect(s.starts.map((c) => c.secrets)).toEqual([{}, {}]);
  });

  it('gives none to a request that names a project which is not the one running', async () => {
    const s = build();
    s.spawned.children[0].finish();
    await settle();
    s.run('other', 'Other');
    await s.post('/api/agent/camunda/restart', { project: 'shop' });
    expect(s.starts.map((c) => c.secrets)).toEqual([{}]);
  });

  it('does not count a project that is only waiting to start as running', async () => {
    const s = build();
    s.spawned.children[0].finish();
    await settle();
    vi.spyOn(s.runner, 'busy').mockReturnValue(true);
    await s.post('/api/agent/camunda/restart', { project: 'shop' });
    expect(s.starts.map((c) => c.secrets)).toEqual([{}]);
  });

  it('the person still restarts any project with its secrets, whatever the agents are doing', async () => {
    const s = build();
    s.run('other', 'Other');
    await s.post('/api/projects/shop/runtime/restart');
    expect(s.starts.map((c) => c.secrets)).toEqual([EXPECTED]);
  });
});
