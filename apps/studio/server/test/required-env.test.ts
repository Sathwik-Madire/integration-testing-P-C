import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { HttpError } from '../src/errors.js';
import { Runner } from '../src/runner.js';
import {
  builtInHelp, checkValue, exampleFileFound, HELP_CONFIG, looksLikeSecret, projectEnvFile, readProjectEnv, readRequiredEnv, registerRequiredEnvRoute, REQUIRED_ENV_CONFIG, requiredEnvStatus, withDeclaredEnv,
} from '../src/openbao/required-env.js';
import { useSecretStore, type SecretStore } from '../src/openbao/store.js';
import { fakeBao, seededStore } from './bao-fake.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

// Every value in these tests is generated, never typed.
const generated = (tag = 'v') => `${tag}-${crypto.randomBytes(9).toString('hex')}`;
const scratch: string[] = [];
// Every test has its own empty secret store (a fake): nothing reaches a real one.
let bao: ReturnType<typeof fakeBao>;
let before: SecretStore;
beforeEach(() => {
  bao = fakeBao();
  before = useSecretStore(bao.store());
});
afterEach(() => {
  useSecretStore(before);
  vi.restoreAllMocks();
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

function setup(variables: unknown, dotenv?: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'renv-'));
  scratch.push(repo);
  const studio = path.join(repo, 'studio-home');
  const projects = path.join(repo, 'projects');
  fs.mkdirSync(path.join(projects, 'demo', 'requirements'), { recursive: true });
  if (variables !== undefined) fs.writeFileSync(path.join(projects, 'demo', 'requirements', 'demo-required-env.json'), JSON.stringify({ variables }));
  if (dotenv !== undefined) fs.writeFileSync(path.join(repo, '.env'), dotenv);
  return { repo, projects, studio };
}
const row = (name: string, extra: object = {}) => ({ name, purpose: 'sends the confirmation e-mail', ...extra });
const NAMES = ['GMAIL_APP_PASSWORD', 'SMTP_HOST', 'API_TOKEN_X'];
const declared = () => NAMES.map((n, i) => row(n, i === 1 ? { optional: true } : {}));

function appFor(s: { repo: string; projects: string; studio: string }, env: NodeJS.ProcessEnv = {}) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  const api = express.Router();
  registerRequiredEnvRoute(api, { projectsDir: s.projects, repoRoot: s.repo, exists: (x) => x === 'demo', env, studioDir: s.studio });
  app.use('/api', api);
  app.use((err: unknown, _q: Request, res: Response, _n: NextFunction) => {
    res.status(err instanceof HttpError ? err.status : 500).json({ error: err instanceof Error ? err.message : 'error' });
  });
  return app;
}
const put = (app: express.Express, name: string, body: unknown) => request(app).put(`/api/projects/demo/required-env/${name}`).send(body as object);
const projectFile = (s: { studio: string }) => projectEnvFile(s.studio, 'demo');

describe('the required settings route: reading', () => {
  it('says set or not set with where it comes from, and never returns a value', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const v = generated();
    const s = setup(declared(), `GMAIL_APP_PASSWORD=${v}\nSMTP_HOST=smtp.example.com\n`);
    const res = await request(appFor(s, { API_TOKEN_X: v })).get('/api/projects/demo/required-env');
    expect(res.status).toBe(200);
    // A credential in .env or in the environment is ignored; a setting that is not a credential (a host) still comes from .env.
    expect(res.body.variables.map((x: { name: string; present: boolean; source: string | null }) => [x.name, x.present, x.source])).toEqual([
      ['GMAIL_APP_PASSWORD', false, null], ['SMTP_HOST', true, 'Orkest .env'], ['API_TOKEN_X', false, null],
    ]);
    expect(res.body.variables[1].optional).toBe(true);
    expect(res.body.maxLength).toBe(REQUIRED_ENV_CONFIG.maxValueLength);
    expect(res.text).not.toContain(v);
    expect(JSON.stringify([log.mock.calls, err.mock.calls])).not.toContain(v);
  });

  it('is empty when nothing is declared, 404 for an unknown project or a slug that is not one', async () => {
    const s = setup(undefined);
    expect((await request(appFor(s)).get('/api/projects/demo/required-env')).body.variables).toEqual([]);
    expect((await request(appFor(s)).get('/api/projects/nope/required-env')).status).toBe(404);
    expect((await request(appFor(s)).get('/api/projects/..%2F..%2Fx/required-env')).status).toBe(404);
  });

  it('ignores a file that holds a value or a bad name', () => {
    expect(readRequiredEnv(setup([row('GMAIL_APP_PASSWORD', { value: generated() })]).projects, 'demo')).toEqual([]);
    expect(readRequiredEnv(setup([row('lower_case')]).projects, 'demo')).toEqual([]);
    expect(readRequiredEnv(setup([row('AB')]).projects, 'demo')).toEqual([]);
    expect(readRequiredEnv(setup([row('GMAIL_APP_PASSWORD')]).projects, 'demo')).toHaveLength(1);
  });
});

