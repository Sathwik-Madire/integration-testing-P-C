import fs from 'node:fs';
import path from 'node:path';
import { signWithApprovalKey, verifyWithApprovalKey } from '../approval-key.js';
import { CENTRAL_TEXT, type Vault, type VaultPerson } from './central-vault.js';

/**
 * The vault's public key, exported for the engine (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section 5).
 *
 * `engine.js` checks a production approval's vault signature OFFLINE (.claude/skills/orkest-core/scripts/vault_trust.js): it has no network and no vault login. So Studio writes the public half of
 * every version of the vault's approval key into `vault-approval-keys.json` beside its own public key, together with the stages that are production steps, and signs the file
 * with its approval key, so it cannot be edited. The file holds public values only. It is rewritten only when the vault's keys or the production stages changed.
 */
export const VAULT_KEYS_FILE = 'vault-approval-keys.json';

/** The exact text Studio signs; the same array .claude/skills/orkest-core/scripts/vault_trust.js `fileText` builds (sorted, so no field can move a boundary). */
export const vaultKeysText = (stages: readonly string[], keys: Record<string, string>, exportedAt: string): string =>
  JSON.stringify(['orkest-vault-keys-v1', 'central', [...stages].sort(), Object.keys(keys).sort().map((k) => [k, keys[k]]), exportedAt]);

interface KeysFile { schema: 1; mode: 'central'; productionStages: string[]; keys: Record<string, string>; exportedAt: string; sig: string }

const sameSet = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const sameKeys = (a: Record<string, string>, b: Record<string, string>): boolean => JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]])) === JSON.stringify(Object.keys(b).sort().map((k) => [k, b[k]]));

/**
 * Makes sure the file holds the vault's current keys and production stages. Returns null when it does, or the plain reason it could not be made (the approval is then not recorded).
 * `person` must be able to read the key (both roles can; policies in deploy/openbao/policies).
 */
export async function exportVaultKeys(vault: Vault, person: VaultPerson, studioDir: string, productionStages: readonly string[]): Promise<string | null> {
  if (!vault.publicKeys) return "The shared vault could not give its public key, so the engine could not check the vault's signature.";
  const got = await vault.publicKeys(person);
  if (!got.ok) return got.message || CENTRAL_TEXT[got.state];
  const keys: Record<string, string> = {};
  for (const [version, raw] of Object.entries(got.value)) keys[String(version)] = raw;
  const file = path.join(studioDir, VAULT_KEYS_FILE);
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<KeysFile>;
    if (current.schema === 1 && current.mode === 'central' && Array.isArray(current.productionStages) && current.keys && typeof current.sig === 'string' && typeof current.exportedAt === 'string'
      && sameSet(current.productionStages, productionStages) && sameKeys(current.keys, keys) && verifyWithApprovalKey(studioDir, vaultKeysText(current.productionStages, current.keys, current.exportedAt), current.sig)) return null;
  } catch { /* none yet, or one that cannot be used: it is written again */ }
  const exportedAt = new Date().toISOString();
  const sig = signWithApprovalKey(studioDir, vaultKeysText(productionStages, keys, exportedAt));
  if (!sig) return "Studio's own approval key is not ready, so the vault's public key could not be exported.";
  const body: KeysFile = { schema: 1, mode: 'central', productionStages: [...productionStages].sort(), keys, exportedAt, sig };
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch {
    return "Studio's folder cannot be written, so the vault's public key could not be exported.";
  }
  return null;
}
