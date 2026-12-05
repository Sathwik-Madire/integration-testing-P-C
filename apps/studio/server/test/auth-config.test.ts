import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthConfigError, checkAuthConfig, loadAuthConfig, PLACEHOLDER_MARKER } from '../src/auth/config.js';
import { realTransport } from '../src/auth/http.js';
import { buildAuth, NotSetUpAuth } from '../src/auth/service.js';
import { FakeIdp, testAuthConfig } from './auth-fakes.js';
import { REPO_ROOT, TEST_PORTS } from './helpers.js';

const folders: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-auth-'));
  folders.push(dir);
  return dir;
};
afterEach(() => folders.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const raw = (idp: FakeIdp, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...testAuthConfig(idp), ...extra });
const message = (value: unknown, root = os.tmpdir()): string => {
  try {
    checkAuthConfig(value, root);
  } catch (error) {
    expect(error).toBeInstanceOf(AuthConfigError);
    return (error as Error).message;
  }
  return '';
};

describe('the sign-in settings', () => {
  const idp = new FakeIdp();

  it('accept a complete, correct file and keep the values it holds', () => {
    const cfg = checkAuthConfig(raw(idp), os.tmpdir());
    expect(cfg).toEqual(testAuthConfig(idp));
  });

  it('refuse an https-less issuer, except an address on this computer', () => {
    expect(message(raw(idp, { issuer: 'http://identity.example.com/realms/x' }))).toContain('https');
    expect(message(raw(idp, { issuer: 'ftp://identity.example.com' }))).toContain('https');
    expect(message(raw(idp, { issuer: 'not an address' }))).toContain('web address');
    expect(message(raw(idp, { issuer: 'https://identity.example.com/realms/x?a=1' }))).toContain('plain address');
    expect(message(raw(idp, { issuer: `http://127.0.0.1:${TEST_PORTS.studio}/realms/x` }))).toBe('');
  });

  it('refuse a key they do not know, a missing key and a wrong type, naming it', () => {
    expect(message(raw(idp, { turnOffLogin: true }))).toContain('turnOffLogin');
    for (const key of Object.keys(testAuthConfig(idp))) {
      const { [key]: _gone, ...rest } = raw(idp);
      expect(message(rest), key).toContain(`"${key}"`);
    }
    expect(message(raw(idp, { clientId: 7 }))).toContain('clientId');
    expect(message(raw(idp, { maxSessions: 0 }))).toContain('maxSessions');
    expect(message(raw(idp, { sessionIdleSeconds: 1.5 }))).toContain('sessionIdleSeconds');
    expect(message(raw(idp, { productionStages: 'x' }))).toContain('productionStages');
    expect(message([])).toContain('JSON object');
  });

  it('refuse a value that still holds the placeholder of the shipped file', () => {
    for (const key of ['issuer', 'clientId', 'audience', 'adminRole', 'developerRole', 'roleClaim', 'scopes']) {
      expect(message(raw(idp, { [key]: `${PLACEHOLDER_MARKER.toUpperCase()}: something` })), key).toContain(key);
    }
    expect(message(raw(idp, { caFile: `${PLACEHOLDER_MARKER}: path` }))).toContain('caFile');
  });

  it('refuse settings that cannot work together', () => {
    expect(message(raw(idp, { adminRole: 'same', developerRole: 'same' }))).toContain('different');
    expect(message(raw(idp, { loginCookiePrefix: 'not a name!' }))).toContain('loginCookiePrefix');
    expect(message(raw(idp, { scopes: 'profile email' }))).toContain('openid');
    expect(message(raw(idp, { sessionIdleSeconds: 100, sessionAbsoluteSeconds: 50 }))).toContain('longer');
    expect(message(raw(idp, { callbackPath: 'auth/callback' }))).toContain('callbackPath');
    expect(message(raw(idp, { callbackPath: '//evil.test/x' }))).toContain('callbackPath');
  });

  it('fail clearly when the configured certificate authority file is missing, and accept it once it is there', () => {
    const dir = temp();
    expect(message(raw(idp, { caFile: 'trust/missing.pem' }), dir)).toContain('was not found');
    fs.mkdirSync(path.join(dir, 'trust'));
    fs.writeFileSync(path.join(dir, 'trust', 'ca.pem'), 'x');
    const cfg = checkAuthConfig(raw(idp, { caFile: 'trust/ca.pem' }), dir);
    expect(cfg.caFile).toBe(path.join(dir, 'trust', 'ca.pem'));
    expect(checkAuthConfig(raw(idp, { caFile: null }), dir).caFile).toBeNull();
  });

  it('are shipped with a documented example that is valid once its certificate file is named null, and with placeholders the strict check refuses', () => {
    const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'configuration', 'auth.example.json'), 'utf-8')) as Record<string, unknown>;
    expect(() => checkAuthConfig({ ...example, caFile: null }, REPO_ROOT)).not.toThrow();
    const shipped = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'configuration', 'auth.json'), 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(shipped).sort()).toEqual(Object.keys(example).sort());
    const placeholders = Object.entries(shipped).filter(([, v]) => typeof v === 'string' && v.toLowerCase().includes(PLACEHOLDER_MARKER));
    // Only while the file is unset: a site that filled it in has none left, and then the file must be valid.
    if (placeholders.length > 0) expect(() => checkAuthConfig(shipped, REPO_ROOT)).toThrow(AuthConfigError);
    else expect(() => checkAuthConfig(shipped, REPO_ROOT)).not.toThrow();
  });
});