describe('storing a value typed in the card', () => {
  it('saves only a declared name to the project path in the secret store, answers with the safe view, and never returns the value', async () => {
    const v = generated();
    const s = setup(declared());
    const res = await put(appFor(s), 'GMAIL_APP_PASSWORD', { value: v });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(v);
    expect(res.body.variables[0]).toMatchObject({ name: 'GMAIL_APP_PASSWORD', present: true, source: 'this project' });
    expect(bao.saved('demo')).toEqual({ GMAIL_APP_PASSWORD: v });
    expect(fs.existsSync(projectFile(s))).toBe(false);
    expect((await request(appFor(s)).get('/api/projects/demo/required-env')).text).not.toContain(v);
  });

  it('refuses an undeclared, malformed or traversing name with 400 and saves nothing', async () => {
    const s = setup(declared());
    for (const name of ['NOT_DECLARED', 'lower', 'PATH', 'GMAIL_APP_PASSWORD%0AX', '..%2F..%2Fevil']) {
      const res = await put(appFor(s), name, { value: generated() });
      expect([400, 404], name).toContain(res.status);
    }
    expect(bao.saved('demo')).toEqual({});
  });

  it('refuses a slug that is not a plain project slug, whatever else is true', () => {
    const s = setup(declared());
    for (const slug of ['..', '../x', 'a/b', 'a\\b', 'UPPER', '', 'x'.repeat(60)]) expect(() => projectEnvFile(s.studio, slug), slug).toThrow();
  });

  it.each([['a line break', '\n'], ['a carriage return', '\r'], ['a NUL', '\0']])('refuses a value with %s', async (_label, ch) => {
    const s = setup(declared());
    const v = `${generated()}${ch}EVIL=1`;
    const res = await put(appFor(s), 'GMAIL_APP_PASSWORD', { value: v });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('EVIL');
    expect(bao.saved('demo')).toEqual({});
  });

  it('refuses an empty, missing, non-text or oversize value, and a body that is not JSON', async () => {
    const s = setup(declared());
    const app = appFor(s);
    for (const body of [{ value: '' }, {}, { value: 5 }, { value: ['x'] }, { value: 'x'.repeat(REQUIRED_ENV_CONFIG.maxValueLength + 1) }]) expect((await put(app, 'GMAIL_APP_PASSWORD', body)).status).toBe(400);
    expect((await put(app, 'GMAIL_APP_PASSWORD', { value: 'x'.repeat(REQUIRED_ENV_CONFIG.maxValueLength) })).status).toBe(200);
    const plain = await request(app).put('/api/projects/demo/required-env/GMAIL_APP_PASSWORD').set('Content-Type', 'text/plain').send('value=abc');
    expect(plain.status).toBe(415);
  });

  it('keeps quotes, backslashes, spaces, equals signs and hash signs exactly, and cannot add another setting', async () => {
    const s = setup(declared());
    const tricky = [`a"b\\c d=e #f ${generated()}`, `"\\"`, `x"\nSMTP_HOST="y`.replace('\n', ' ')];
    for (const v of tricky) {
      expect((await put(appFor(s), 'GMAIL_APP_PASSWORD', { value: v })).status).toBe(200);
      expect(withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio).GMAIL_APP_PASSWORD).toBe(v);
    }
    expect(withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio).SMTP_HOST).toBeUndefined();
    expect(Object.keys(bao.saved('demo'))).toEqual(['GMAIL_APP_PASSWORD']);
  });

  it('replaces a value, keeps the other names, and DELETE removes only the one asked for', async () => {
    const [a, b, c] = [generated(), generated(), generated()];
    const s = setup(declared());
    const app = appFor(s);
    await put(app, 'GMAIL_APP_PASSWORD', { value: a });
    await put(app, 'API_TOKEN_X', { value: b });
    await put(app, 'GMAIL_APP_PASSWORD', { value: c });
    let env = withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio);
    expect([env.GMAIL_APP_PASSWORD, env.API_TOKEN_X]).toEqual([c, b]);
    const del = await request(app).delete('/api/projects/demo/required-env/GMAIL_APP_PASSWORD');
    expect(del.status).toBe(200);
    expect(del.body.variables[0]).toMatchObject({ present: false, source: null });
    expect(del.text).not.toContain(c);
    env = withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio);
    expect([env.GMAIL_APP_PASSWORD, env.API_TOKEN_X]).toEqual([undefined, b]);
    expect((await request(app).delete('/api/projects/demo/required-env/NOT_DECLARED')).status).toBe(400);
    expect((await request(app).delete('/api/projects/nope/required-env/API_TOKEN_X')).status).toBe(404);
  });

  it('keeps the value out of the console, the answers and the error messages, also when it fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const v = generated('sentinel');
    const s = setup(declared());
    const seen: string[] = [];
    for (const [name, body] of [['GMAIL_APP_PASSWORD', { value: v }], ['NOT_DECLARED', { value: v }], ['API_TOKEN_X', { value: `${v}\n` }], ['API_TOKEN_X', { value: v + 'x'.repeat(REQUIRED_ENV_CONFIG.maxValueLength) }]] as const) {
      seen.push((await put(appFor(s), name, body)).text);
    }
    seen.push((await request(appFor(s)).delete('/api/projects/demo/required-env/GMAIL_APP_PASSWORD')).text);
    bao.state.sealed = true;
    seen.push((await put(appFor(s), 'GMAIL_APP_PASSWORD', { value: v })).text);
    expect(seen.join('')).not.toContain(v);
    expect(JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain(v);
  });
});

