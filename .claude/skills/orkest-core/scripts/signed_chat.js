#!/usr/bin/env node
'use strict';
/**
 * Checks that words the person is said to have typed really are in a message Studio signed, and that a project is under Studio's attestation.
 *
 * Studio signs each message the person typed (apps/studio/server/src/hub.ts) with the same Ed25519 key it signs approvals with, over the JSON array
 * `["orkest-chat-v2", <project>, <number>, <text>]` (JSON, so a "|" or a quote inside a name or a message can never move a boundary), and keeps the public half
 * beside it. The planning interview and the engine use this to refuse an answer whose quote is not inside such a message: an agent can write any text into a
 * file, but it cannot make Studio's signature.
 *
 * Studio also signs one ATTESTATION per project (`<project>/.agents/studio-attestation.json`): from the time it names, every approval needs Studio's signature.
 * The state file is written by the agent, so it is never what decides whether signatures are required. The attestation also names the project's ENGINE (the
 * state file's `engine` selects the model folders and the stage list, so it must not be editable by the agent): the engine refuses a state that names another one.
 *
 *   node signed_chat.js status                                       exit 0 when Studio's key is in place (signed mode), 3 when it is not
 *   node signed_chat.js verify --chat FILE --slug SLUG --quote TEXT  exit 0 and print the message number when a signed message holds the quote
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// A fixed system key (installed root-owned inside the protected environment, see .claude/skills/orkest-core/scripts/sandbox/ensure.js) wins over the environment: an agent
// that sets ORKEST_STUDIO_HOME can then neither switch signed mode off nor swap in its own key. Only where no system key exists does the variable apply.
const SYSTEM_KEY = '/etc/orkest-studio/approval-key.pub.pem';
const KEY_NAME = 'approval-key.pub.pem';
const ARCHIVE_NAME = '.studio-chat-archive.jsonl';
const ATTESTATION_NAME = 'studio-attestation.json';
const PATHS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'configuration', 'paths.json'), 'utf-8'));

/**
 * Which public key file counts. Pure, so a test can try a system key without touching /etc.
 *
 * LIMIT (read this before trusting signed approvals): the system key is root-owned only inside the protected environment (WSL or a container, see
 * .claude/skills/orkest-core/scripts/sandbox/ensure.js). Where the agent runs directly on the person's computer (for example Windows without the protected environment) no such key
 * exists, so ORKEST_STUDIO_HOME, which the agent can set, still selects the key folder. Signed approvals are verified only inside the protected environment;
 * Studio refuses unprotected runs unless the person allows them in Settings (local development only).
 */
function keyFileFor({ systemKey, env, home }) {
  if (systemKey && fs.existsSync(systemKey)) return systemKey;
  return path.join(env.ORKEST_STUDIO_HOME || home, KEY_NAME);
}
const publicKeyFile = () => keyFileFor({ systemKey: process.platform === 'win32' ? null : SYSTEM_KEY, env: process.env, home: path.join(os.homedir(), '.orkest-studio') });

/** True once Studio has published its key: from then on a person's words count only when Studio signed them. */
const signedMode = () => fs.existsSync(publicKeyFile());

const chatText = (slug, seq, text) => JSON.stringify(['orkest-chat-v2', slug, seq, text]);
const attestationText = (slug, signedFrom, engine) => JSON.stringify(['orkest-attest-v3', slug, signedFrom, engine]);
const attestationFile = (projectDir) => path.join(projectDir, PATHS.stateDir, ATTESTATION_NAME);

/**
 * The project's attestation, checked against Studio's public key and the project FOLDER's name.
 * @returns {{ ok: boolean, signedFrom?: string, engine?: string, reason?: string }} There is no list of grandfathered approvals: every approval needs Studio's signature.
 */
function verifyAttestation(projectDir) {
  let att;
  try { att = JSON.parse(stripBom(fs.readFileSync(attestationFile(projectDir), 'utf-8'))); } catch { return { ok: false, reason: 'no attestation' }; }
  if (!att || att.schema !== 1 || typeof att.slug !== 'string' || typeof att.signedFrom !== 'string' || typeof att.engine !== 'string' || !att.engine || typeof att.sig !== 'string') return { ok: false, reason: 'attestation is malformed' };
  if (att.slug !== path.basename(path.resolve(projectDir))) return { ok: false, reason: 'attestation belongs to another project' };
  try {
    const pub = crypto.createPublicKey(fs.readFileSync(publicKeyFile(), 'utf-8'));
    if (!crypto.verify(null, Buffer.from(attestationText(att.slug, att.signedFrom, att.engine)), pub, Buffer.from(att.sig, 'base64'))) return { ok: false, reason: 'attestation signature is not valid' };
  } catch { return { ok: false, reason: 'attestation could not be verified' }; }
  return { ok: true, signedFrom: att.signedFrom, engine: att.engine };
}

