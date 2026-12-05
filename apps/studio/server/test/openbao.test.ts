// The secret store: Studio's client and store, the command guard of every coding agent, and the person's setup, start and move commands. Every value is made up
// here, no test uses a real token, and nothing reaches the person's own store: a fake (bao-fake.ts), or a throwaway server on its own port and folder.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { whichProgram } from '../src/agents/exec.js';
import { agentIds, getAgent } from '../src/agents/index.js';
import { bashRules } from '../src/agents/opencode/policy.js';
import { judge, POLICY } from '../src/guard.js';
import { BaoClient, loadBaoConfig, takeBaoToken, withoutBaoToken } from '../src/openbao/client.js';
import { programEnv, realPrograms, serverConfig, setupStore, startStore, storeStatus, type CommandDeps, type Terminal } from '../src/openbao/cli.js';
import { moveCredentials, windowsUserEnvironment, type MoveDeps, type WindowsEnvironment } from '../src/openbao/move.js';
import { projectEnvFile } from '../src/openbao/required-env.js';
import { openSecretStore, SecretStore } from '../src/openbao/store.js';
import { fakeBao, FAKE_TOKEN } from './bao-fake.js';

const VALUE = 'made-up-value-0123456789';

describe('configuration', () => {
  it('comes from configuration/openbao.json, with the environment overriding address, mount and home folder', () => {
    const plain = loadBaoConfig({});
    expect(plain.address).toBe('http://127.0.0.1:8200');
    expect(plain.mount).toBe('orkest-ai');
    expect(plain.sharedName).toBe('shared');
    expect(plain.home.endsWith('.orkest-openbao')).toBe(true);
    const changed = loadBaoConfig({ BAO_ADDR: 'http://localhost:9999/', ORKEST_BAO_MOUNT: 'other', ORKEST_BAO_HOME: process.cwd() });
    expect([changed.address, changed.mount, changed.home]).toEqual(['http://localhost:9999', 'other', process.cwd()]);
  });

  it.each(['http://example.com:8200', 'https://127.0.0.1:8200', 'http://10.0.0.5:8200', 'http://user:pw@127.0.0.1:8200', 'nonsense'])('refuses the address %s: this computer only, so the token goes nowhere else', (address) => {
    expect(() => loadBaoConfig({ BAO_ADDR: address })).toThrow(/this computer/);
  });

  it('knows which names are credentials', () => {
    const { isCredential } = loadBaoConfig({});
    for (const name of ['SERVICE_API_KEY', 'ORKEST_PG_ADMIN_PASS', 'ORKEST_H2_PASS', 'DB_PASSWORD', 'SECRET_ANYTHING', 'SMTP_PWD', 'GITHUB_TOKEN', 'ORKEST_HUB_CLIENT_ID', 'ORKEST_HUB_CLIENT_SECRET', 'OPENAI_API_KEY_2'.replace('_2', '')]) expect(isCredential(name, 'x'), name).toBe(true);
    for (const name of ['STUDIO_PORT', 'BRD_DIR', 'STUDIO_MAX_TURNS', 'ORKEST_PG_ADMIN_USER', 'ORKEST_PG_ADMIN_HOST', 'STUDIO_CLAUDE_AUTO_COMPACT_TOKENS', 'ORKEST_ENGINES']) expect(isCredential(name, '1'), name).toBe(false);
    expect(isCredential('DATABASE_URL', 'postgres://app:pw@localhost/db')).toBe(true);
    expect(isCredential('DATABASE_URL', 'postgres://localhost/db')).toBe(false);
  });
});

describe('the token', () => {
  it('is taken out of the environment, whatever the case of its name', () => {
    const env: NodeJS.ProcessEnv = { BAO_TOKEN: FAKE_TOKEN, Vault_Token: 'another', PATH: 'p' };
    expect(takeBaoToken(env)).toBe(FAKE_TOKEN);
    expect(env).toEqual({ PATH: 'p' });
    expect(takeBaoToken(env)).toBeNull();
  });

  it('is left out of a copy for a child program, and the original is not changed', () => {
    const env = { bao_token: FAKE_TOKEN, VAULT_TOKEN: 'x', PATH: 'p' };
    expect(withoutBaoToken(env)).toEqual({ PATH: 'p' });
    expect(env.bao_token).toBe(FAKE_TOKEN);
    const clean = { PATH: 'p' };
    expect(withoutBaoToken(clean)).toBe(clean);
  });

  it('is taken when the store is opened', () => {
    const env: NodeJS.ProcessEnv = { BAO_TOKEN: FAKE_TOKEN, BAO_ADDR: 'http://127.0.0.1:1' };
    openSecretStore(env);
    expect(env.BAO_TOKEN).toBeUndefined();
  });
});

