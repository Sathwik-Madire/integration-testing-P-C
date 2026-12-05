'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TOOL = path.join(__dirname, 'signed_records.js');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

/** A project folder named `shop`, with Studio's public key in a home folder (or none). */
function setup({ withKey = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signed-records-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  if (withKey) fs.writeFileSync(path.join(home, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const project = path.join(root, 'projects', 'shop');
  fs.mkdirSync(path.join(project, 'security'), { recursive: true });
  return { root, home, project };
}
const sign = (fields) => crypto.sign(null, Buffer.from(JSON.stringify(['orkest-triage-v1', ...fields])), privateKey).toString('base64');
const D = { rule: 'JW-04', file: 'a/B.java', line: 2, disposition: 'LIKELY-FALSE-POSITIVE', reason: 'reads our own files' };
const record = (over = {}, name = 'shop') => ({ ...D, decidedAt: '2026-11-28T10:00:00Z', sig: sign([name, D.rule, D.file, D.line, D.disposition, D.reason]), ...over });
const write = (project, records) => fs.writeFileSync(path.join(project, 'security', 'studio-decisions.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
const cli = (home, ...args) => spawnSync(process.execPath, [TOOL, ...args], { env: { ...process.env, ORKEST_STUDIO_HOME: home }, encoding: 'utf-8' });
const verify = (s, d = D) => cli(s.home, 'verify-triage', '--project', s.project, '--rule', d.rule, '--file', d.file, '--line', String(d.line), '--disposition', d.disposition, '--reason', d.reason).status;

test('a record Studio signed verifies; every change to it is refused', () => {
  const s = setup();
  write(s.project, [record()]);
  assert.strictEqual(verify(s), 0);
  assert.strictEqual(verify(s, { ...D, reason: 'edited' }), 1);
  assert.strictEqual(verify(s, { ...D, line: 3 }), 1);
  assert.strictEqual(verify(s, { ...D, disposition: 'NEEDS-HUMAN' }), 1);
});

test('a record signed for another project folder, an unsigned one and a garbled file are refused (fail closed)', () => {
  const s = setup();
  write(s.project, [record({}, 'other')]);
  assert.strictEqual(verify(s), 1);
  write(s.project, [record({ sig: '' })]);
  assert.strictEqual(verify(s), 1);
  fs.writeFileSync(path.join(s.project, 'security', 'studio-decisions.jsonl'), 'not json\n{"rule":\n');
  assert.strictEqual(verify(s), 1);
  fs.rmSync(path.join(s.project, 'security', 'studio-decisions.jsonl'));
  assert.strictEqual(verify(s), 1);
});

test('a signature from another key is refused', () => {
  const s = setup();
  const other = crypto.generateKeyPairSync('ed25519');
  const forged = crypto.sign(null, Buffer.from(JSON.stringify(['orkest-triage-v1', 'shop', D.rule, D.file, D.line, D.disposition, D.reason])), other.privateKey).toString('base64');
  write(s.project, [record({ sig: forged })]);
  assert.strictEqual(verify(s), 1);
});

test('without a Studio key verify-triage exits 3 and status says signatures are not required', () => {
  const s = setup({ withKey: false });
  write(s.project, [record()]);
  assert.strictEqual(verify(s), 3);
  assert.strictEqual(cli(s.home, 'status', '--project', s.project).status, 3);
});

test('status exits 0 once Studio has a key', () => {
  const s = setup();
  assert.strictEqual(cli(s.home, 'status', '--project', s.project).status, 0);
});

test('missing arguments are refused, not treated as a match', () => {
  const s = setup();
  write(s.project, [record()]);
  assert.strictEqual(cli(s.home, 'verify-triage', '--project', s.project).status, 1);
});

test('verifyRecord checks a JSON-array payload and fails closed on an unknown kind', () => {
  const s = setup();
  process.env.ORKEST_STUDIO_HOME = s.home;
  const { verifyRecord } = require('./signed_records.js');
  assert.strictEqual(verifyRecord('triage', ['shop', D.rule, D.file, D.line, D.disposition, D.reason], sign(['shop', D.rule, D.file, D.line, D.disposition, D.reason])), true);
  assert.strictEqual(verifyRecord('triage', ['shop', D.rule, D.file, D.line, D.disposition, 'x'], sign(['shop', D.rule, D.file, D.line, D.disposition, D.reason])), false);
  assert.strictEqual(verifyRecord('nothing', ['shop'], 'AAAA'), false);
  delete process.env.ORKEST_STUDIO_HOME;
});
