#!/usr/bin/env node
'use strict';
/**
 * The only way out of the agent's protected environment: a small HTTPS proxy that connects to a named list of hosts and nothing else.
 *
 *   node egress-proxy.js [--config /etc/orkest-egress.json] [--port 3128]
 *
 * The firewall (lockdown.js) makes this the agent user's only route out, so the agent reaches its own model service and the package registries, and an
 * injected instruction cannot send files or tokens to any other address. It runs as a different user from the agent. Three rules:
 *  - only CONNECT to port 443 of a listed host, the target written exactly host:443 (a leading dot in the list means the host and everything below it);
 *  - the address a name resolves to must not be private, loopback or link-local, so a listed name cannot be pointed at this computer's own services;
 *  - every refusal is written to the log, so a host that is missing from the list shows up as a line to read. The log is capped in size and in line length
 *    (a sandbox that spams refusals must not fill the disk), the number of open connections is capped, and a connection that stays idle is closed.
 */
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const http = require('http');

const CRLF = String.fromCharCode(13, 10);

/** True when `host` is on the list: an exact name, or `.name` for the name and every host below it. */
function isAllowed(host, hosts) {
  const h = String(host).toLowerCase().replace(/[.]$/, '');
  return hosts.some((entry) => {
    const e = String(entry).toLowerCase();
    return e.startsWith('.') ? h === e.slice(1) || h.endsWith(e) : h === e;
  });
}

const TARGET = /^(\[[0-9A-Fa-f:.]+\]|[^\s:/@#?\u0000-\u001f\u007f]+):([0-9]+)$/;

/** The host of a CONNECT target written exactly `host:443` (a bracketed IPv6 literal is allowed), or null: no other spelling of the port, no missing port, no second host smuggled in. */
function parseTarget(target) {
  const m = TARGET.exec(String(target));
  return m && m[2] === '443' ? { host: m[1], port: 443 } : null;
}

/** A logger that cuts every line, replaces control characters, and stops (with one notice) after `maxBytes`. */
function makeLog(write, { maxBytes, maxLine }) {
  let used = 0;
  let stopped = false;
  return (message) => {
    if (stopped) return;
    let line = String(message).replace(/[\u0000-\u001f\u007f]/g, '?');
    if (line.length > maxLine) line = `${line.slice(0, maxLine)}...`;
    if (used + line.length + 1 > maxBytes) { stopped = true; write(`log limit of ${maxBytes} bytes reached; later lines are not written until the sandbox restarts`); return; }
    used += line.length + 1;
    write(line);
  };
}

/** True for an address this proxy must never connect to. */
function isPrivate(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (/^fe[89abcdef]/.test(v)) return true; // link-local (fe80::/10) and the old site-local range (fec0::/10)
    if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('ff')) return true; // unique local and multicast
    if (v.startsWith('64:ff9b:') || v.startsWith('2002:') || v.startsWith('2001:db8:') || v.startsWith('2001:0db8:')) return true; // NAT64 and 6to4 carry an IPv4 address, plus the documentation range
    if (v.startsWith('::ffff:')) return isPrivate(v.slice(7)); // an IPv4 address written the IPv6 way
    return false;
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n))) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
    || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function start({ hosts, port = 3128, log = () => {}, lookup = dns.lookup, maxConnections, idleSeconds }) {
  const idleMs = idleSeconds ? idleSeconds * 1000 : 0;
  const refuse = (socket, why, target) => {
    log(`DENIED ${target} (${why})`);
    socket.end(`HTTP/1.1 403 Forbidden${CRLF}Content-Length: 0${CRLF}${CRLF}`);
  };
  const server = http.createServer((req, res) => {
    // A plain HTTP request through the proxy is never allowed: everything goes over HTTPS.
    log(`DENIED ${req.url} (plain http)`);
    res.writeHead(403, { 'Content-Length': 0 });
    res.end();
  });
  if (maxConnections) server.maxConnections = maxConnections;
  if (idleMs) server.setTimeout(idleMs);
  server.on('connect', (req, socket, head) => {
    const target = String(req.url || '');
    const parsed = parseTarget(target);
    if (!parsed) return refuse(socket, /:[0-9]+$/.test(target) ? 'port' : 'malformed target', target);
    const host = parsed.host;
    if (!isAllowed(host, hosts)) return refuse(socket, 'host not on the list', target);
    lookup(host, { all: true }, (error, addresses) => {
      if (error || !addresses || addresses.length === 0) return refuse(socket, 'no address', target);
      const usable = addresses.filter((a) => !isPrivate(a.address));
      if (usable.length === 0) return refuse(socket, 'resolves to a private address', target);
      const upstream = net.connect({ host: usable[0].address, port: 443 }, () => {
        socket.write(`HTTP/1.1 200 Connection Established${CRLF}${CRLF}`);
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      if (idleMs) {
        socket.setTimeout(idleMs, () => socket.destroy());
        upstream.setTimeout(idleMs, () => upstream.destroy());
      }
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
    });
  });
  server.on('clientError', (_e, socket) => socket.destroy());
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (f, d) => { const i = a.indexOf(f); return i < 0 ? d : a[i + 1]; };
  const file = get('--config', '/etc/orkest-egress.json');
  const conf = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const limits = conf.limits || {};
  for (const k of ['maxConnections', 'idleSeconds', 'logMaxBytes', 'logMaxLine']) if (!Number.isInteger(limits[k]) || limits[k] <= 0) throw new Error(`${file}: limits.${k} must be a whole number above 0`);
  const log = makeLog((m) => console.error(`${new Date().toISOString()} ${m}`), { maxBytes: limits.logMaxBytes, maxLine: limits.logMaxLine });
  start({ hosts: conf.hosts || [], port: Number(get('--port', conf.port || 3128)), log, maxConnections: limits.maxConnections, idleSeconds: limits.idleSeconds });
}

module.exports = { isAllowed, isPrivate, parseTarget, makeLog, start };
