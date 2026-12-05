const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildScript } = require('./provision.js');

const list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json'), 'utf-8'));

test('builds a script only from the allow-list', () => {
  const s = buildScript(['java:21', 'maven', 'node:22'], list);
  assert.match(s, /openjdk-21-jdk-headless/);
  assert.match(s, /sha256sum -c/);
});

test('refuses a tool, a version or a package that is not allowed', () => {
  assert.throws(() => buildScript(['nmap'], list), /not on the allow-list/);
  assert.throws(() => buildScript(['java:8'], list), /not allowed/);
  assert.throws(() => buildScript(['node:18'], list), /not allowed/);
  assert.throws(() => buildScript(['maven:3'], list), /takes no version/);
  assert.throws(() => buildScript(['java:21; rm -rf /'], list), /not allowed|not on the allow-list/);
});

test('no entry installs a package named with shell characters', () => {
  for (const [name, t] of Object.entries(list.tools)) {
    for (const p of [].concat(t.package ?? [], Object.values(t.versions ?? {}))) assert.match(p, /^[A-Za-z0-9@._\/-]+$/, name);
  }
});

// ---- uv: a pinned release, verified by its SHA-256 and installed by root (not pipx, which left a copy the agent user owns and could replace) ----

test('uv is installed from the pinned release: checksum verified, owned by root, in /usr/local/bin, never through pipx or a piped shell', () => {
  const s = buildScript(['uv'], list);
  const t = list.tools.uv;
  assert.ok(s.includes(t.url), 'the pinned artifact address');
  assert.ok(s.includes(`${t.sha256}  `), 'the pinned digest is what the download is checked against');
  assert.match(s, /sha256sum -c -/);
  assert.match(s, /install -m 0755 -o root -g root .* \/usr\/local\/bin\//);
  assert.ok(!/pipx|su - agent/.test(s), 'no copy that the agent user owns');
  assert.ok(!/\|\s*(ba)?sh\b/.test(s), 'nothing is piped into a shell');
  assert.ok(s.indexOf('sha256sum -c') < s.indexOf('tar -xzf'), 'the archive is verified before it is unpacked');
});

test('a release entry must be https from the tool\'s own release page with a 64-digit digest, or it is refused', () => {
  const entry = (patch) => ({ tools: { uv: { ...list.tools.uv, ...patch } } });
  assert.throws(() => buildScript(['uv'], entry({ sha256: 'abc' })), /sha256/);
  assert.throws(() => buildScript(['uv'], entry({ sha256: 'z'.repeat(64) })), /sha256/);
  assert.throws(() => buildScript(['uv'], entry({ url: 'http://github.com/astral-sh/uv/releases/download/0.13.10/uv-x86_64-unknown-linux-gnu.tar.gz' })), /address/);
  assert.throws(() => buildScript(['uv'], entry({ url: 'https://evil.example/uv.tar.gz' })), /address/);
  assert.throws(() => buildScript(['uv'], entry({ url: `${list.tools.uv.url}; rm -rf /` })), /address/);
  assert.throws(() => buildScript(['uv'], entry({ version: '1.0; id' })), /version/);
  assert.throws(() => buildScript(['uv:1'], list), /takes no version/);
});

test('nothing in the allow-list installs through pipx any more', () => {
  for (const [name, t] of Object.entries(list.tools)) {
    assert.notEqual(t.kind, 'pipx', name);
    assert.ok(![].concat(t.package ?? []).includes('pipx'), `${name} does not pull in pipx`);
  }
});

// ---- found by attack: the Node archive was unpacked as root but kept the archive's user id 1000, which is the agent user inside the sandbox ----

test('the Node archive is unpacked as root-owned files, so the agent user owns nothing under /usr/local', () => {
  const s = buildScript(['node:22'], list);
  assert.match(s, /tar -xJf .* -C \/usr\/local .*--no-same-owner/);
});