describe('through the whole app', () => {
  function whole() {
    const env = makeEnv();
    scratch.push(env.root);
    env.store.create('demo', 'Demo');
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'demo', 'requirements'), { recursive: true });
    fs.writeFileSync(path.join(env.cfg.projectsDir, 'demo', 'requirements', 'demo-required-env.json'), JSON.stringify({ variables: declared() }));
    const studio = path.join(env.root, 'studio-home');
    const appEnv = { ...process.env, STUDIO_SETTINGS_FILE: path.join(studio, 'settings.json') };
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: checkNothing, env: appEnv });
    return { env, app, studio };
  }

  it('is protected like the other changing routes, and leaves no value in the console, the hub log or the history', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const v = generated('sentinel');
    const { env, app, studio } = whole();
    const url = '/api/projects/demo/required-env/GMAIL_APP_PASSWORD';
    expect((await request(app).put(url).set('Host', TEST_HOST).send({ value: v })).status).toBe(403);
    expect((await request(app).put(url).set('Host', TEST_HOST).set('Origin', 'http://evil.example').send({ value: v })).status).toBe(403);
    expect((await request(app).put(url).set('Host', 'evil.example').set('Origin', TEST_ORIGIN).send({ value: v })).status).toBe(403);
    expect((await request(app).delete(url).set('Host', TEST_HOST)).status).toBe(403);
    expect(bao.saved('demo')).toEqual({});
    const ok = await request(app).put(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send({ value: v });
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain(v);
    expect(bao.saved('demo').GMAIL_APP_PASSWORD).toBe(v);
    // Nothing is written to any file: the value lives only in the secret store.
    expect(fs.existsSync(path.join(studio, REQUIRED_ENV_CONFIG.folderName))).toBe(false);
    const stray: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (fs.readFileSync(p, 'utf-8').includes(v)) stray.push(p); } };
    walk(env.root);
    expect(stray).toEqual([]);
    expect(env.hub.read('demo').map((e) => JSON.stringify(e)).join('')).not.toContain(v);
    expect(JSON.stringify([log.mock.calls, error.mock.calls])).not.toContain(v);
    const history = await request(app).get('/api/projects/demo').set('Host', TEST_HOST);
    expect(history.text).not.toContain(v);
    expect((await request(app).delete(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN)).status).toBe(200);
  });

  it('answers the chat guard with a notice that points to Environment variables', async () => {
    const { app } = whole();
    const res = await request(app).post('/api/projects/demo/messages').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send({ text: `password: ${generated()}` });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Type it under Environment variables');
  });
});

