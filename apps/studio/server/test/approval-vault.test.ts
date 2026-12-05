import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureApprovalKey } from '../src/approval-key.js';
import type { Vault, VaultOutcome, VaultPerson } from '../src/openbao/central-vault.js';
import { exportVaultKeys, VAULT_KEYS_FILE, vaultKeysText } from '../src/openbao/vault-keys-export.js';

/**
 * Studio exports the vault's public key for the engine (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section 5).
 * The engine's own loader (.claude/skills/orkest-core/scripts/vault_trust.js) is the judge here: whatever Studio writes must be accepted by it, and nothing it should refuse may be.
 */
const require_ = createRequire(import.meta.url);
const vaultTrust = require_('../../../../.claude/skills/orkest-core/scripts/vault_trust.js') as { load(): { state: string; reason?: string; productionStages?: Set<string>; keys?: Map<number, unknown> } };

const ADMIN: VaultPerson = { id: 'sub-boss', role: 'admin' };
const rawKey = (): string => crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const vaultWith = (result: VaultOutcome<Record<number, string>> | (() => VaultOutcome<Record<number, string>>)): Vault =>
  ({ mode: 'central', publicKeys: async () => (typeof result === 'function' ? result() : result) }) as unknown as Vault;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-vault-export-'));
  ensureApprovalKey(dir);
  vi.stubEnv('ORKEST_STUDIO_HOME', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const file = (): string => path.join(dir, VAULT_KEYS_FILE);

describe('the exported vault key file', () => {
  it("is accepted by the engine's loader, with the production stages and every key version", async () => {
    const k1 = rawKey();
    expect(await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1 } }), ADMIN, dir, ['release', 'deploy'])).toBeNull();
    const trust = vaultTrust.load();
    expect(trust.state).toBe('central');
    expect([...trust.productionStages!].sort()).toEqual(['deploy', 'release']);
    expect([...trust.keys!.keys()]).toEqual([1]);
    // The text Studio signs is the one the engine rebuilds (a changed text would make the engine call the file invalid).
    expect(vaultKeysText(['b', 'a'], { 2: 'x', 10: 'y' }, 't')).toBe(JSON.stringify(['orkest-vault-keys-v1', 'central', ['a', 'b'], [['10', 'y'], ['2', 'x']], 't']));
  });

  it('is left alone when nothing changed, and written again when a key version or the production stages change', async () => {
    const k1 = rawKey();
    const k2 = rawKey();
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1 } }), ADMIN, dir, ['release']);
    const first = fs.readFileSync(file(), 'utf-8');
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1 } }), ADMIN, dir, ['release']);
    expect(fs.readFileSync(file(), 'utf-8')).toBe(first);
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1, 2: k2 } }), ADMIN, dir, ['release']);
    expect([...vaultTrust.load().keys!.keys()]).toEqual([1, 2]);
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1, 2: k2 } }), ADMIN, dir, ['release', 'deploy']);
    expect([...vaultTrust.load().productionStages!].sort()).toEqual(['deploy', 'release']);
  });

  it('is rewritten when the file on disk was edited or replaced (its signature no longer holds)', async () => {
    const k1 = rawKey();
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1 } }), ADMIN, dir, ['release']);
    const edited = JSON.parse(fs.readFileSync(file(), 'utf-8')) as { productionStages: string[] };
    edited.productionStages = [];
    fs.writeFileSync(file(), JSON.stringify(edited));
    expect(vaultTrust.load().state).toBe('invalid');
    expect(await exportVaultKeys(vaultWith({ ok: true, value: { 1: k1 } }), ADMIN, dir, ['release'])).toBeNull();
    expect(vaultTrust.load().state).toBe('central');
    expect([...vaultTrust.load().productionStages!]).toEqual(['release']);
  });

  it('is not written, and the reason is plain, when the vault cannot answer, has no such call, or Studio has no key', async () => {
    const refused = await exportVaultKeys(vaultWith({ ok: false, state: 'locked', message: 'The shared vault is sealed.' }), ADMIN, dir, ['release']);
    expect(refused).toBe('The shared vault is sealed.');
    expect(fs.existsSync(file())).toBe(false);
    const noCall = await exportVaultKeys({ mode: 'local' } as unknown as Vault, ADMIN, dir, ['release']);
    expect(noCall).toMatch(/could not give its public key/);
    expect(fs.existsSync(file())).toBe(false);
    fs.rmSync(path.join(dir, 'approval-key.pem'));
    const noKey = await exportVaultKeys(vaultWith({ ok: true, value: { 1: rawKey() } }), ADMIN, dir, ['release']);
    expect(noKey).toMatch(/approval key is not ready/);
    expect(fs.existsSync(file())).toBe(false);
  });

  it("is signed by Studio's key only: a file signed by another key is not accepted by the engine", async () => {
    await exportVaultKeys(vaultWith({ ok: true, value: { 1: rawKey() } }), ADMIN, dir, ['release']);
    const body = JSON.parse(fs.readFileSync(file(), 'utf-8')) as { productionStages: string[]; keys: Record<string, string>; exportedAt: string; sig: string };
    const other = crypto.generateKeyPairSync('ed25519').privateKey;
    body.sig = crypto.sign(null, Buffer.from(vaultKeysText(body.productionStages, body.keys, body.exportedAt)), other).toString('base64');
    fs.writeFileSync(file(), JSON.stringify(body));
    expect(vaultTrust.load().state).toBe('invalid');
  });
});