describe('building the sign-in at start', () => {
  const idp = new FakeIdp();
  const options = (repoRoot: string, configFile?: string) => ({ repoRoot, studio: { host: '127.0.0.1', port: TEST_PORTS.studio }, pageUrl: 'http://127.0.0.1', loginUrl: '/x', configFile });

  it('falls back to "not set up", with the reason, when the file is missing, broken or wrong', async () => {
    const dir = temp();
    const missing = buildAuth(options(dir));
    expect(missing).toBeInstanceOf(NotSetUpAuth);
    expect((missing as NotSetUpAuth).problem).toContain('not found');
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ nope');
    expect((buildAuth(options(dir, path.join(dir, 'broken.json'))) as NotSetUpAuth).problem).toContain('not valid JSON');
    fs.writeFileSync(path.join(dir, 'wrong.json'), JSON.stringify(raw(idp, { issuer: 'http://identity.example.com' })));
    expect((buildAuth(options(dir, path.join(dir, 'wrong.json'))) as NotSetUpAuth).problem).toContain('https');
  });

  it('builds the real sign-in from a good file, and fails at start (not at the first sign-in) when the certificate file is unreadable', () => {
    const dir = temp();
    fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify(raw(idp)));
    const good = buildAuth(options(dir, path.join(dir, 'good.json')));
    expect(good).not.toBeInstanceOf(NotSetUpAuth);
    expect(good.callbackPath).toBe('/auth/callback');
    fs.mkdirSync(path.join(dir, 'ca-is-a-folder'));
    expect(() => realTransport({ caFile: path.join(dir, 'ca-is-a-folder'), requestTimeoutSeconds: 1 })).toThrow();
    expect(() => realTransport({ caFile: path.join(dir, 'nothing.pem'), requestTimeoutSeconds: 1 })).toThrow();
  });
});