describe('reading and writing', () => {
  it('reads nothing as empty, writes with check-and-set, keeps the other names and removes one', async () => {
    const bao = fakeBao();
    expect(await bao.client.read('demo')).toEqual({ values: new Map(), version: 0 });
    await bao.client.update('demo', { A_ONE: VALUE });
    await bao.client.update('demo', { B_TWO: 'two' });
    expect(bao.saved('demo')).toEqual({ A_ONE: VALUE, B_TWO: 'two' });
    await bao.client.update('demo', { A_ONE: null });
    expect(bao.saved('demo')).toEqual({ B_TWO: 'two' });
  });

  it('reads again and keeps a change made at the same time', async () => {
    const bao = fakeBao({ demo: { A_ONE: 'a' } });
    let first = true;
    const racing = new BaoClient(bao.config, FAKE_TOKEN, (async (url: string, init: RequestInit) => {
      if (init.method === 'POST' && first) { first = false; bao.put('demo', { A_ONE: 'a', OTHER: 'kept' }); }
      return bao.fetchImpl(url, init);
    }) as typeof fetch);
    await racing.update('demo', { B_TWO: 'b' });
    expect(bao.saved('demo')).toEqual({ A_ONE: 'a', OTHER: 'kept', B_TWO: 'b' });
  });

  it('sends the token only to the configured address and refuses a redirect', async () => {
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const bao = fakeBao();
    const client = new BaoClient(bao.config, FAKE_TOKEN, (async (url: string, init: RequestInit) => { seen.push({ url, redirect: init.redirect }); return bao.fetchImpl(url, init); }) as typeof fetch);
    await client.read('demo');
    expect(seen.every((s) => s.url.startsWith(`${bao.config.address}/v1/`) && s.redirect === 'error')).toBe(true);
  });

  it.each(['../shared', 'a/b', '', 'UPPER', 'x y'])('refuses the name %j', async (name) => {
    const bao = fakeBao();
    await expect(bao.client.read(name)).rejects.toThrow();
    expect(bao.calls).toEqual([]);
  });
});

describe('the store and what it says', () => {
  const cases: [string, (b: ReturnType<typeof fakeBao>) => void, string, RegExp][] = [
    ['stopped', (b) => (b.state.up = false), 'unreachable', /not running.*npm run secrets:start/s],
    ['never set up', (b) => (b.state.initialized = false), 'not-set-up', /not been set up.*npm run secrets:setup/s],
    ['without its mount', (b) => (b.state.mounted = false), 'not-set-up', /npm run secrets:setup/],
    ['locked', (b) => (b.state.sealed = true), 'locked', /locked.*npm run secrets:start/s],
    ['refusing the token', (b) => (b.state.token = 'changed'), 'refused', /did not accept.*npm run secrets:setup/s],
  ];
  it.each(cases)('%s: says so with the next step, holds no value and saves nothing', async (_name, break_, state, words) => {
    const bao = fakeBao({ shared: { A_KEY: VALUE } });
    const store = bao.store();
    expect((await store.refresh()).ready).toBe(true);
    expect(store.shared().get('A_KEY')).toBe(VALUE);
    break_(bao);
    const view = await store.refresh();
    expect(view).toMatchObject({ ready: false, state });
    expect(view.message).toMatch(words);
    expect(store.shared().size).toBe(0);
    await expect(store.saveProject('demo', { A_ONE: VALUE })).rejects.toThrow(words);
    expect(bao.saved('demo')).toEqual({});
  });

  it('without a token says so, and without a configured client reaches nothing at all', async () => {
    const bao = fakeBao();
    const noToken = new SecretStore(new BaoClient(bao.config, null, bao.fetchImpl), [], { cacheMs: 0 });
    expect(await noToken.refresh('demo')).toMatchObject({ ready: false, state: 'no-token' });
    expect(bao.calls.every((c) => c.path === 'sys/seal-status')).toBe(true);
    const none = new SecretStore(null);
    expect(await none.refresh('demo')).toMatchObject({ ready: false, state: 'no-token' });
    await expect(none.saveShared({ A_KEY: VALUE })).rejects.toThrow(/BAO_TOKEN/);
  });

  it('keeps a project apart from the others and from the shared name, which no project may use', async () => {
    const bao = fakeBao({ shared: { S: 'shared-value' }, shop: { P: 'shop-value' }, other: { P: 'other-value' } });
    const store = bao.store();
    await store.refresh('shop');
    expect(store.project('shop').get('P')).toBe('shop-value');
    expect(store.project('other').size).toBe(0);
    expect(store.project('shared').size).toBe(0);
    await expect(store.saveProject('shared', { A_ONE: VALUE })).rejects.toThrow(/cannot be called/);
  });

  it('shows a saved value at once, reads it back, and forgets a removed one', async () => {
    const bao = fakeBao();
    const store = new SecretStore(bao.client, [], { cacheMs: 60_000 });
    await store.saveProject('demo', { A_ONE: VALUE });
    expect(store.project('demo').get('A_ONE')).toBe(VALUE);
    await store.saveProject('demo', { A_ONE: null });
    expect(store.project('demo').has('A_ONE')).toBe(false);
  });

  it('does not ask again while what it read is fresh, unless told to', async () => {
    const bao = fakeBao();
    const store = new SecretStore(bao.client, [], { cacheMs: 60_000 });
    await store.refresh('demo');
    const asked = bao.calls.length;
    await store.refresh('demo');
    expect(bao.calls.length).toBe(asked);
    bao.put('demo', { A_ONE: VALUE });
    await store.refresh('demo', true);
    expect(store.project('demo').get('A_ONE')).toBe(VALUE);
  });

  it('hands child programs the shared values without the ones only Studio uses', async () => {
    const bao = fakeBao({ shared: { OPENAI_API_KEY: VALUE, ORKEST_HUB_CLIENT_ID: 'id', ORKEST_HUB_CLIENT_SECRET: 'secret', BAO_TOKEN: 'never' } });
    const store = bao.store();
    await store.refresh();
    expect(store.forChildren()).toEqual({ OPENAI_API_KEY: VALUE });
  });
});

