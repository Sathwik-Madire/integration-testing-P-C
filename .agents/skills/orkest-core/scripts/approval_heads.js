#!/usr/bin/env node
'use strict';
/**
 * The register of approval heads (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md, section 4).
 *
 * For every project and stage it holds the NEWEST approval Studio recorded: its version, sequence number, file hash and the hash of its signature. The file sits beside Studio's
 * public key (the folder the agent's tools cannot write) and is signed with Studio's key, so it cannot be edited, only read. The engine reads it to refuse an older genuine approval
 * that an agent set back in the project's state (resurrection), a sequence number used twice, and a removed newer approval. It holds names, numbers and hashes: no secret.
 *
 *   absent   no file: nothing was recorded yet (or this computer has no Studio).
 *   invalid  malformed, or its signature does not hold: fail closed.
 *   ok       a valid file: `heads` maps "<project folder>/<stage>" to { version, seq, sha256, sigHash }.
 *
 * It is written only by `engine.js approve`, which holds Studio's private key (given by Studio to that one child process), under a lock file and by an atomic rename.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signedChat = require('./signed_chat.js');

const FILE_NAME = 'approval-heads.json';
const LOCK_NAME = 'approval-heads.lock';
const LOCK_WAIT_MS = 10000;
const LOCK_STALE_MS = 30000;

const registerFile = () => path.join(path.dirname(signedChat.publicKeyFile()), FILE_NAME);
const lockFile = () => path.join(path.dirname(signedChat.publicKeyFile()), LOCK_NAME);
const sha256Hex = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const keyOf = (slug, stage) => `${slug}/${stage}`;

/** The signed text: sorted rows in a JSON array, so no field can move a boundary. */
const textOf = (heads) => JSON.stringify(['orkest-approval-heads-v1', Object.keys(heads).sort().map((k) => [k, heads[k].version, heads[k].seq, heads[k].sha256, heads[k].sigHash])]);

const validHead = (h) => !!h && typeof h === 'object' && Number.isSafeInteger(h.version) && h.version > 0 && Number.isSafeInteger(h.seq) && h.seq > 0
  && typeof h.sha256 === 'string' && typeof h.sigHash === 'string';

/** @returns {{ state: 'absent'|'invalid'|'ok', reason?: string, heads?: Map<string, {version:number, seq:number, sha256:string, sigHash:string}> }} */
function load() {
  let text;
  try { text = fs.readFileSync(registerFile(), 'utf-8'); } catch (e) { return e && e.code === 'ENOENT' ? { state: 'absent' } : { state: 'invalid', reason: 'the file cannot be read' }; }
  try {
    const f = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
    if (!f || f.schema !== 1 || typeof f.sig !== 'string' || !f.heads || typeof f.heads !== 'object' || Array.isArray(f.heads)) return { state: 'invalid', reason: 'the file is malformed' };
    for (const h of Object.values(f.heads)) if (!validHead(h)) return { state: 'invalid', reason: 'the file holds an entry that is not valid' };
    const pub = crypto.createPublicKey(fs.readFileSync(signedChat.publicKeyFile(), 'utf-8'));
    if (!crypto.verify(null, Buffer.from(textOf(f.heads)), pub, Buffer.from(f.sig, 'base64'))) return { state: 'invalid', reason: "the file does not carry Studio's signature" };
    return { state: 'ok', heads: new Map(Object.entries(f.heads)) };
  } catch { return { state: 'invalid', reason: 'the file could not be checked' }; }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Runs `fn` while holding the lock; a lock older than LOCK_STALE_MS (a crashed writer) is taken over. Throws a plain sentence when the lock cannot be had. */
function withLock(fn) {
  const lock = lockFile();
  const end = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx'); break; } catch (e) {
      if (!e || e.code !== 'EEXIST') throw new Error("Studio's folder cannot be written, so the approval cannot be registered");
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; } } catch { /* the holder just finished */ }
      if (Date.now() > end) throw new Error("Studio's register of approvals is busy, so the approval cannot be registered; try again");
      sleep(40);
    }
  }
  try { return fn(); } finally { try { fs.closeSync(fd); } catch { /* ignore */ } try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ } }
}

/**
 * Records `head` as the newest approval of project folder `slug` and `stage`, signed with `privateKey` (a KeyObject). A register that exists but cannot be trusted is never
 * overwritten: the approval is refused until the owner removes the file. Throws a plain sentence on any problem.
 */
function record({ slug, stage, version, seq, sha256, sigHash, privateKey }) {
  const head = { version, seq, sha256, sigHash };
  if (!validHead(head)) throw new Error('the approval cannot be registered: its numbers are not valid');
  withLock(() => {
    const cur = load();
    if (cur.state === 'invalid') throw new Error(`Studio's register of approvals cannot be trusted (${cur.reason}), so nothing was approved. Remove ${registerFile()} and approve again in Studio`);
    const heads = cur.state === 'ok' ? Object.fromEntries(cur.heads) : {};
    const old = heads[keyOf(slug, stage)];
    if (old && old.seq >= seq) throw new Error('the approval cannot be registered: a newer one is already recorded');
    heads[keyOf(slug, stage)] = head;
    const sig = crypto.sign(null, Buffer.from(textOf(heads)), privateKey).toString('base64');
    const file = registerFile();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, heads, sig }, null, 2) + '\n', { mode: 0o644 });
    fs.renameSync(tmp, file);
  });
}

module.exports = { load, record, registerFile, sha256Hex, keyOf, textOf, FILE_NAME };