describe('filling the agent environment and presence', () => {
  it('uses the project value in the store first, then a fresh read of .env, then the environment, and sets only declared names', () => {
    const [p, d, e, other] = [generated('p'), generated('d'), generated('e'), generated('o')];
    const s = setup([row('FROM_PROJECT'), row('FROM_DOTENV'), row('FROM_ENV'), row('EMPTY_ONE'), row('NOTHING_ANYWHERE')], `FROM_PROJECT=${d}\nFROM_DOTENV=${d}\nFROM_ENV=${d}\nEMPTY_ONE=\nOTHER_NAME=${other}\n`);
    useSecretStore(seededStore({ demo: { FROM_PROJECT: p, OTHER_NAME: other, NOT_DECLARED_HERE: other } }));
    const base = { FROM_PROJECT: e, FROM_ENV: e, EMPTY_ONE: e, PATH: 'p' } as NodeJS.ProcessEnv;
    const out = withDeclaredEnv(base, s.projects, s.repo, 'demo', s.studio);
    expect(out.FROM_PROJECT).toBe(p);
    expect(out.FROM_DOTENV).toBe(d);
    expect(out.FROM_ENV).toBe(d); // a fresh .env wins over the environment Studio started with
    expect(out.EMPTY_ONE).toBe(e);
    expect(out.NOTHING_ANYWHERE).toBeUndefined();
    expect(out.OTHER_NAME).toBeUndefined();
    expect(out.NOT_DECLARED_HERE).toBeUndefined();
    expect(out.PATH).toBe('p');
    const status = requiredEnvStatus(s.projects, s.repo, 'demo', base, s.studio);
    expect(status.map((x) => [x.name, x.source])).toEqual([['FROM_PROJECT', 'this project'], ['FROM_DOTENV', 'Orkest .env'], ['FROM_ENV', 'Orkest .env'], ['EMPTY_ONE', 'computer environment'], ['NOTHING_ANYWHERE', null]]);
    expect(JSON.stringify(status)).not.toMatch(new RegExp(`${p}|${d}|${e}|${other}`));
  });

  it('needs no restart: a value saved later is seen on the next read', () => {
    const v = generated();
    const s = setup([row('GMAIL_APP_PASSWORD')]);
    expect(withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio).GMAIL_APP_PASSWORD).toBeUndefined();
    useSecretStore(seededStore({ demo: { GMAIL_APP_PASSWORD: v } }));
    expect(withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio).GMAIL_APP_PASSWORD).toBe(v);
  });

  it('the move command still reads every value of an older file saved with a byte order mark and Windows line endings', () => {
    const [a, b] = [generated('a'), generated('b')];
    const s = setup([row('FIRST_ONE'), row('SECOND_ONE')]);
    fs.mkdirSync(path.dirname(projectFile(s)), { recursive: true });
    fs.writeFileSync(projectFile(s), `﻿FIRST_ONE="${a}"
SECOND_ONE="${b}"
`);
    const out = readProjectEnv(s.studio, 'demo');
    expect(out.get('FIRST_ONE')).toBe(a);
    expect(out.get('SECOND_ONE')).toBe(b);
    expect(withDeclaredEnv({}, s.projects, s.repo, 'demo', s.studio).FIRST_ONE).toBeUndefined();
  });

  it('leaves the environment alone when nothing is declared', () => {
    const s = setup(undefined, `GMAIL_APP_PASSWORD=${generated()}\n`);
    const env = { A: '1' };
    expect(withDeclaredEnv(env, s.projects, s.repo, 'demo', s.studio)).toBe(env);
  });
});

describe('e-mail settings must be valid addresses', () => {
  it.each(['CHECKER_GROUP_EMAIL', 'MAIL_FROM', 'MAIL_USERNAME', 'SUPPORT_EMAIL'])('%s refuses a malformed address and accepts a real one', (name) => {
    for (const bad of ['asha', 'asha@gmail', 'asha..rao@gmail.com', 'Asha <asha@gmail.com>', 'a b@gmail.com']) expect(checkValue(bad, name)).toMatch(/valid e-mail address/);
    for (const good of ['asha@gmail.com', 'asha.rao+x@company.co.in']) expect(checkValue(good, name)).toBeNull();
  });
  it('does not apply the address rule to other settings', () => {
    expect(checkValue('smtp.gmail.com', 'MAIL_HOST')).toBeNull();
    expect(checkValue('not an address', 'DB_PASSWORD')).toBeNull();
    expect(checkValue('x')).toBeNull();
  });
});

