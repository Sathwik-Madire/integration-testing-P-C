const { test } = require('node:test');
const assert = require('node:assert/strict');
const { wantedTools } = require('./ensure.js');

test('a project with no engine yet gets only the base tools', () => {
  assert.deepEqual(wantedTools(null, null, 'codex'), ['git', 'python', 'node:22', 'uv', 'iptables', 'seccomp', 'codex-cli']);  // uv: the Python step of ensure.js runs it; iptables: the lockdown's firewall needs it; seccomp: the confinement wrapper needs it
});

test('a project asks for its engine tools and the chosen agent, once each', () => {
  const t = wantedTools('camunda', '8.9', 'codex');
  for (const want of ['java:21', 'maven', 'node:22', 'camunda-8-run', 'codex-cli']) assert.ok(t.includes(want), want);
  assert.equal(new Set(t).size, t.length);
  assert.ok(!wantedTools('kogito', null, 'someone-else').some((x) => x.endsWith('-cli')), 'an agent with no sandbox program adds nothing');
});

test("Studio's public key is installed as root at the fixed system path, over stdin, and the marker follows the key", () => {
  const { publicKeyInstall } = require('./ensure.js');
  const { SYSTEM_KEY } = require('../signed_chat.js');
  const pem = require('crypto').generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  const a = publicKeyInstall(pem);
  assert.ok(a.script.includes(`cat > ${SYSTEM_KEY} <<'ORKESTKEY'`), 'a quoted heredoc writes the key, not a path from /mnt');
  assert.ok(a.script.includes(`chown root:root /etc/orkest-studio ${SYSTEM_KEY}`));
  assert.ok(a.script.includes(`chmod 644 ${SYSTEM_KEY}`));
  assert.ok(a.script.includes(pem.trim()));
  assert.match(a.marker, /^public-key-[0-9a-f]{12}$/);
  assert.ok(a.script.includes(`echo ${a.marker} >> /etc/orkest-sandbox`));
  const other = publicKeyInstall(require('crypto').generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }));
  assert.notEqual(other.marker, a.marker, 'a new key is written again');
  assert.throws(() => publicKeyInstall(`${pem}\nORKESTKEY\nrm -rf /`), /not a PEM public key/);
  assert.throws(() => publicKeyInstall('hello'), /not a PEM public key/);
});

test('a tool pinned to a release is recorded with its version, so a new pin is installed again on a sandbox that has the old one', () => {
  const { markerOf } = require('./ensure.js');
  const list = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json'), 'utf-8'));
  assert.equal(markerOf('uv'), `uv@${list.tools.uv.version}`);
  assert.equal(markerOf('git'), 'git');
  assert.equal(markerOf('node:22'), 'node:22');
  assert.equal(markerOf('java:21'), 'java:21');
});

test('the launcher limits processes and open files, drops the desktop variables, waits for the ready flag and only then runs the agent', () => {
  const { launcherScript } = require('./ensure.js');
  const s = launcherScript({ prog: '/home/agent/.npm-global/bin/claude', proxyPort: 3128, limits: { maxProcesses: 8192, maxOpenFiles: 65536 } });
  const lines = s.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.equal(lines[0], '#!/bin/bash', 'bash, not dash: dash has no `ulimit -u`, so the process cap was silently never applied');
  assert.ok(at(/^ulimit -u 8192 \|\| /) >= 0 && at(/^ulimit -n 65536 \|\| /) >= 0, 'a limit that cannot be set stops the launcher instead of being skipped');
  assert.ok(at(/^unset .*DISPLAY.*WAYLAND_DISPLAY.*PULSE_SERVER/) >= 0);
  assert.ok(at(/orkest-mounts-ready/) >= 0 && at(/^exec \/usr\/local\/sbin\/orkest-confine \/home\/agent/) > at(/orkest-mounts-ready/), 'the agent starts only through the confinement wrapper, after the ready flag');
  assert.ok(at(/^ulimit -u/) < at(/^exec /));
  assert.throws(() => launcherScript({ prog: '/x', proxyPort: 3128, limits: { maxProcesses: 'lots', maxOpenFiles: 1 } }), /whole number/);
});


test('the confinement wrapper refuses vsock and io_uring for the whole agent process tree, and fails closed without its library', () => {
  const { confineScript } = require('./confine.js');
  const s = confineScript();
  assert.match(s, /^#!\/usr\/bin\/python3/);
  assert.match(s, /import seccomp/);
  assert.match(s, /except ImportError/);
  assert.match(s, /sys\.exit\(1\)/, 'no library, no agent: it never runs the program unconfined');
  assert.match(s, /AF_VSOCK = 40/);
  assert.match(s, /for call in \("socket", "socketpair"\):/, 'both ways of creating a socket');
  assert.match(s, /add_rule\(seccomp\.ERRNO\(errno\.EAFNOSUPPORT\), call, seccomp\.Arg\(0, seccomp\.EQ, AF_VSOCK\)\)/, 'only the vsock family is refused, with an error the program can read');
  for (const call of ['io_uring_setup', 'io_uring_enter', 'io_uring_register']) assert.ok(s.includes(`"${call}"`), call);
  assert.match(s, /\.load\(\)/);
  assert.ok(s.indexOf('.load()') < s.indexOf('os.execv'), 'the filter is loaded before the program is started');
  assert.ok(!/add_arch/.test(s), 'other CPU modes are not allowed: the library kills a process that uses one');
});