/** Unicode-normalised (NFKC), lower case, letters and digits only, single spaces: the same way the interview compares a quote with a message. */
// Only a string is a quote: any other value (an object whose toString is not a function, an array, a number) counts as empty, so it gets the plain "the quote is empty" refusal instead of a crash.
const squash = (s) => (typeof s === 'string' ? s : '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/ +/g, ' ');

const MIN_WORDS = 3;

/**
 * A quote counts only when it equals the WHOLE message, or one WHOLE SENTENCE of it of at least three words. A fragment can flip a meaning
 * ("use single sign on" inside "Please do not use single sign on"), so a piece of a sentence proves nothing. `message` is the original text: the sentences
 * are cut at . ! ? and line ends BEFORE squashing.
 */
function quoteInMessage(wanted, message) {
  if (!wanted) return false;
  if (squash(message) === wanted) return true;
  return wanted.split(' ').length >= MIN_WORDS && String(message || '').split(/[.!?\r\n]+/).some((s) => squash(s) === wanted);
}

const stripBom = (s) => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

function readLines(file) {
  try { return stripBom(fs.readFileSync(file, 'utf-8')).split('\n'); } catch (e) { return { error: e }; }
}

/**
 * @returns {{ ok: boolean, seq?: number, reason?: string }} ok when some message the person typed carries Studio's signature and holds the quote.
 * Reads the chat log and, beside it, the archive of signed messages that "clear the chat" moved out of the log.
 */
function verifyQuote({ chatFile, slug, quote, excludeSeqs = [] }) {
  const wanted = squash(quote);
  if (!wanted) return { ok: false, reason: 'the quote is empty' };
  let pub;
  try { pub = crypto.createPublicKey(fs.readFileSync(publicKeyFile(), 'utf-8')); } catch { return { ok: false, reason: "Studio's key could not be read, so nothing can be verified" }; }
  const main = readLines(chatFile);
  if (!Array.isArray(main)) return { ok: false, reason: `the chat log could not be read (${main.error.code || 'error'})` };
  const archive = readLines(path.join(path.dirname(chatFile), ARCHIVE_NAME));
  const lines = Array.isArray(archive) ? [...main, ...archive] : main;
  const excluded = new Set((excludeSeqs || []).map(Number).filter(Number.isSafeInteger));
  let sawUnsigned = false;
  let firstValidSeq = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const ev = item && item.event;
    if (!ev || ev.type !== 'message' || ev.role !== 'user' || typeof ev.text !== 'string') continue;
    if (!quoteInMessage(wanted, ev.text)) continue;
    if (typeof item.sig !== 'string') { sawUnsigned = true; continue; }
    if (!Number.isSafeInteger(item.seq) || item.seq < 1) continue;
    let valid = false;
    try { valid = crypto.verify(null, Buffer.from(chatText(slug, item.seq, ev.text)), pub, Buffer.from(item.sig, 'base64')); } catch { valid = false; }
    if (valid) {
      if (!excluded.has(item.seq)) return { ok: true, seq: item.seq };
      if (firstValidSeq === null) firstValidSeq = item.seq;
    }
  }
  if (firstValidSeq !== null) return { ok: true, seq: firstValidSeq };
  return { ok: false, reason: sawUnsigned ? 'the words appear only in a message Studio did not sign' : 'the words were not found in a message the person typed (a quote must be a whole message, or a whole sentence of at least three words)' };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  if (argv[0] === 'status') process.exit(signedMode() ? 0 : 3);
  if (argv[0] === 'verify') {
    if (!signedMode()) { console.error("Studio's key is not in place, so signed messages are not required."); process.exit(3); }
    const rawExcl = get('--exclude-seqs');
    const excludeSeqs = rawExcl ? rawExcl.split(',').map((s) => Number(s.trim())).filter(Number.isSafeInteger) : [];
    const r = verifyQuote({ chatFile: get('--chat'), slug: get('--slug'), quote: get('--quote'), excludeSeqs });
    if (r.ok) { console.log(JSON.stringify({ ok: true, seq: r.seq })); process.exit(0); }
    console.error(r.reason);
    process.exit(1);
  }
  console.error('usage: signed_chat.js status | verify --chat FILE --slug SLUG --quote TEXT');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { verifyQuote, verifyAttestation, signedMode, chatText, attestationText, attestationFile, squash, readLines, publicKeyFile, keyFileFor, quoteInMessage, SYSTEM_KEY, ARCHIVE_NAME, ATTESTATION_NAME };
