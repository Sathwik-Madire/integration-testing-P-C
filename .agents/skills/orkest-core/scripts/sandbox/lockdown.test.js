const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildScript, linuxPathOf } = require('./lockdown.js');
const raw = String.raw;

test('a Windows folder becomes the path Windows tools translate it to', () => {
  assert.equal(linuxPathOf(raw`U:\Camunda-Projects\Orkest-AI`), '/mnt/u/Camunda-Projects/Orkest-AI');
  assert.equal(linuxPathOf('c:/work/app/'), '/mnt/c/work/app');
});

test('refuses anything that is not a plain absolute drive folder', () => {
  for (const bad of [raw`relative\path`, raw`\\server\share`, raw`C:\a\..\b`, raw`C:\a'; rm -rf /; '`, raw`C:\a$(id)`]) assert.throws(() => linuxPathOf(bad), /absolute Windows folder/, bad);
});

test('the script turns the automatic mounts and Windows programs off and mounts one folder', () => {
  const s = buildScript({ mount: raw`U:\proj\app` });
  assert.match(s, /enabled=false/);
  assert.match(s, /\[interop\]/);
  assert.ok(s.includes(raw`mount -t drvfs 'U:\proj\app' '/mnt/u/proj/app'`));
  assert.match(s, /command=/);
  assert.throws(() => buildScript({ mount: raw`U:\proj`, user: 'a; id' }), /plain user name/);
});

test('read-only folders must be plain folders inside the shared one', () => {
  const { relOf } = require('./lockdown.js');
  assert.equal(relOf('U:/proj/app', 'tools'), 'tools');
  assert.equal(relOf('U:/proj/app', 'apps/studio'), 'apps/studio');
  assert.equal(relOf('U:/proj/app', 'U:/proj/app/.claude'), '.claude');
  for (const bad of ['../x', 'a/../b', 'tools; id', 'U:/other/tools', '$(id)']) assert.throws(() => relOf('U:/proj/app', bad), /not inside|not a plain/, bad);
});

test('with an expose list the folder is mounted out of reach and only the listed entries are shown', () => {
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: ['tools', 'AGENTS.md'], rw: ['projects'] } });
  assert.match(s, /mount -t drvfs .* '\/var\/lib\/orkest-share\/src'/);
  assert.match(s, /chmod 700 '\/var\/lib\/orkest-share'/);
  assert.match(s, /--bind '\/var\/lib\/orkest-share\/src\/projects' '\/mnt\/u\/proj\/app\/projects'/);
  assert.ok(!s.includes('$(dirname'), 'nothing that would run while the script is written');
  assert.ok(!/\.git\b|\.env|backups/.test(s), 'nothing else of the repository is named');
  assert.throws(() => buildScript({ mount: 'U:/proj/app', expose: { ro: ['../x'], rw: [] } }), /not a plain folder|not inside/);
});

test('with a network list the agent user can only reach the proxy and the listed local ports', () => {
  const network = { hosts: ['registry.npmjs.org'], port: 3128, loopbackPorts: ['4100', '8080:8099'], proxyCode: '// proxy' };
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: ['projects'] }, network });
  assert.match(s, /useradd -r -M -s \/usr\/sbin\/nologin egress/);
  assert.match(s, /"hosts":\["registry.npmjs.org"\]/);
  assert.match(s, /iptables -A ORKEST_AGENT -d 127.0.0.0\/8 -p tcp --dport 4100 -j ACCEPT/);
  assert.match(s, /iptables -A ORKEST_AGENT -d 127.0.0.0\/8 -p tcp --dport 8080:8099 -j ACCEPT/);
  assert.match(s, /ip6tables -A ORKEST_AGENT -j REJECT/);
  assert.ok(!/dport 8200/.test(s), 'the secret store port is never allowed');
  assert.ok(!buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: [] } }).includes('ORKEST_AGENT'), 'no network list, no firewall');
});

test('the firewall fails closed: no iptables, or a rule that does not apply, stops the boot script before the agent is let in', () => {
  const network = { hosts: ['registry.npmjs.org'], port: 3128, loopbackPorts: ['4100'], proxyCode: '// proxy' };
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: ['projects'] }, network });
  const lines = s.split(/\r?\n/);
  const ready = lines.findIndex((l) => l.startsWith('touch /run/orkest-mounts-ready'));
  const check = lines.findIndex((l) => /command -v iptables/.test(l) && /command -v ip6tables/.test(l) && /exit 1/.test(l));
  assert.ok(check >= 0 && check < ready, 'the script checks that both firewall programs exist, and stops, before it marks the sandbox ready');
  const rules = lines.filter((l) => /^(ip6?tables) (-F|-A|-C)/.test(l));
  assert.equal(rules.length, 10, 'both iptables and ip6tables: conntrack, proxy port, one local port, reject, hook');
  for (const l of rules) assert.match(l, /\|\| exit 1$/, `a failing rule must stop the script: ${l}`);
});

