import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ignoreCredentials, ignoredCredentials, ignoredCredentialsWarning } from '../src/credential-warning.js';
import { runDoctor } from '../src/doctor.js';
import { isSecretName, leanEnv, withoutSecretNames } from '../src/lean-env.js';
import { keyStates } from '../src/openbao/keys.js';
import { readEnvFile, requiredEnvStatus, withDeclaredEnv } from '../src/openbao/required-env.js';
import { childSecretEnv, needSecret, savedOr, SecretStore, STORE_TEXT, useSecretStore } from '../src/openbao/store.js';
import { fakeBao, seededStore } from './bao-fake.js';
import { makeEnv, type TestEnv } from './helpers.js';
import { EMPTY_SETTINGS } from '../src/settings.js';

// Credentials are read from the secret store only: never from the environment, the repository .env or the per-project env files. Every value here is made up.
const FROM_ENV = 'value-only-in-the-environment-0123';
const FROM_FILE = 'value-only-in-the-dotenv-file-4567';
const FROM_STORE = 'value-saved-in-the-secret-store-89ab';

const restore: SecretStore[] = [];
afterEach(() => { for (const s of restore.splice(0).reverse()) useSecretStore(s); });
const withStore = (shared: Record<string, string>, project: Record<string, Record<string, string>> = {}) => restore.push(useSecretStore(seededStore({ shared, ...project })));