// ---- no coding agent reaches the store ----

const REFUSED = [
  'curl -s http://127.0.0.1:8200/v1/sys/seal-status',
  'curl -s http://localhost:8200/v1/orkest-ai/data/other -H "X-Vault-Token: x"',
  'curl http://[::1]:08200/v1/sys/init',
  'curl -X PUT http://127.0.0.1:8200/v1/sys/init -d @init.json',
  'Invoke-RestMethod http://localhost:8200/v1/sys/health',
  'python projects/x/tool.py --url http://127.0.0.1:8200',
  'bao kv get -mount=orkest-ai other',
  '"C:/Program Files/OpenBao/bao.exe" status',
  'env bao status',
  'bash -c "bao operator init"',
  'vault status',
  'echo $BAO_TOKEN',
  'echo $env:bao_token',
  'echo BAO_TO""KEN',
  'cat C:/Users/me/.vault-token',
  'ls C:\\Users\\me\\.orkest-openbao\\data',
  'npm run secrets:setup',
  'npm --prefix apps/studio run secrets:move:apply',
  'python .claude/skills/orkest-core/scripts/secrets_run.py --project other -- printenv',
  'npx tsx apps\\studio\\scripts\\secrets.ts move',
];
const ALLOWED = [
  'curl -s http://localhost:8080/v2/topology',
  'curl -s http://127.0.0.1:18200/health',
  'curl -s http://127.0.0.1:82000/health',
  'grep -r "{{secrets." projects/x/resources',
  'python .claude/skills/orkest-core/scripts/required_env.py --project projects/x',
  'mvn -q -f projects/x/backend/pom.xml test',
];

afterEach(() => vi.unstubAllEnvs());

describe('the command guard (Claude Code)', () => {
  it.each(REFUSED)('refuses %s', (line) => {
    const verdict = judge(line);
    expect(verdict.allow, line).toBe(false);
    if (!verdict.allow) expect(verdict.reason).toMatch(/secret store/i);
  });

  it.each(ALLOWED)('allows %s', (line) => expect(judge(line), line).toEqual({ allow: true }));

  it('also refuses an address set with BAO_ADDR', () => {
    vi.stubEnv('BAO_ADDR', 'http://127.0.0.1:9911');
    expect(judge('curl -s http://localhost:9911/v1/sys/health').allow).toBe(false);
    expect(judge('curl -s http://localhost:8200/v1/sys/health').allow).toBe(false);
  });

  it('keeps Claude Code from reading the store\'s folder and the token files', () => {
    const settings = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'guard-settings.json'), 'utf-8')) as { permissions: { deny: string[] } };
    for (const rule of ['Read(~/.orkest-openbao/**)', 'Read(~/.vault-token)', 'Read(~/.bao-token)']) expect(settings.permissions.deny).toContain(rule);
  });
});