test('every list in the network configuration is plain host names and ports', () => {
  const c = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-network.json'), 'utf-8'));
  const hosts = [...c.common, ...Object.values(c.agents).flat()];
  for (const h of hosts) assert.match(h, /^[.]?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i, h);
  for (const p of c.loopbackPorts) assert.match(p, /^[0-9]{1,5}(:[0-9]{1,5})?$/, p);
  const covers = (p) => c.loopbackPorts.some((r) => { const [a, b] = r.split(':').map(Number); return p >= a && p <= (b ?? a); });
  assert.ok(!covers(8200), 'the secret store port is outside every allowed range');
});

test('at every boot, anything the agent user owns under /usr/local or /opt is handed back to root before the proxy starts and before the agent is let in', () => {
  const network = { hosts: ['registry.npmjs.org'], port: 3128, loopbackPorts: ['4100'], proxyCode: '// proxy' };
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: ['projects'] }, network });
  const lines = s.split(/\r?\n/);
  const repair = lines.findIndex((l) => /^find \/usr\/local \/opt -xdev/.test(l) && /chown -h root:root/.test(l));
  const proxy = lines.findIndex((l) => l.includes("exec /usr/local/bin/node /usr/local/sbin/orkest-egress.js"));
  const ready = lines.findIndex((l) => l.startsWith('touch /run/orkest-mounts-ready'));
  assert.ok(repair >= 0, 'the ownership repair is in the boot script');
  assert.ok(repair < proxy && repair < ready, 'it runs before the proxy (which starts with /usr/local/bin/node) and before the ready flag');
  assert.match(lines[repair], /-user \d+|-user \$UID_A|-user [0-9]+/, 'by the agent user id');
  assert.ok(lines.some((l) => /^chmod -R go-w \/usr\/local/.test(l)), 'and nothing under /usr/local is group or world writable');
});

test('the boot script switches Windows interop off, closes the WSL socket folder and detaches WSLg (screen, clipboard and audio sockets) before the agent is let in', () => {
  const network = { hosts: ['registry.npmjs.org'], port: 3128, loopbackPorts: ['4100'], proxyCode: '// proxy', limits: { maxConnections: 256, idleSeconds: 600, logMaxBytes: 5242880, logMaxLine: 160 } };
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: ['projects'] }, network });
  const lines = s.split(/\r?\n/);
  const at = (re) => lines.findIndex((l) => re.test(l));
  const ready = at(/^touch \/run\/orkest-mounts-ready/);
  for (const re of [/echo -1 > \/proc\/sys\/fs\/binfmt_misc\/WSLInterop/, /^chmod 700 \/run\/WSL/, /^umount -l \/tmp\/\.X11-unix/, /^umount -R -l \/mnt\/wslg/]) {
    const i = at(re);
    assert.ok(i >= 0 && i < ready, String(re));
  }
  const loop = lines.find((l) => /^setsid sh -c .*umount -R -l \/mnt\/wslg/.test(l));
  assert.ok(loop, 'a short watcher repeats it in case WSL mounts the desktop folders after the boot command');
  assert.ok(loop.includes('\\$n') && loop.includes('\\$((n+1))') && !/[^\\]\$n\b/.test(loop), 'its variables are escaped: the script is written through an unquoted heredoc');
});

test('the proxy configuration written into the sandbox carries the limits from configuration/sandbox-network.json', () => {
  const network = { hosts: ['registry.npmjs.org'], port: 3128, loopbackPorts: ['4100'], proxyCode: '// proxy', limits: { maxConnections: 256, idleSeconds: 600, logMaxBytes: 5242880, logMaxLine: 160 } };
  const s = buildScript({ mount: 'U:/proj/app', expose: { ro: [], rw: ['projects'] }, network });
  assert.match(s, /"limits":\{"maxConnections":256,"idleSeconds":600,"logMaxBytes":5242880,"logMaxLine":160\}/);
});

test('every limit in the network configuration is a plain whole number in a sensible range', () => {
  const c = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-network.json'), 'utf-8'));
  const ranges = { maxConnections: [1, 100000], idleSeconds: [1, 86400], logMaxBytes: [1024, 1073741824], logMaxLine: [40, 4096], maxProcesses: [64, 1000000], maxOpenFiles: [64, 10000000] };
  for (const [k, [lo, hi]] of Object.entries(ranges)) { assert.ok(Number.isInteger(c.limits[k]) && c.limits[k] >= lo && c.limits[k] <= hi, k); }
});
