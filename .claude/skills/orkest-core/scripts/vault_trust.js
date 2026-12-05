#!/usr/bin/env node
'use strict';
/**
 * Offline check of the central vault's signature on a production approval (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md).
 *
 * With the shared vault, Studio has an administrator sign a production approval in the vault's transit key (apps/studio/server/src/openbao/approval-signature.ts) and
 * exports the key's PUBLIC half into a file beside Studio's own public key (`vault-approval-keys.json`). The file is signed with Studio's approval key, so it cannot be
 * edited, and it holds public values only. This module reads that file and checks a vault signature without any network call and without any secret.
 *
 * States of the verification file:
 *   absent   no file: this computer uses no central vault (local mode), nothing here changes.
 *   invalid  a file that is malformed or whose Studio signature does not hold: fail closed (nothing production-class is accepted).
 *   central  a valid file: `productionStages` need the vault's signature, and `keys` are the vault key versions that can be checked.
 *
 *   node vault_trust.js status                                                   prints absent | invalid | central; exit 0, 1 for invalid
 *   node vault_trust.js verify-operation --project P --op OP --binding SHA --by NAME [--max-age SECONDS]
 *       exit 0 when `<project>/.agents/vault-approvals.jsonl` holds a vault-signed approval of exactly that operation (stage OP, the version being a timestamp in
 *       seconds that is not older than max-age), 3 when no central vault is in use (local mode), 1 otherwise.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signedChat = require('./signed_chat.js');

const FILE_NAME = 'vault-approval-keys.json';
const SIGNATURES_NAME = 'vault-approvals.jsonl';
const PATHS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'configuration', 'paths.json'), 'utf-8'));
// The prefix that turns a raw 32-byte Ed25519 public key into the SPKI DER form Node reads.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
// One spelling only: the key version has no leading zero (the same pattern the verification file's key versions use), so one signature cannot be written two ways.
const SIGNATURE = /^vault:v([1-9]\d{0,8}):([A-Za-z0-9+/]+={0,2})$/;

/** Beside Studio's public key (the fixed system folder inside the protected environment wins, see signed_chat.js keyFileFor). */
const verificationFile = () => path.join(path.dirname(signedChat.publicKeyFile()), FILE_NAME);

/** The exact text Studio signs for the file. Sorted, JSON array: a field can never move a boundary. */
const fileText = (productionStages, keys, exportedAt) => JSON.stringify([
  'orkest-vault-keys-v1', 'central', [...productionStages].sort(), Object.keys(keys).sort().map((k) => [k, keys[k]]), exportedAt,
]);

/** The same text Studio's signApproval signs in the vault (approval-signature.ts approvalPayload): fixed field order. */
const approvalPayload = (f) => JSON.stringify({ slug: f.slug, stage: f.stage, version: f.version, by: f.by, sha256: f.sha256 });

function keyObject(rawBase64) {
  const raw = Buffer.from(rawBase64, 'base64');
  if (raw.length !== 32) throw new Error('not a 32 byte Ed25519 key');
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** @returns {{ state: 'absent'|'invalid'|'central', reason?: string, productionStages?: Set<string>, keys?: Map<number, crypto.KeyObject> }} */
function load() {
  const file = verificationFile();
  let text;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return e && e.code === 'ENOENT' ? { state: 'absent' } : { state: 'invalid', reason: 'the vault verification file cannot be read' }; }
  try {
    const f = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
    if (!f || f.schema !== 1 || f.mode !== 'central' || typeof f.exportedAt !== 'string' || typeof f.sig !== 'string' || !f.keys || typeof f.keys !== 'object' || Array.isArray(f.keys)) return { state: 'invalid', reason: 'the vault verification file is malformed' };
    if (!Array.isArray(f.productionStages) || f.productionStages.some((s) => typeof s !== 'string' || !s)) return { state: 'invalid', reason: 'the vault verification file is malformed' };
    const pub = crypto.createPublicKey(fs.readFileSync(signedChat.publicKeyFile(), 'utf-8'));
    if (!crypto.verify(null, Buffer.from(fileText(f.productionStages, f.keys, f.exportedAt)), pub, Buffer.from(f.sig, 'base64'))) return { state: 'invalid', reason: "the vault verification file does not carry Studio's signature" };
    const keys = new Map();
    for (const [version, raw] of Object.entries(f.keys)) {
      if (!/^[1-9]\d{0,8}$/.test(version) || typeof raw !== 'string') return { state: 'invalid', reason: 'the vault verification file holds a key that is not valid' };
      keys.set(Number(version), keyObject(raw));
    }
    if (keys.size === 0) return { state: 'invalid', reason: 'the vault verification file holds no key' };
    return { state: 'central', productionStages: new Set(f.productionStages), keys };
  } catch { return { state: 'invalid', reason: 'the vault verification file could not be checked' }; }
}