describe('help under each setting', () => {
  const how = { steps: ['Open the page.', 'Copy it.'], link: 'https://example.com/where', format: '<your-host>' };

  it('passes the agent help through, and falls back to the built-in help by name', () => {
    const s = setup([row('GMAIL_APP_PASSWORD', { howToGet: how }), row('DB_URL'), row('SOMETHING_ELSE_ONE')]);
    const [a, b, c] = requiredEnvStatus(s.projects, s.repo, 'demo', {}, s.studio);
    expect(a.help).toEqual({ steps: how.steps, link: how.link, format: how.format, unverified: false });
    expect(b.help?.format).toBe('jdbc:postgresql://<host>:<port>/<database>');
    expect(b.help?.link).toMatch(/^https:\/\//);
    expect(c.help).toBeNull();
  });

  it('ignores the whole file when a howToGet is not valid', () => {
    const lim = HELP_CONFIG.limits;
    const bad: unknown[] = [
      { steps: [] }, { steps: ['x'.repeat(lim.maxStepLength + 1)] }, { steps: Array(lim.maxSteps + 1).fill('x') }, { steps: ['a'], link: 'http://example.com' },
      { steps: ['a'], link: 'https://user:pw@example.com/' }, { steps: ['a'], link: 'javascript:alert(1)' }, { steps: ['a'], format: 'y'.repeat(lim.maxFormatLength + 1) },
      { steps: ['a'], value: 'x' }, 'text', [],
    ];
    for (const h of bad) expect(readRequiredEnv(setup([row('GMAIL_APP_PASSWORD', { howToGet: h })]).projects, 'demo'), JSON.stringify(h)).toEqual([]);
    expect(readRequiredEnv(setup([row('GMAIL_APP_PASSWORD', { howToGet: how })]).projects, 'demo')).toHaveLength(1);
  });

  it('keeps the built-in table in step with its data file: every entry has steps and a source or an unverified flag, and none looks like a secret', () => {
    const raw = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'configuration', 'env-help.json'), 'utf-8')) as { entries: Array<{ id: string; match: string; steps: string[]; source?: string; unverified?: boolean; format?: string }> };
    expect(HELP_CONFIG.entries.map((e) => e.id)).toEqual(raw.entries.map((e) => e.id));
    for (const e of raw.entries) {
      expect(e.steps.length, e.id).toBeGreaterThan(0);
      expect(Boolean(e.source) || e.unverified === true, e.id).toBe(true);
      if (e.source) expect(e.source.startsWith('https://'), e.id).toBe(true);
      for (const text of [...e.steps, e.format ?? '']) expect(looksLikeSecret(text), `${e.id}: ${text}`).toBe(false);
    }
    expect(builtInHelp('GMAIL_APP_PASSWORD')?.link).toBe(raw.entries.find((e) => e.id === 'gmail-app-password')?.source);
  });
});

describe('the .env.example status', () => {
  it('is found only when the generated project holds the file in an application folder', () => {
    const s = setup([row('GMAIL_APP_PASSWORD')]);
    expect(exampleFileFound(s.projects, 'demo')).toBe(false);
    fs.mkdirSync(path.join(s.projects, 'demo', 'api'), { recursive: true });
    fs.writeFileSync(path.join(s.projects, 'demo', 'api', '.env.example'), 'GMAIL_APP_PASSWORD=\n');
    expect(exampleFileFound(s.projects, 'demo')).toBe(true);
  });
});

describe('the configuration', () => {
  it('is read from configuration/required-env.json, and the card gets the limit from the server', async () => {
    const raw = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'configuration', 'required-env.json'), 'utf-8'));
    expect(REQUIRED_ENV_CONFIG).toEqual({ folderName: raw.folderName, fileSuffix: raw.fileSuffix, maxValueLength: raw.maxValueLength, fileMode: parseInt(raw.fileModeOctal, 8), folderMode: parseInt(raw.folderModeOctal, 8) });
    const s = setup(declared());
    expect((await request(appFor(s)).get('/api/projects/demo/required-env')).body.maxLength).toBe(raw.maxValueLength);
  });
});

describe('the chat guard', () => {
  it.each([
    'password: hunter2hunter2',
    'my api_key =' + ' abcdef123456',
    'tok' + 'en=abc123def456',
    'abcd efgh ijkl mnop is my gmail app password',
    'abcdefghijklmnop',
    'abcd-efgh-ijkl-mnop',
  ])('refuses %s', (m) => expect(looksLikeSecret(m)).toBe(true));

  it('refuses NAME=value only for declared names', () => {
    expect(looksLikeSecret('SMTP_PASS=whatever', ['SMTP_PASS'])).toBe(true);
    expect(looksLikeSecret('SMTP_PASS=whatever', [])).toBe(false);
  });

  it.each([
    'the password policy requires 12 characters',
    'please add a login screen with a password field',
    'some text like that should be fine',
    'Use the token endpoint of the identity provider',
    'okay good make this',
  ])('allows %s', (m) => expect(looksLikeSecret(m)).toBe(false));
});
