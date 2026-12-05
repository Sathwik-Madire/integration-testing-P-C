import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { summarize } from './run-limited.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, 'run-limited.mjs');

test('summarize keeps every failure line (up to the cap) and the tail', () => {
  const lines = Array.from({ length: 300 }, (_, i) => (i === 10 ? 'FAILED test_a' : i === 20 ? 'AssertionError: x' : `ok ${i}`));
  const s = summarize(lines, 'log.txt', 1);
  assert.match(s, /FAILED test_a/);
  assert.match(s, /AssertionError: x/);
  assert.match(s, /ok 299/);
  assert.doesNotMatch(s, /ok 100\n/);
  assert.match(s, /exit code 1; full output: log.txt/);
});

test('the runner passes the exit code through and keeps the full log', () => {
  const ok = spawnSync(process.execPath, [runner, '--', `node -e "console.log('fine')"`], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /fine/);
  const bad = spawnSync(process.execPath, [runner, '--', `node -e "for(let i=0;i<500;i++)console.log('line '+i);console.error('FAILED boom');process.exit(3)"`], { encoding: 'utf8' });
  assert.equal(bad.status, 3);
  assert.match(bad.stdout, /FAILED boom/);
  assert.match(bad.stdout, /line 499/);
  const logPath = /full output: (.+?) ---/.exec(bad.stdout)[1];
  const full = fs.readFileSync(logPath, 'utf8');
  assert.match(full, /line 0\b/);
  assert.match(full, /line 250\b/);
  fs.rmSync(logPath);
});