describe('one definition of a secret name', () => {
  it('is the credential words of the agent environment, apart from the secret store client and plus the Camunda Hub sign-in', () => {
    for (const name of ['ORKEST_PG_ADMIN_PASS', 'SERVICE_API_KEY', 'DB_PASSWORD', 'SECRET_X', 'GMAIL_APP_PASSWORD', 'OPENAI_API_KEY', 'ORKEST_HUB_CLIENT_ID', 'ORKEST_HUB_CLIENT_SECRET']) expect(isSecretName(name), name).toBe(true);
    for (const name of ['STUDIO_PORT', 'ORKEST_ENGINES', 'MAIL_HOST', 'STUDIO_AUTOCOMPACT_TOKENS', 'BAO_ADDR', 'ORKEST_BAO_MOUNT', 'PATH']) expect(isSecretName(name), name).toBe(false);
  });
  it('is dropped from an environment, and nothing credential-like is kept for an agent', () => {
    const env = { PATH: 'p', STUDIO_PORT: '1', DB_PASSWORD: 'x', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' };
    expect(withoutSecretNames(env)).toEqual({ PATH: 'p', STUDIO_PORT: '1' });
    expect(leanEnv(env)).toEqual({ PATH: 'p', STUDIO_PORT: '1' });
  });
});

describe('Studio\'s own lookups', () => {
  it('savedOr: a secret only in the environment is not returned, one in the store is, and a plain setting still comes from the environment', () => {
    withStore({});
    expect(savedOr('SERVICE_API_KEY', { SERVICE_API_KEY: FROM_ENV })).toBeUndefined();
    withStore({ SERVICE_API_KEY: FROM_STORE });
    expect(savedOr('SERVICE_API_KEY', { SERVICE_API_KEY: FROM_ENV })).toBe(FROM_STORE);
    expect(savedOr('PEGA_SERVICE_URL', { PEGA_SERVICE_URL: 'http://127.0.0.1:1' })).toBe('http://127.0.0.1:1');
  });

  it('needSecret: finds the store value (or its SECRET_ form), never the environment, and says what to do when the store cannot be used', () => {
    withStore({ ORKEST_PG_ADMIN_PASS: FROM_STORE, SECRET_OTHER_KEY: FROM_STORE });
    expect(needSecret('ORKEST_PG_ADMIN_PASS')).toBe(FROM_STORE);
    expect(needSecret('OTHER_KEY')).toBe(FROM_STORE);
    expect(needSecret('ORKEST_H2_PASS')).toBeUndefined();
    for (const [state, make] of [['no-token', () => new SecretStore(null)], ['locked', () => { const b = fakeBao(); b.state.sealed = true; return b.store(); }]] as const) {
      restore.push(useSecretStore(make()));
      let message = '';
      try { needSecret('ORKEST_PG_ADMIN_PASS'); } catch (error) { message = (error as Error).message; }
      if (state === 'no-token') expect(message).toBe(STORE_TEXT['no-token']);
      else expect(message).not.toBe('');
    }
  });

  it('needSecret refuses with the plain sentence of a store that is locked once it has been looked at', async () => {
    const bao = fakeBao({ shared: { ORKEST_PG_ADMIN_PASS: FROM_STORE } });
    bao.state.sealed = true;
    const store = bao.store();
    restore.push(useSecretStore(store));
    await store.refresh(undefined, true);
    expect(() => needSecret('ORKEST_PG_ADMIN_PASS')).toThrow(STORE_TEXT.locked);
  });

  it('keyStates: a key only in the environment or Windows settings is missing, and Windows is not even asked', async () => {
    withStore({ A_KEY: FROM_STORE });
    const persistent = async () => { throw new Error('must not be asked'); };
    expect(await keyStates(['A_KEY', 'B_KEY'], { env: { B_KEY: FROM_ENV }, persistent })).toEqual({ A_KEY: 'found', B_KEY: 'missing' });
  });
});

describe('a project\'s declared names', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
    const dir = path.join(env.cfg.projectsDir, 'shop', 'requirements');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'shop-required-env.json'), JSON.stringify({ variables: ['MAIL_PASSWORD', 'MAIL_HOST'].map((name) => ({ name, purpose: 'test setting' })) }));
    fs.writeFileSync(path.join(env.cfg.repoRoot, '.env'), `MAIL_PASSWORD=${FROM_FILE}\nMAIL_HOST=smtp.example.test\n`);
  });
  afterEach(() => env.cleanup());

  it('a credential in the environment and in a temporary .env is not found; one in the store is; a host still comes from .env', () => {
    withStore({});
    const processEnv = { MAIL_PASSWORD: FROM_ENV };
    const status = requiredEnvStatus(env.cfg.projectsDir, env.cfg.repoRoot, 'shop', processEnv);
    expect(status.map((r) => [r.name, r.present, r.source])).toEqual([['MAIL_PASSWORD', false, null], ['MAIL_HOST', true, 'Orkest .env']]);
    const given = withDeclaredEnv(childSecretEnv(processEnv), env.cfg.projectsDir, env.cfg.repoRoot, 'shop');
    expect(given.MAIL_PASSWORD).toBeUndefined();
    expect(given.MAIL_HOST).toBe('smtp.example.test');
    withStore({}, { shop: { MAIL_PASSWORD: FROM_STORE } });
    expect(withDeclaredEnv(childSecretEnv(processEnv), env.cfg.projectsDir, env.cfg.repoRoot, 'shop').MAIL_PASSWORD).toBe(FROM_STORE);
  });

  it('withDeclaredEnv removes a declared secret that was already in the environment it is given', () => {
    withStore({});
    expect(withDeclaredEnv({ MAIL_PASSWORD: FROM_ENV, KEPT: '1' }, env.cfg.projectsDir, env.cfg.repoRoot, 'shop')).toEqual({ KEPT: '1', MAIL_HOST: 'smtp.example.test' });
  });
});

