#!/usr/bin/env node
'use strict';
/**
 * Checks person decisions that Studio signed, kept as one JSON object per line in a project file (for the security review:
 * `<project>/security/studio-decisions.jsonl`). An agent can write any text into a file, but it cannot make Studio's signature.
 *
 * Same conventions as signed_chat.js: Ed25519, the signature is base64 over a JSON ARRAY (so a quote or a "|" inside a field can never move a boundary),
 * Studio's public key is at publicKeyFile(). The first element of the array names the kind and its version, the second is the project FOLDER's name, so a record
 * signed for one project is worthless in another.
 *
 *   triage: ["orkest-triage-v1", <project folder>, rule, file, line, disposition, reason]
 *   record: {"rule", "file", "line", "disposition", "reason", "decidedAt", "sig"}
 *
 *   node signed_records.js status --project P
 *       exit 0 when signatures are required for P (Studio's key is in place or P holds an attestation), 3 when they are not
 *   node signed_records.js verify-triage --project P --rule R --file F --line L --disposition D --reason X
 *       exit 0 when the file holds a Studio-signed record for exactly that decision, 3 when no Studio key exists, 1 otherwise (and on every error)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicKeyFile, attestationFile } = require('./signed_chat.js');

const DECISIONS_FOLDER = 'security';
const DECISIONS_FILE = 'studio-decisions.jsonl';
const KINDS = { triage: 'orkest-triage-v1' };

/** Signatures are required when Studio's key is in place or the project holds an attestation (the agent cannot remove either by editing the state file). */
const signedModeFor = (projectDir) => {
  try { return fs.existsSync(publicKeyFile()) || fs.existsSync(attestationFile(projectDir)); } catch { return true; }
};

/** The text Studio signs for one record of `kind`. `fields` start with the project FOLDER's name. */
const recordText = (kind, fields) => {
  if (!KINDS[kind]) throw new Error(`unknown record kind: ${kind}`);
  return JSON.stringify([KINDS[kind], ...fields]);
};

/**
 * @param {string} kind e.g. 'triage'
 * @param {unknown[]} fields the project FOLDER's name, then the values in the order above
 * @param {string} sig base64 Ed25519 signature
 * @returns {boolean} false on any error (fail closed)
 */
function verifyRecord(kind, fields, sig) {
  try {
    if (typeof sig !== 'string' || !sig) return false;
    const pub = crypto.createPublicKey(fs.readFileSync(publicKeyFile(), 'utf-8'));
    return crypto.verify(null, Buffer.from(recordText(kind, fields)), pub, Buffer.from(sig, 'base64'));
  } catch { return false; }
}

const decisionsFile = (projectDir) => path.join(projectDir, DECISIONS_FOLDER, DECISIONS_FILE);

/** True when a record in the project's decisions file matches this decision exactly and carries a valid Studio signature. */
function verifyTriage(projectDir, { rule, file, line, disposition, reason }) {
  let lines;
  try { lines = fs.readFileSync(decisionsFile(projectDir), 'utf-8').split(/\r?\n/); } catch { return false; }
  const project = path.basename(path.resolve(projectDir));
  const wantLine = Number(line);
  for (const text of lines) {
    if (!text.trim()) continue;
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    if (rec.rule !== rule || rec.file !== file || Number(rec.line) !== wantLine || rec.disposition !== disposition || rec.reason !== reason) continue;
    if (verifyRecord('triage', [project, rec.rule, rec.file, Number(rec.line), rec.disposition, rec.reason], rec.sig)) return true;
  }
  return false;
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  try {
    if (argv[0] === 'status') process.exit(signedModeFor(get('--project') || '.') ? 0 : 3);
    if (argv[0] === 'verify-triage') {
      if (!fs.existsSync(publicKeyFile())) { console.error("Studio's key is not in place, so no signed decision can be verified."); process.exit(3); }
      const need = ['--project', '--rule', '--file', '--line', '--disposition', '--reason'].map(get);
      if (need.some((v) => v === null || v === undefined)) { console.error('verify-triage needs --project --rule --file --line --disposition --reason'); process.exit(1); }
      const [projectDir, rule, file, line, disposition, reason] = need;
      process.exit(verifyTriage(projectDir, { rule, file, line, disposition, reason }) ? 0 : 1);
    }
  } catch (e) { console.error(String(e && e.message || e)); process.exit(1); }
  console.error('usage: signed_records.js status --project P | verify-triage --project P --rule R --file F --line L --disposition D --reason X');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { verifyRecord, verifyTriage, recordText, signedModeFor, decisionsFile, DECISIONS_FILE, KINDS };