/** True when `signature` is the vault's signature of exactly these facts, checked offline with the exported public key of the version the signature names. false on any error. */
function verifyApproval(trust, facts, signature) {
  try {
    if (!trust || trust.state !== 'central' || typeof signature !== 'string') return false;
    const m = SIGNATURE.exec(signature);
    if (!m) return false;
    const key = trust.keys.get(Number(m[1]));
    if (!key) return false;
    return crypto.verify(null, Buffer.from(approvalPayload(facts)), key, Buffer.from(m[2], 'base64'));
  } catch { return false; }
}

const signaturesFile = (projectDir) => path.join(projectDir, PATHS.stateDir, SIGNATURES_NAME);

/**
 * A production OPERATION (a production data migration, a cluster deployment) is approved as stage `op` with `binding` (a hash of exactly what is approved, computed by the tool
 * that runs it) in the field `sha256`, and the version is the time of approval in seconds, so a signature goes stale. Studio writes the record after the vault signed it.
 * @returns {{ ok: boolean, local?: boolean, reason?: string }}
 */
function verifyOperation(projectDir, { op, binding, by, maxAgeSeconds, now = Date.now() }) {
  const trust = load();
  if (trust.state === 'absent') return { ok: false, local: true, reason: 'no central vault is in use' };
  if (trust.state === 'invalid') return { ok: false, reason: trust.reason };
  let lines;
  try { lines = fs.readFileSync(signaturesFile(projectDir), 'utf-8').split(/\r?\n/); } catch { return { ok: false, reason: `no vault signature is kept for ${op}` }; }
  const slug = path.basename(path.resolve(projectDir));
  let stale = false;
  for (const line of lines.reverse()) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.stage !== op || r.sha256 !== binding || r.slug !== slug || typeof r.by !== 'string' || !r.by || (by && r.by !== by)) continue;
    if (!Number.isSafeInteger(r.version) || !verifyApproval(trust, { slug, stage: op, version: r.version, by: r.by, sha256: r.sha256 }, r.signature)) continue;
    // A timestamp in the future cannot be a real approval (the agent cannot make a signature, but a clock skew of a minute is allowed).
    const ageMs = now - r.version * 1000;
    if (ageMs < -60000 || ageMs > maxAgeSeconds * 1000) { stale = true; continue; }
    return { ok: true };
  }
  return { ok: false, reason: stale ? `the vault signature for ${op} is too old (or dated in the future)` : `no valid vault signature for exactly this ${op}` };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  try {
    if (argv[0] === 'status') {
      const t = load();
      console.log(t.state);
      if (t.reason) console.error(t.reason);
      process.exit(t.state === 'invalid' ? 1 : 0);
    }
    if (argv[0] === 'verify-operation') {
      const project = get('--project'); const op = get('--op'); const binding = get('--binding'); const by = get('--by');
      const maxAge = Number(get('--max-age') || 86400);
      if (!project || !op || !binding || !Number.isFinite(maxAge) || maxAge <= 0) { console.error('verify-operation needs --project --op --binding [--by] [--max-age]'); process.exit(1); }
      const r = verifyOperation(project, { op, binding, by, maxAgeSeconds: maxAge });
      if (r.ok) process.exit(0);
      console.error(r.reason || 'refused');
      process.exit(r.local ? 3 : 1);
    }
  } catch (e) { console.error(String(e && e.message || e)); process.exit(1); }
  console.error('usage: vault_trust.js status | verify-operation --project P --op OP --binding SHA [--by NAME] [--max-age SECONDS]');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { load, verifyApproval, verifyOperation, approvalPayload, fileText, verificationFile, signaturesFile, keyObject, FILE_NAME, SIGNATURES_NAME, ED25519_SPKI_PREFIX };