describe('what Studio ignores at start, by name only', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-ignored-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = () => ({ PATH: 'p', STUDIO_PORT: '1', MONGO_PASS: FROM_ENV, OPENAI_API_KEY: FROM_ENV, FILE_ONLY_TOKEN: FROM_ENV, EMPTY_TOKEN: '', BAO_ADDR: 'http://127.0.0.1:1' });

  it('finds credential names with a value in .env and in the environment, and never a value', () => {
    fs.writeFileSync(path.join(root, '.env'), `STUDIO_PORT=4100\nFILE_ONLY_TOKEN=${FROM_FILE}\nSERVICE_API_KEY=${FROM_FILE}\nEMPTY_API_KEY=\n`);
    const found = ignoredCredentials(root, env());
    expect(found).toEqual({ inEnvFile: ['FILE_ONLY_TOKEN', 'SERVICE_API_KEY'], inEnvironment: ['MONGO_PASS', 'OPENAI_API_KEY'] });
    const text = ignoredCredentialsWarning(found).join('\n');
    expect(text).toContain('These credentials are in .env and are ignored; move them with npm run secrets:move');
    expect(text).toMatch(/Windows or terminal environment and are ignored; save them in Studio instead/);
    for (const name of ['FILE_ONLY_TOKEN', 'SERVICE_API_KEY', 'MONGO_PASS', 'OPENAI_API_KEY']) expect(text).toContain(name);
    for (const value of [FROM_ENV, FROM_FILE]) expect(text).not.toContain(value);
    expect(text).not.toContain('STUDIO_PORT');
    expect(readEnvFile(root).get('SERVICE_API_KEY')).toBe(FROM_FILE);
  });

  it('says nothing when there is nothing to say', () => {
    expect(ignoredCredentialsWarning(ignoredCredentials(root, { PATH: 'p' }))).toEqual([]);
  });

  it('takes every secret-named variable out of the environment Studio uses, and keeps the rest and the store client settings', () => {
    const e = env();
    fs.writeFileSync(path.join(root, '.env'), `FILE_ONLY_TOKEN=${FROM_FILE}\n`);
    ignoreCredentials(root, e);
    expect(e).toEqual({ PATH: 'p', STUDIO_PORT: '1', BAO_ADDR: 'http://127.0.0.1:1' });
  });

  it('shows up in the Check this computer report as a warning that holds names and no value', async () => {
    fs.writeFileSync(path.join(root, '.env'), `SERVICE_API_KEY=${FROM_FILE}\n`);
    const test = makeEnv();
    try {
      const report = await runDoctor({
        cfg: { ...test.cfg, repoRoot: root }, settings: EMPTY_SETTINGS, env: env(), platform: 'linux', running: true,
        runTool: async () => ({ found: true, ok: true, output: '1.0.0' }), python: () => ({ found: null, tried: [] }), portFree: async () => true, writable: () => true, installs: () => [],
      });
      const row = report.checks.find((c) => c.id === 'credentials-ignored');
      expect(row?.status).toBe('warn');
      expect(row?.detail).toContain('SERVICE_API_KEY');
      expect(row?.detail).toContain('MONGO_PASS');
      expect(JSON.stringify(report)).not.toContain(FROM_FILE);
      expect(JSON.stringify(report)).not.toContain(FROM_ENV);
    } finally {
      test.cleanup();
    }
  });
});

describe('no writer of a credential file', () => {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const source = (file: string): string => fs.readFileSync(path.join(here, '..', 'src', file), 'utf-8');

  it('the per-project env file is written only when the one-time move tool takes a value out of it', () => {
    const text = source('openbao/required-env.ts');
    expect(text.match(/writeProjectEnv\(/g)).toHaveLength(2);
    expect(text).toMatch(/export function removeProjectValue[\s\S]*?writeProjectEnv\(/);
  });

  it('nothing else in Studio writes an env file or a .secrets file', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.ts$/.test(entry.name) && !/openbao[\\/](required-env|move)\.ts$/.test(file)) {
          const text = fs.readFileSync(file, 'utf-8');
          if (/[/'"]\.secrets|projectEnvFile\(|writeProjectEnv|credentials\.env/.test(text) && /writeFileSync|appendFileSync|renameSync/.test(text)) offenders.push(path.relative(path.join(here, '..', 'src'), file));
        }
      }
    };
    walk(path.join(here, '..', 'src'));
    expect(offenders).toEqual([]);
  });
});