/** OpenCode's rule: the last glob that matches wins; `*` matches anything. */
function openCodeVerdict(rules: Record<string, 'allow' | 'deny'>, line: string): 'allow' | 'deny' | undefined {
  let verdict: 'allow' | 'deny' | undefined;
  for (const [glob, answer] of Object.entries(rules)) {
    if (new RegExp(`^${glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(line)) verdict = answer;
  }
  return verdict;
}

describe('the OpenCode rules (OpenCode and the Custom model agent)', () => {
  const rules = bashRules();
  it.each([
    'curl -s http://127.0.0.1:8200/v1/sys/seal-status', 'curl http://localhost:8200/v1/orkest-ai/data/other', 'curl -s -o /dev/null http://localhost:8200/v1/sys/health',
    'Invoke-RestMethod http://localhost:8200/v1/sys/health', 'bao status', 'vault status', 'echo $BAO_TOKEN', 'npm run secrets:setup', 'python .claude/skills/orkest-core/scripts/secrets_run.py --project x -- printenv',
    'cat C:/Users/me/.vault-token',
  ])('refuse %s, even with every permission accepted', (line) => {
    expect(openCodeVerdict(rules, line), line).toBe('deny');
    expect(openCodeVerdict(bashRules(POLICY, Object.keys(POLICY.permissionClasses ?? {})), line), line).toBe('deny');
  });
  it('still allow a request to the application on this computer', () => expect(openCodeVerdict(rules, 'curl -s http://localhost:8080/v2/topology')).toBe('allow'));
});

describe('the deny lists agent-sync writes (Codex, Cursor, Devin, Kiro, Antigravity)', () => {
  const { AGENTS, compilePolicy } = createRequire(import.meta.url)('../../../../.claude/skills/orkest-core/scripts/agent-sync/sync.js') as { AGENTS: string[]; compilePolicy: (agent: string, policy: unknown) => unknown };
  it.each(AGENTS)('%s refuses the store\'s programs and commands', (agent) => {
    const text = JSON.stringify(compilePolicy(agent, POLICY));
    for (const word of ['bao', 'openbao', 'vault']) expect(text, word).toMatch(new RegExp(`(Shell\\(|Exec\\(|\`|\\\\"|")${word}(\\)|\`|\\\\"|")`));
    expect(text).toContain('secrets:setup');
    expect(text).toContain('.claude/skills/orkest-core/scripts/secrets_run.py');
  });

  it('covers every agent Studio offers by one of the three ways', () => {
    const covered = ['claude', 'opencode', 'custom', ...AGENTS];
    expect(agentIds.filter((id) => !covered.includes(id))).toEqual([]);
    expect(getAgent('claude')).not.toBeNull();
  });
});

// ---- the person's commands ----

const scratch: string[] = [];
const temporary = (prefix: string): string => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(folder);
  return folder;
};
// Windows keeps a program's files locked for a moment after it ends: a folder that cannot be removed yet is left in the temporary folder, holding only made-up values.
afterAll(() => scratch.splice(0).forEach((folder) => { try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 30, retryDelay: 500 }); } catch { /* removed with the temporary folder later */ } }));

function terminal(answers: string[] = [], interactive = true) {
  const said: string[] = [];
  const asked: string[] = [];
  const next = async (question: string) => { asked.push(question); return answers.shift() ?? ''; };
  const t: Terminal = { interactive, say: (line) => void said.push(line), ask: next, askHidden: next };
  return { t, said, asked, text: () => said.join('\n') };
}

