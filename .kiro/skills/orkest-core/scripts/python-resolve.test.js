'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { candidates, resolvePython } = require('./python-resolve.js');

const ok = (v = '3 13 5\n') => ({ status: 0, stdout: v });
const stub = { status: 9009, stdout: '', stderr: 'Python was not found; run without arguments to install from the Microsoft Store' };

test('order is ORKEST_PYTHON, .venv, py -3, python3, python on Windows', () => {
  const list = candidates({ repoRoot: 'R', env: { ORKEST_PYTHON: 'X' }, platform: 'win32' });
  assert.deepStrictEqual(list.map((c) => c.label), ['ORKEST_PYTHON', 'the .venv folder', 'py -3', 'python3', 'python']);
  assert.deepStrictEqual(list[2].args, ['-3']);
});

test('no py launcher and a bin/ venv outside Windows', () => {
  const list = candidates({ repoRoot: 'R', env: {}, platform: 'linux' });
  assert.deepStrictEqual(list.map((c) => c.label), ['the .venv folder', 'python3', 'python']);
  assert.ok(list[0].file.endsWith(path.join('.venv', 'bin', 'python')));
});

test('the Windows Store stub (non-zero exit) is skipped', () => {
  const seen = [];
  const spawn = (file) => {
    seen.push(file);
    return file === 'python' ? stub : ok();
  };
  const found = resolvePython({ env: {}, platform: 'win32', spawn });
  assert.strictEqual(found.file, 'py');
  assert.deepStrictEqual(seen, ['py']);
  const none = resolvePython({ env: {}, platform: 'linux', spawn: () => stub });
  assert.strictEqual(none.file, null);
  assert.deepStrictEqual(none.tried, ['python3', 'python']);
});

test('Python 2 and garbage output are rejected', () => {
  assert.strictEqual(resolvePython({ env: {}, platform: 'linux', spawn: () => ok('2 7 18\n') }).file, null);
  assert.strictEqual(resolvePython({ env: {}, platform: 'linux', spawn: () => ok('hello') }).file, null);
  assert.strictEqual(resolvePython({ env: {}, platform: 'linux', spawn: () => ({ error: new Error('ENOENT') }) }).file, null);
});

test('ORKEST_PYTHON wins when it works and a missing .venv is skipped without running anything', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'py-resolve-'));
  try {
    const calls = [];
    const spawn = (file) => (calls.push(file), ok());
    const found = resolvePython({ repoRoot: dir, env: { ORKEST_PYTHON: 'my-python' }, platform: 'linux', spawn });
    assert.strictEqual(found.file, 'my-python');
    const second = resolvePython({ repoRoot: dir, env: {}, platform: 'linux', spawn });
    assert.strictEqual(second.file, 'python3');
    assert.ok(!calls.some((c) => c.includes('.venv')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing .venv python is preferred over the system one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'py-resolve-'));
  try {
    const venv = candidates({ repoRoot: dir, env: {}, platform: process.platform })[0].file;
    fs.mkdirSync(path.dirname(venv), { recursive: true });
    fs.writeFileSync(venv, '');
    const found = resolvePython({ repoRoot: dir, env: {}, spawn: () => ok('3 12 1\n') });
    assert.strictEqual(found.file, venv);
    assert.strictEqual(found.version, '3.12.1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