describe('the template and the local file', () => {
  const idp = new FakeIdp();
  /** A folder with the tracked template (placeholders only) and, if given, the site's own file. */
  const site = (template: object, local?: unknown) => {
    const dir = temp();
    fs.mkdirSync(path.join(dir, 'configuration'));
    const base = path.join(dir, 'configuration', 'auth.json');
    fs.writeFileSync(base, JSON.stringify(template));
    if (local !== undefined) fs.writeFileSync(path.join(dir, 'configuration', 'auth.local.json'), typeof local === 'string' ? local : JSON.stringify(local));
    return { dir, base };
  };
  const placeholders = (): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...testAuthConfig(idp) };
    for (const key of ['issuer', 'clientId', 'audience', 'adminRole', 'developerRole', 'roleClaim', 'scopes']) out[key] = `${PLACEHOLDER_MARKER}: ${key}`;
    out.caFile = `${PLACEHOLDER_MARKER}: a path`;
    return out;
  };
  const siteValues = (): Record<string, unknown> => {
    const { issuer, clientId, audience, adminRole, developerRole, roleClaim, scopes } = testAuthConfig(idp);
    return { issuer, clientId, audience, adminRole, developerRole, roleClaim, scopes, caFile: null };
  };
  const problem = (dir: string, base: string): string => {
    try {
      loadAuthConfig(dir, base);
    } catch (error) {
      expect(error).toBeInstanceOf(AuthConfigError);
      return (error as Error).message;
    }
    return '';
  };

  it('refuses the template alone: its placeholders are never run with', () => {
    const { dir, base } = site(placeholders());
    expect(problem(dir, base)).toContain('placeholder');
  });

  it('lays the local file over the template key by key, and keeps the template\'s values for every key it does not give', () => {
    const { dir, base } = site(placeholders(), { ...siteValues(), sessionIdleSeconds: 120, ticketSeconds: 7 });
    const cfg = loadAuthConfig(dir, base);
    expect(cfg.issuer).toBe(idp.issuer);
    expect(cfg.sessionIdleSeconds).toBe(120);
    expect(cfg.ticketSeconds).toBe(7);
    // Not given locally: the template's own value.
    expect(cfg.sessionAbsoluteSeconds).toBe(testAuthConfig(idp).sessionAbsoluteSeconds);
    expect(cfg.callbackPath).toBe(testAuthConfig(idp).callbackPath);
  });

  it('lets the local file win over a real value in the template, and a template value that the local file does not touch stay', () => {
    const { dir, base } = site({ ...testAuthConfig(idp), clientId: 'from-template', audience: 'from-template' }, { clientId: 'from-local' });
    const cfg = loadAuthConfig(dir, base);
    expect(cfg.clientId).toBe('from-local');
    expect(cfg.audience).toBe('from-template');
  });

  it('checks the merged result: a placeholder left in the template for a key the local file does not give is refused, naming the key', () => {
    const local = siteValues();
    delete local.audience;
    const { dir, base } = site(placeholders(), local);
    expect(problem(dir, base)).toContain('"audience"');
    expect(problem(dir, base)).toContain('placeholder');
  });

  it('refuses a placeholder written into the local file', () => {
    const { dir, base } = site(testAuthConfig(idp), { clientId: `${PLACEHOLDER_MARKER}: your client` });
    expect(problem(dir, base)).toContain('"clientId"');
  });

  it('refuses a setting Studio does not know in either file, naming the file', () => {
    const inTemplate = site({ ...testAuthConfig(idp), turnOffLogin: true }, siteValues());
    expect(problem(inTemplate.dir, inTemplate.base)).toMatch(/auth\.json.*turnOffLogin/);
    const inLocal = site(testAuthConfig(idp), { turnOffLogin: true });
    expect(problem(inLocal.dir, inLocal.base)).toMatch(/auth\.local\.json.*turnOffLogin/);
    const lowercaseCousin = site(testAuthConfig(idp), { Issuer: 'https://x.example.test' });
    expect(problem(lowercaseCousin.dir, lowercaseCousin.base)).toContain('Issuer');
  });

  it('refuses a local file that is not JSON or not an object, and a template that is missing; a missing local file is fine', () => {
    const broken = site(testAuthConfig(idp), '{ nope');
    expect(problem(broken.dir, broken.base)).toContain('auth.local.json');
    expect(problem(broken.dir, broken.base)).toContain('not valid JSON');
    const list = site(testAuthConfig(idp), '[]');
    expect(problem(list.dir, list.base)).toContain('must be a JSON object');
    const none = site(testAuthConfig(idp));
    expect(() => loadAuthConfig(none.dir, none.base)).not.toThrow();
    fs.rmSync(none.base);
    expect(problem(none.dir, none.base)).toContain('was not found');
  });

  it('does not let a value of the wrong kind in the local file through, and a null certificate file means this computer\'s own list', () => {
    const bad = site(testAuthConfig(idp), { maxSessions: 'many' });
    expect(problem(bad.dir, bad.base)).toContain('maxSessions');
    const own = site(placeholders(), siteValues());
    expect(loadAuthConfig(own.dir, own.base).caFile).toBeNull();
  });

  it('tells the installer which file to create, and which address to register, when sign-in is not set up', () => {
    const { dir, base } = site(placeholders());
    const auth = buildAuth({ repoRoot: dir, studio: { host: '127.0.0.1', port: TEST_PORTS.studio }, pageUrl: 'http://127.0.0.1', loginUrl: '/x', configFile: base });
    expect(auth).toBeInstanceOf(NotSetUpAuth);
    const info = auth.setupInfo();
    // The callback path is not a placeholder, so the exact address is known even before the site values are filled in.
    expect(info.redirectUri).toBe(`http://127.0.0.1:${TEST_PORTS.studio}${testAuthConfig(idp).callbackPath}`);
    expect(info.clientId).toBeNull();
    expect(info.issuerHost).toBeNull();
  });
});