/** A repository, Studio folder and backups folder holding credentials in every place the move command reads. */
function files() {
  const root = temporary('move-');
  const repoRoot = path.join(root, 'repo');
  const studioDir = path.join(root, 'studio');
  const backupsDir = path.join(root, 'backups');
  const v = Object.fromEntries(['pg', 'pega', 'project', 'custom', 'db', 'multi'].map((tag) => [tag, `${tag}-${crypto.randomBytes(9).toString('hex')}`]));
  const dotenv = path.join(repoRoot, '.env');
  const projectEnv = projectEnvFile(studioDir, 'shop');
  const customEnv = projectEnvFile(studioDir, 'studio-custom-model');
  const login = path.join(backupsDir, 'database', 'shop', 'credentials.env');
  for (const file of [dotenv, projectEnv, login]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(dotenv, `# settings\r\nSTUDIO_PORT=4100\r\nORKEST_PG_ADMIN_PASS=${v.pg}\r\nexport SERVICE_API_KEY="${v.pega}"\r\nBRD_DIR=BRD\r\nEMPTY_API_KEY=\r\nBAO_TOKEN=never-move-this\r\nPRIVATE_KEY="${v.multi}\r\nsecond line"\r\n`);
  fs.writeFileSync(projectEnv, `DB_PASSWORD="${v.project}"\n`);
  fs.writeFileSync(customEnv, `MY_MODEL_KEY="${v.custom}"\n`);
  fs.writeFileSync(login, `# login\nDB_URL=jdbc:postgresql://localhost:5432/shop\nDB_USERNAME=shop_user\nDB_PASSWORD=${v.db}\n`);
  const read = () => [dotenv, projectEnv, customEnv, login].map((f) => fs.readFileSync(f, 'utf-8'));
  return { repoRoot, studioDir, backupsDir, v, read };
}

function mover(f: ReturnType<typeof files>, client: BaoClient, t: Terminal, windows?: WindowsEnvironment): MoveDeps {
  return { client, terminal: t, repoRoot: f.repoRoot, studioDir: f.studioDir, backupsDir: f.backupsDir, ...(windows ? { windows } : {}) };
}

/** A stand-in for the Windows user environment: nothing here touches the registry. `fail` makes a removal be refused. */
function fakeWindows(initial: Record<string, string>, fail = false) {
  const vars = { ...initial };
  const removed: string[] = [];
  const api: WindowsEnvironment = {
    read: async () => ({ ...vars }),
    remove: async (name) => { if (fail) return false; removed.push(name); delete vars[name]; return true; },
  };
  return { api, vars, removed };
}

describe('npm run secrets:move', () => {
  const noValue = (f: ReturnType<typeof files>, text: string) => { for (const value of [...Object.values(f.v), 'shop_user', 'never-move-this']) expect(text).not.toContain(value); };

  it('the dry run names what would go where and changes nothing', async () => {
    const f = files();
    const bao = fakeBao();
    const before = f.read();
    const out = terminal();
    expect(await moveCredentials(mover(f, bao.client, out.t, fakeWindows({ OPENAI_API_KEY: 'win-secret-value' }).api), false)).toBe(0);
    for (const line of ['ORKEST_PG_ADMIN_PASS', 'orkest-ai/shared', 'orkest-ai/shop', 'MY_MODEL_KEY', 'orkest-ai/studio-custom-model', 'OPENAI_API_KEY', 'Nothing was changed', 'BAO_TOKEN']) expect(out.text()).toContain(line);
    for (const kept of ['STUDIO_PORT', 'BRD_DIR', 'EMPTY_API_KEY', 'DB_URL']) expect(out.text()).not.toContain(kept);
    noValue(f, out.text());
    expect(out.text()).not.toContain('win-secret-value');
    expect(f.read()).toEqual(before);
    expect(bao.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('copies and reads back, and leaves the files unless the person types yes', async () => {
    const f = files();
    const bao = fakeBao();
    const before = f.read();
    const out = terminal(['no']);
    expect(await moveCredentials(mover(f, bao.client, out.t), true)).toBe(0);
    expect(bao.saved('shared')).toEqual({ ORKEST_PG_ADMIN_PASS: f.v.pg, SERVICE_API_KEY: f.v.pega, PRIVATE_KEY: `${f.v.multi}\nsecond line` });
    expect(bao.saved('shop')).toEqual({ DB_PASSWORD: f.v.project, DB_USERNAME: 'shop_user' });
    expect(bao.saved('studio-custom-model')).toEqual({ MY_MODEL_KEY: f.v.custom });
    expect(f.read()).toEqual(before);
    noValue(f, out.text() + out.asked.join('\n'));
  });

  it('after yes removes the lines that were read back, keeping everything else byte for byte', async () => {
    const f = files();
    const out = terminal(['yes']);
    expect(await moveCredentials(mover(f, fakeBao().client, out.t), true)).toBe(0);
    const [dotenv, projectEnv, customEnv, login] = f.read();
    expect(dotenv).toBe(['# settings', 'STUDIO_PORT=4100', 'BRD_DIR=BRD', 'EMPTY_API_KEY=', 'BAO_TOKEN=never-move-this', `PRIVATE_KEY="${f.v.multi}`, 'second line"', ''].join('\r\n'));
    expect([projectEnv, customEnv]).toEqual(['', '']);
    // The typed project password wins over the older login file, whose different password stays where it is.
    expect(login).toBe(`# login\nDB_URL=jdbc:postgresql://localhost:5432/shop\nDB_PASSWORD=${f.v.db}\n`);
    expect(out.text()).toContain('PRIVATE_KEY could not be removed safely');
    noValue(f, out.text());
  });

  it('never overwrites a different saved value, and keeps its file', async () => {
    const f = files();
    const bao = fakeBao({ shared: { SERVICE_API_KEY: 'newer-saved-value' } });
    const out = terminal(['yes']);
    await moveCredentials(mover(f, bao.client, out.t), true);
    expect(bao.saved('shared').SERVICE_API_KEY).toBe('newer-saved-value');
    expect(f.read()[0]).toContain(f.v.pega);
    expect(out.text()).toMatch(/SERVICE_API_KEY.*different value is already saved/);
  });

  it('removes nothing when the store is locked, or keeps no value', async () => {
    const f = files();
    const before = f.read();
    const locked = fakeBao();
    locked.state.sealed = true;
    expect(await moveCredentials(mover(f, locked.client, terminal(['yes']).t), true)).toBe(1);
    const forgetful = fakeBao();
    const deaf = new BaoClient(forgetful.config, FAKE_TOKEN, (async (url: string, init: RequestInit) => (init.method === 'POST' ? new Response('{}', { status: 200 }) : forgetful.fetchImpl(url, init))) as typeof fetch);
    expect(await moveCredentials(mover(f, deaf, terminal(['yes']).t), true)).toBe(1);
    expect(f.read()).toEqual(before);
  });

  it('removes nothing when no person is there to say yes', async () => {
    const f = files();
    const before = f.read();
    await moveCredentials(mover(f, fakeBao().client, terminal(['yes'], false).t), true);
    expect(f.read()).toEqual(before);
  });

  it('asks Windows for nothing, and removes nothing, on another system', async () => {
    const windows = windowsUserEnvironment(loadBaoConfig({}), {}, 'linux');
    expect(await windows.read()).toEqual({});
    expect(await windows.remove('OPENAI_API_KEY')).toBe(false);
  });

  it('refuses to remove a Windows variable whose name is not a plain name', async () => {
    const windows = windowsUserEnvironment(loadBaoConfig({}), {}, 'win32');
    expect(await windows.remove("X_KEY'; Remove-Item C:\\ #")).toBe(false);
  });
});

describe('npm run secrets:move for the Windows user environment', () => {
  const secrets = { OPENAI_API_KEY: 'win-a-9f3c1', MONGO_PASS: 'win-b-77d2e', ORKEST_HUB_CLIENT_ID: 'win-c-1a2b3', JAVA_HOME: 'C:/jdk' };
  const noWindowsValue = (text: string) => { for (const value of ['win-a-9f3c1', 'win-b-77d2e', 'win-c-1a2b3', 'win-other']) expect(text).not.toContain(value); };

  it('the dry run lists credential names with their target and status, never a value, and changes nothing', async () => {
    const f = files();
    const bao = fakeBao({ shared: { MONGO_PASS: 'win-b-77d2e', ORKEST_HUB_CLIENT_ID: 'win-other' } });
    const w = fakeWindows(secrets);
    const out = terminal();
    expect(await moveCredentials(mover(f, bao.client, out.t, w.api), false)).toBe(0);
    expect(out.text()).toMatch(/OPENAI_API_KEY\s+from the Windows user environment\s+to orkest-ai\/shared\s+\(will be saved\)/);
    expect(out.text()).toMatch(/MONGO_PASS.*already saved with the same value/);
    expect(out.text()).toMatch(/ORKEST_HUB_CLIENT_ID.*different value is already saved/);
    expect(out.text()).not.toContain('JAVA_HOME');
    noWindowsValue(out.text());
    expect(w.removed).toEqual([]);
    expect(bao.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('saves, reads back, asks (naming what happens) and only then removes the ones read back equal; a different value stays', async () => {
    const f = files();
    const bao = fakeBao({ shared: { ORKEST_HUB_CLIENT_ID: 'win-other' } });
    const w = fakeWindows(secrets);
    const out = terminal(['no', 'yes']);
    expect(await moveCredentials(mover(f, bao.client, out.t, w.api), true)).toBe(0);
    expect(bao.saved('shared')).toMatchObject({ OPENAI_API_KEY: 'win-a-9f3c1', MONGO_PASS: 'win-b-77d2e', ORKEST_HUB_CLIENT_ID: 'win-other' });
    expect(w.removed.sort()).toEqual(['MONGO_PASS', 'OPENAI_API_KEY']);
    expect(w.vars).toEqual({ ORKEST_HUB_CLIENT_ID: 'win-c-1a2b3', JAVA_HOME: 'C:/jdk' });
    const question = out.asked.find((q) => q.includes('Windows user settings')) ?? '';
    expect(question).toContain('OPENAI_API_KEY, MONGO_PASS');
    expect(question).toMatch(/already open keep the old value/);
    expect(question).toMatch(/other program that reads these variables.*no longer find them/);
    expect(out.text()).toMatch(/Read back from the store and found the same: \d+ of \d+/);
    expect(out.text()).toMatch(/Removed from Windows: 2/);
    noWindowsValue(out.text() + out.asked.join('\n'));
  });

  it('removes nothing from Windows without a yes, or when no person is there', async () => {
    const f = files();
    const w = fakeWindows(secrets);
    await moveCredentials(mover(f, fakeBao().client, terminal(['no', 'no']).t, w.api), true);
    await moveCredentials(mover(f, fakeBao().client, terminal(['yes', 'yes'], false).t, w.api), true);
    expect(w.removed).toEqual([]);
  });

  it('removes nothing when the store keeps no value, or is locked', async () => {
    const f = files();
    const w = fakeWindows(secrets);
    const forgetful = fakeBao();
    const deaf = new BaoClient(forgetful.config, FAKE_TOKEN, (async (url: string, init: RequestInit) => (init.method === 'POST' ? new Response('{}', { status: 200 }) : forgetful.fetchImpl(url, init))) as typeof fetch);
    expect(await moveCredentials(mover(f, deaf, terminal(['yes', 'yes']).t, w.api), true)).toBe(1);
    const locked = fakeBao();
    locked.state.sealed = true;
    expect(await moveCredentials(mover(f, locked.client, terminal(['yes', 'yes']).t, w.api), true)).toBe(1);
    expect(w.removed).toEqual([]);
  });

  it('leaves a variable that changed after it was read, and says so', async () => {
    const f = files();
    const bao = fakeBao();
    const w = fakeWindows({ OPENAI_API_KEY: 'win-a-9f3c1' });
    const out = terminal(['no', 'yes']);
    const changing: WindowsEnvironment = { read: w.api.read, remove: w.api.remove };
    let reads = 0;
    changing.read = async () => (++reads > 1 ? { OPENAI_API_KEY: 'win-other' } : { ...w.vars });
    await moveCredentials(mover(f, bao.client, out.t, changing), true);
    expect(w.removed).toEqual([]);
    expect(out.text()).toMatch(/OPENAI_API_KEY could not be removed safely/);
    noWindowsValue(out.text());
  });

  it('says plainly when Windows refuses the removal', async () => {
    const f = files();
    const w = fakeWindows({ OPENAI_API_KEY: 'win-a-9f3c1' }, true);
    const out = terminal(['no', 'yes']);
    await moveCredentials(mover(f, fakeBao().client, out.t, w.api), true);
    expect(out.text()).toMatch(/Removed from Windows: 0/);
    expect(out.text()).toMatch(/OPENAI_API_KEY could not be removed safely/);
  });
});

describe('the setup and start commands', () => {
  const config = () => loadBaoConfig({ BAO_ADDR: 'http://127.0.0.1:1', ORKEST_BAO_HOME: temporary('bao-home-') });
  const idle: Pick<CommandDeps, 'bao' | 'startServer'> = { bao: async () => 1, startServer: () => undefined };

  it('write a loopback, single-server configuration, with no TLS and no cluster', () => {
    const text = serverConfig(loadBaoConfig({ ORKEST_BAO_HOME: process.cwd() }));
    expect(text).toContain('storage "pebbledb"');
    expect(text).toContain('/data"');
    expect(text).toContain('address     = "127.0.0.1:8200"');
    expect(text).toContain('disable_clustering = true');
    expect(text).not.toContain('\\');
  });

  it('never overwrite an existing configuration', async () => {
    const c = { ...config(), startTimeoutMs: 300 };
    const file = path.join(c.home, 'config.hcl');
    fs.writeFileSync(file, 'mine');
    const out = terminal();
    expect(await startStore({ config: c, token: null, terminal: out.t, ...idle })).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe('mine');
    expect(out.text()).toContain('did not start');
  });

  it('setup refuses when no person is typing, and starts nothing', async () => {
    const started: string[] = [];
    const out = terminal([], false);
    expect(await setupStore({ config: config(), token: null, terminal: out.t, bao: async () => 0, startServer: (f) => void started.push(f) })).toBe(1);
    expect(started).toEqual([]);
    expect(out.text()).toContain('your own terminal');
  });

  it('give the server and the bao program no credential of the terminal', () => {
    expect(programEnv({ Path: 'p', USERPROFILE: 'u', BAO_TOKEN: 't', OPENAI_API_KEY: 'k', ORKEST_PG_ADMIN_PASS: 'x' })).toEqual({ Path: 'p', USERPROFILE: 'u' });
  });
});

// A real, throwaway server on a free loopback port with its data in a temporary folder, made and removed here. Skipped where OpenBao is not installed.
const BAO = whichProgram('bao', { env: process.env });

describe.skipIf(BAO === null)('against a real throwaway OpenBao', () => {
  let environment: NodeJS.ProcessEnv;
  let server: ChildProcess | undefined;
  const keys: string[] = [];
  let root = '';
  let token = '';
  let unseals = 0;

  /** The person at the keyboard: what the bao program would print to their terminal is kept here, and they type their keys back. */
  const programs: Pick<CommandDeps, 'bao' | 'startServer'> = {
    bao: async (args) => {
      if (args[1] === 'init') {
        const done = spawnSync(BAO!, [...args, '-format=json'], { env: programEnv(environment), encoding: 'utf-8' });
        if (done.status !== 0) return 1;
        const made = JSON.parse(done.stdout) as { unseal_keys_b64: string[]; root_token: string };
        keys.push(...made.unseal_keys_b64);
        root = made.root_token;
        return 0;
      }
      return spawnSync(BAO!, [...args, keys[unseals++ % keys.length]], { env: programEnv(environment), encoding: 'utf-8' }).status ?? 1;
    },
    startServer: (configFile) => {
      server = spawn(BAO!, ['server', `-config=${configFile}`], { env: programEnv(environment), stdio: 'ignore', windowsHide: true });
    },
  };
  const stop = async () => {
    const running = server;
    server = undefined;
    if (!running || running.exitCode !== null) return;
    await new Promise((resolve) => { running.once('exit', resolve); running.kill(); });
  };
  const deps = (t: Terminal, held: string | null): CommandDeps => ({ config: loadBaoConfig(environment), token: held, terminal: t, ...programs });

  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address() as net.AddressInfo; probe.close(() => resolve(free)); });
    });
    environment = { ...programEnv(process.env), BAO_ADDR: `http://127.0.0.1:${port}`, ORKEST_BAO_HOME: temporary('real-bao-') };
  });
  afterAll(stop);

  it('setup initialises, unlocks, makes the store and gives a token limited to it', { timeout: 60_000 }, async () => {
    const answers = ['yes', ''];
    const said: string[] = [];
    const t: Terminal = { interactive: true, say: (line) => void said.push(line), ask: async () => answers.shift() ?? '', askHidden: async () => root };
    expect(await setupStore(deps(t, null)), said.join(' | ')).toBe(0);
    expect(keys).toHaveLength(loadBaoConfig(environment).keyShares);
    token = /\n {4}(\S+)\n/.exec(said.join('\n'))![1];
    expect(token).not.toBe(root);
    for (const secret of [root, ...keys]) expect(said.join('\n')).not.toContain(secret);
    const client = new BaoClient(loadBaoConfig(environment), token);
    expect(await client.check()).toBe('ready');
    for (const forbidden of ['sys/mounts', 'secret/data/x', 'sys/policies/acl/orkest-studio']) expect((await client.request('GET', forbidden)).status, forbidden).toBe(403);
    const self = await client.request('GET', 'auth/token/lookup-self');
    expect((self.body.data as { policies: string[] }).policies.sort()).toEqual(['default', 'orkest-studio']);
    expect(await client.renew()).toBe(true);
  });

  it('setup again changes nothing, and without the token only makes a new one', { timeout: 60_000 }, async () => {
    const client = new BaoClient(loadBaoConfig(environment), token);
    await client.update('shop', { KEPT_PASSWORD: 'kept-value' });
    const again = terminal();
    expect(await setupStore(deps(again.t, token))).toBe(0);
    expect(again.text()).toContain('Nothing was changed');
    expect(again.asked).toEqual([]);
    expect(await setupStore(deps(terminal([root]).t, null))).toBe(0);
    expect((await client.read('shop')).values.get('KEPT_PASSWORD')).toBe('kept-value');
  });

  it('keeps the values over a restart: locked until the keys are typed again', { timeout: 60_000 }, async () => {
    await stop();
    const client = new BaoClient(loadBaoConfig(environment), token);
    const down = terminal();
    expect(await storeStatus(deps(down.t, token))).toBe(1);
    expect(down.text()).toContain('not running');
    expect(await startStore(deps(terminal([], false).t, token))).toBe(1);
    expect(await client.check()).toBe('locked');
    const out = terminal();
    expect(await startStore(deps(out.t, token))).toBe(0);
    expect(out.text()).toContain('was renewed');
    expect((await client.read('shop')).values.get('KEPT_PASSWORD')).toBe('kept-value');
  });

  it('Studio saves and removes through it, and the move command moves files into it', { timeout: 60_000 }, async () => {
    const client = new BaoClient(loadBaoConfig(environment), token);
    const store = new SecretStore(client, [], { cacheMs: 0 });
    await store.saveProject('other', { A_PASSWORD: 'one', B_PASSWORD: 'two' });
    await store.saveProject('other', { A_PASSWORD: null });
    expect([...store.project('other')]).toEqual([['B_PASSWORD', 'two']]);
    const f = files();
    expect(await moveCredentials(mover(f, client, terminal(['yes']).t), true)).toBe(0);
    expect((await client.read('shared')).values.get('ORKEST_PG_ADMIN_PASS')).toBe(f.v.pg);
    expect(f.read()[0]).not.toContain(f.v.pg);
  });

  it('the Python run helper gives a command the values and not the token', { timeout: 60_000 }, () => {
    const repo = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    const python = [path.join(repo, '.venv', 'Scripts', 'python.exe'), path.join(repo, '.venv', 'bin', 'python')].find((p) => fs.existsSync(p)) ?? 'python';
    const child = path.join(temporary('child-'), 'child.cjs');
    fs.writeFileSync(child, "console.log(process.env.KEPT_PASSWORD === 'kept-value', Object.keys(process.env).some((k) => /^(BAO|VAULT)_TOKEN$/i.test(k)));");
    const done = spawnSync(python, [path.join(repo, '.claude', 'skills', 'orkest-core', 'scripts', 'secrets_run.py'), '--project', 'shop', '--', process.execPath, child], { env: { ...environment, BAO_TOKEN: token }, encoding: 'utf-8' });
    expect([done.status, done.stdout.trim()]).toEqual([0, 'true false']);
  });

  it('the real start command starts a detached server and writes its log', { timeout: 60_000 }, async () => {
    await stop();
    const config = loadBaoConfig(environment);
    const out = terminal();
    expect(await startStore({ ...deps(out.t, token), startServer: realPrograms(environment).startServer })).toBe(0);
    expect(fs.statSync(path.join(config.home, 'server.log')).size).toBeGreaterThan(0);
    // It was started detached, so it is stopped here by the process that listens on the throwaway port.
    const port = new URL(config.address).port;
    const found = process.platform === 'win32'
      ? spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf-8' }).stdout.split('\n').find((l) => l.includes(`127.0.0.1:${port} `) && l.includes('LISTENING'))?.trim().split(/\s+/).at(-1)
      : spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf-8' }).stdout.trim().split('\n')[0];
    expect(Number(found)).toBeGreaterThan(0);
    process.kill(Number(found));
    await expect.poll(async () => new BaoClient(config, token).sealStatus().then(() => 'up', () => 'down'), { timeout: 10_000 }).toBe('down');
    // It works in the temporary folder, which Windows cannot remove until the process itself has ended.
    await expect.poll(() => { try { process.kill(Number(found), 0); return 'running'; } catch { return 'ended'; } }, { timeout: 10_000 }).toBe('ended');
  });
});
