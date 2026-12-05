// The configuration of the shared vault: the tracked placeholders are refused, the local file is merged key by key, unknown and dangerous keys are refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CentralConfigError, loadVaultSettings } from '../src/openbao/central-config.js';

const TRACKED = path.resolve(__dirname, '..', '..', '..', '..', 'configuration', 'openbao.json');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** A configuration folder with the real tracked file (optionally changed) and, when given, a local file's text. */
function folder(local?: string, change: (tracked: Record<string, unknown>) => void = () => undefined): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-vault-config-'));
  dirs.push(dir);
  const tracked = JSON.parse(fs.readFileSync(TRACKED, 'utf-8')) as Record<string, unknown>;
  change(tracked);
  fs.writeFileSync(path.join(dir, 'openbao.json'), JSON.stringify(tracked));
  if (local !== undefined) fs.writeFileSync(path.join(dir, 'openbao.local.json'), local);
  return dir;
}
const REAL = { mode: 'central', central: { address: 'https://vault.test:9765', caFile: 'configuration/trust/vault-ca.pem', jwtMount: 'jwt', transitMount: 'transit', approvalKey: 'approvals', roles: { admin: 'role-a', developer: 'role-d' } } };

describe('shared vault configuration', () => {
  it('the tracked file means the local store and holds only placeholders for the shared one', () => {
    expect(loadVaultSettings({ configDir: folder() })).toEqual({ mode: 'local' });
    const tracked = JSON.parse(fs.readFileSync(TRACKED, 'utf-8')) as { central: Record<string, unknown> };
    const texts = JSON.stringify([tracked.central.address, tracked.central.caFile, tracked.central.jwtMount, tracked.central.transitMount, tracked.central.approvalKey, tracked.central.roles]);
    expect(texts).not.toMatch(/https?:\/\/[a-z0-9]/i);
    expect(texts.match(/<[^>]+>/g)?.length).toBe(7);
  });

  it('refuses the placeholders while the mode is central, naming the key', () => {
    const dir = folder(JSON.stringify({ mode: 'central' }));
    expect(() => loadVaultSettings({ configDir: dir })).toThrow(/is still a placeholder/);
  });

  it('merges the local file key by key; a half-set roles object is still refused', () => {
    const half = { ...REAL, central: { ...REAL.central, roles: { admin: 'role-a' } } };
    expect(() => loadVaultSettings({ configDir: folder(JSON.stringify(half)) })).toThrow(/roles\.developer/);
    const settings = loadVaultSettings({ configDir: folder(JSON.stringify(REAL)) });
    expect(settings.mode).toBe('central');
    if (settings.mode !== 'central') return;
    expect(settings.central).toMatchObject({ address: 'https://vault.test:9765', jwtMount: 'jwt', roles: { admin: 'role-a', developer: 'role-d' }, mount: 'orkest-ai', sharedName: 'shared' });
    expect(path.isAbsolute(settings.central.caFile)).toBe(true);
    expect(settings.central.requestTimeoutMs).toBeGreaterThan(0);
  });

  it('the local file can switch back to the local store without setting anything else', () => {
    expect(loadVaultSettings({ configDir: folder(JSON.stringify({ mode: 'local' }), (t) => { t.mode = 'central'; }) })).toEqual({ mode: 'local' });
  });

  it('refuses unknown keys at every level of the local file', () => {
    for (const bad of [{ other: 1 }, { central: { nope: 1 } }, { central: { roles: { root: 'x' } } }, { mount: 'elsewhere' }]) {
      expect(() => loadVaultSettings({ configDir: folder(JSON.stringify({ ...REAL, ...bad, central: { ...REAL.central, ...((bad as { central?: object }).central ?? {}) } })) })).toThrow(CentralConfigError);
    }
  });

  it('refuses an unknown key in the tracked central section too', () => {
    expect(() => loadVaultSettings({ configDir: folder(undefined, (t) => { (t.central as Record<string, unknown>).extra = 1; }) })).toThrow(/central\.extra/);
  });

  it('refuses __proto__, constructor and prototype keys anywhere, and pollutes nothing', () => {
    for (const text of ['{"__proto__":{"polluted":1}}', '{"mode":"local","central":{"__proto__":{"polluted":1}}}', '{"central":{"roles":{"constructor":{"x":1}}}}', '{"central":{"prototype":1}}']) {
      expect(() => loadVaultSettings({ configDir: folder(text) })).toThrow(CentralConfigError);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('an unreadable local file is an error, not a fall back to the placeholders', () => {
    const dir = folder();
    fs.mkdirSync(path.join(dir, 'openbao.local.json'));
    expect(() => loadVaultSettings({ configDir: dir })).toThrow(/Cannot read .*openbao\.local\.json/);
    expect(() => loadVaultSettings({ configDir: folder('{ not json') })).toThrow(/not valid JSON/);
    expect(() => loadVaultSettings({ configDir: folder('[1]') })).toThrow(/one JSON object/);
  });

  it('refuses addresses that are not a plain https origin', () => {
    for (const address of ['http://vault.test:9765', 'https://user:pw@vault.test:9765', 'https://vault.test:9765/v1', 'https://vault.test:9765/?a=1', 'vault.test', '']) {
      expect(() => loadVaultSettings({ configDir: folder(JSON.stringify({ ...REAL, central: { ...REAL.central, address } })) })).toThrow(CentralConfigError);
    }
  });

  it('refuses names that could change a request path, numbers that are not whole, and an unknown mode', () => {
    expect(() => loadVaultSettings({ configDir: folder(JSON.stringify({ ...REAL, central: { ...REAL.central, jwtMount: '../sys' } })) })).toThrow(/jwtMount/);
    expect(() => loadVaultSettings({ configDir: folder(JSON.stringify({ ...REAL, central: { ...REAL.central, requestTimeoutMs: 1.5 } })) })).toThrow(/requestTimeoutMs/);
    expect(() => loadVaultSettings({ configDir: folder(JSON.stringify({ mode: 'both' })) })).toThrow(/"local" or "central"/);
  });

  it('a tracked file that cannot be read is an error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-vault-config-'));
    dirs.push(dir);
    expect(() => loadVaultSettings({ configDir: dir })).toThrow(/Cannot read/);
  });
});
