import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from '../config.js';
import { CENTRAL_TEXT, type Signature, type Vault, type VaultOutcome, type VaultPerson } from './central-vault.js';

/**
 * Signing a production approval in the shared vault's transit key (central-vault.ts `sign` and `verify`). Not a route: the approval route (app.ts) calls it after
 * its own rules (an administrator, a production stage) have passed, so no request can reach the key without them. Only an administrator signs; both roles verify.
 */

export interface ApprovalFacts {
  slug: string;
  stage: string;
  version: number;
  /** The verified user name of the administrator approving. */
  by: string;
  /** The hash of the document that was approved, when the page sent it. */
  sha256: string | null;
}

/** The exact text that is signed and later checked: fixed field order, so the same facts always give the same text. */
export function approvalPayload(facts: ApprovalFacts): string {
  return JSON.stringify({ slug: facts.slug, stage: facts.stage, version: facts.version, by: facts.by, sha256: facts.sha256 });
}

const ADMIN_ONLY: VaultOutcome<Signature> = { ok: false, state: 'refused', message: 'Only an administrator can sign this.' };

/** Signs as an administrator. A developer is refused here, before the vault is asked; the vault refuses it too. */
export async function signApproval(vault: Vault, person: VaultPerson, facts: ApprovalFacts): Promise<VaultOutcome<Signature>> {
  if (person.role !== 'admin') return ADMIN_ONLY;
  return vault.sign(person, approvalPayload(facts));
}

/** Checks a signature for these facts. Either role may check. */
export async function verifyApproval(vault: Vault, person: VaultPerson, facts: ApprovalFacts, signature: string): Promise<VaultOutcome<{ valid: boolean }>> {
  return vault.verify(person, approvalPayload(facts), signature);
}

/** The plain sentence to show when the vault gave no signature. */
export const signFailureText = (outcome: Extract<VaultOutcome<unknown>, { ok: false }>): string => outcome.message || CENTRAL_TEXT[outcome.state];

/** The file beside a project's own records (in its state folder) that keeps the vault's signature of each production approval, one JSON line each. */
const SIGNATURES_FILE = 'vault-approvals.jsonl';
const signaturesPath = (projectDir: string): string => path.join(projectDir, LAYOUT.state, SIGNATURES_FILE);

export interface VaultApprovalRecord extends ApprovalFacts { signature: string; keyVersion: number | null; at: string }

/** Appends the vault's signature of a recorded production approval, with the key version. Never holds a token or a value. */
export function saveVaultSignature(projectDir: string, facts: ApprovalFacts, signature: string, keyVersion: number | null): void {
  const file = signaturesPath(projectDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record: VaultApprovalRecord = { ...facts, signature, keyVersion, at: new Date().toISOString() };
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf-8');
}

/** Every signature kept for the project; a line that cannot be read is skipped (and so can never count as a signature). */
export function readVaultSignatures(projectDir: string): VaultApprovalRecord[] {
  let text: string;
  try { text = fs.readFileSync(signaturesPath(projectDir), 'utf-8'); } catch { return []; }
  return text.split('\n').flatMap((line) => {
    try {
      const r = JSON.parse(line) as Partial<VaultApprovalRecord>;
      return typeof r.slug === 'string' && typeof r.stage === 'string' && typeof r.version === 'number' && typeof r.by === 'string' && typeof r.signature === 'string' ? [r as VaultApprovalRecord] : [];
    } catch { return []; }
  });
}

/**
 * Whether the vault's key signed exactly this stage and version of the project: the latest kept record for it is checked with the vault (either role may check).
 * "missing" when none is kept, so a gate can refuse a production step that has no signature.
 */
export async function checkKeptApproval(vault: Vault, person: VaultPerson, projectDir: string, stage: string, version: number): Promise<VaultOutcome<{ valid: boolean } | 'missing'>> {
  const found = readVaultSignatures(projectDir).filter((r) => r.stage === stage && r.version === version).at(-1);
  if (!found) return { ok: true, value: 'missing' };
  const { signature, keyVersion: _k, at: _a, ...facts } = found;
  return verifyApproval(vault, person, facts, signature);
}
