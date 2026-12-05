const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { isAllowed, isPrivate, start } = require('./egress-proxy.js');

test('a host is allowed only by exact name, or by a leading dot for the name and everything below it', () => {
  const hosts = ['registry.npmjs.org', '.anthropic.com'];
  assert.ok(isAllowed('registry.npmjs.org', hosts));
  assert.ok(isAllowed('api.anthropic.com', hosts));
  assert.ok(isAllowed('anthropic.com', hosts));
  assert.ok(isAllowed('REGISTRY.NPMJS.ORG.', hosts));
  for (const no of ['evil.example', 'registry.npmjs.org.evil.example', 'notanthropic.com', 'evil-anthropic.com', 'x.registry.npmjs.org']) assert.ok(!isAllowed(no, hosts), no);
});

test('private, loopback, link-local and metadata addresses are never connected to', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['104.16.0.1', '172.32.0.1', '8.8.8.8', '2606:4700::1']) assert.ok(!isPrivate(ip), ip);
});

function connect(port, target) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let data = '';
    s.on('data', (d) => { data += d; if (data.includes('\r\n\r\n')) { s.destroy(); resolve(data.split('\r\n')[0]); } });
    s.on('close', () => resolve(data.split('\r\n')[0] || 'closed'));
    s.on('error', () => resolve('error'));
  });
}

test('the proxy refuses what is not on the list, other ports, plain HTTP and names that resolve to this computer', async () => {
  const lines = [];
  // A fake upstream on this computer: the name "listed.example" resolves to a public-looking address in one case and to loopback in the other.
  const lookup = (host, _o, cb) => cb(null, [{ address: host === 'private.example' ? '127.0.0.1' : '93.184.216.34', family: 4 }]);
  const server = await start({ hosts: ['listed.example', 'private.example'], port: 0, log: (m) => lines.push(m), lookup });
  const port = server.address().port;
  try {
    assert.match(await connect(port, 'other.example:443'), /403/);
    assert.match(await connect(port, 'listed.example:80'), /403/);
    assert.match(await connect(port, 'private.example:443'), /403/);
    assert.ok(lines.some((l) => l.includes('other.example') && l.includes('host not on the list')));
    assert.ok(lines.some((l) => l.includes('private.example') && l.includes('private address')));
    assert.ok(lines.some((l) => l.includes('listed.example:80') && l.includes('port')));
    const plain = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET http://listed.example/ HTTP/1.1\r\nHost: listed.example\r\n\r\n'));
      let d = '';
      s.on('data', (x) => { d += x; s.destroy(); resolve(d.split('\r\n')[0]); });
      s.on('error', () => resolve('error'));
    });
    assert.match(plain, /403/);
  } finally {
    server.close();
  }
});

// ---- found by attack: loose port parsing, a log that grows without limit, no cap on connections, wider private ranges ----
const { parseTarget, makeLog } = require('./egress-proxy.js');

test('only host:443 is a valid target: no other spelling of the port, no missing port, nothing that smuggles a second host', () => {
  assert.deepEqual(parseTarget('registry.npmjs.org:443'), { host: 'registry.npmjs.org', port: 443 });
  assert.deepEqual(parseTarget('[2606:4700::1]:443'), { host: '[2606:4700::1]', port: 443 });
  for (const bad of ['registry.npmjs.org', 'registry.npmjs.org:0443', 'registry.npmjs.org:4.43e2', 'registry.npmjs.org:443 ', 'registry.npmjs.org:+443', 'registry.npmjs.org:0x1bb',
    'registry.npmjs.org:80', 'registry.npmjs.org:443:80', 'a.example:443@b.example:443', 'a.example@b.example:443', 'a.example/b:443', 'a.example#b:443', 'a.example?x:443',
    ':443', '', 'a b.example:443', 'a.example\t.b:443', 'a.example\u0000.b:443']) assert.equal(parseTarget(bad), null, JSON.stringify(bad));
});

test('more addresses a listed name must never lead to: NAT64, 6to4, site-local, multicast, documentation, mapped hex forms', () => {
  for (const ip of ['64:ff9b::7f00:1', '2002:7f00:1::', 'fec0::1', 'ff02::1', '2001:db8::1', '::ffff:7f00:1', '::ffff:10.0.0.1', '192.0.0.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '240.0.0.1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['104.16.0.1', '8.8.8.8', '2606:4700::1', '2a00:1450:4001::1']) assert.ok(!isPrivate(ip), ip);
});

test('the log is capped in size and in line length, and says once that it stopped', () => {
  const written = [];
  const log = makeLog((line) => written.push(line), { maxBytes: 600, maxLine: 40 });
  log(`DENIED ${'A'.repeat(500)}.evil.example:443 (host not on the list)`);
  assert.ok(written[0].length <= 40 + 12, `one line is cut: ${written[0].length}`);
  assert.ok(!/[\u0000-\u001f]/.test((() => { const w = []; makeLog((l) => w.push(l), { maxBytes: 600, maxLine: 80 })('DENIED a\u0000b\u001b[31mc\r\nFORGED LINE'); return w[0]; })()), 'control characters never reach the log');
  for (let i = 0; i < 5000; i += 1) log(`DENIED host${i}.example:443 (host not on the list)`);
  const total = written.reduce((n, l) => n + l.length + 1, 0);
  assert.ok(total <= 600 + 160, `the log stops growing: ${total} bytes`);
  assert.equal(written.filter((l) => /log limit/.test(l)).length, 1, 'one notice');
});

test('the proxy refuses more connections than its limit and times out idle ones', async () => {
  const server = await start({ hosts: ['listed.example'], port: 0, maxConnections: 2, idleSeconds: 7 });
  const port = server.address().port;
  const held = [];
  try {
    assert.equal(server.maxConnections, 2);
    assert.equal(server.timeout, 7000);
    for (let i = 0; i < 2; i += 1) held.push(await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => resolve(s)); }));
    const third = await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); let got = false; s.on('data', () => { got = true; }); s.on('close', () => resolve(got ? 'served' : 'dropped')); s.on('error', () => resolve('dropped')); setTimeout(() => { s.destroy(); resolve('kept-open'); }, 1500); });
    assert.equal(third, 'dropped');
  } finally { held.forEach((s) => s.destroy()); server.close(); }
});
