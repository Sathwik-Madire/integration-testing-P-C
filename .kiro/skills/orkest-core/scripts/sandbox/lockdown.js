#!/usr/bin/env node
'use strict';
/**
 * Closes a WSL distribution to everything except one shared folder.
 *
 *   node .claude/skills/orkest-core/scripts/sandbox/lockdown.js --target wsl:<distro> --mount <Windows folder> [--user agent] [--readonly tools,apps/studio,.claude,configuration] [--dry-run]
 *
 * By default WSL mounts every Windows drive, so a program inside can read the person's whole profile. This turns the automatic mounts off, turns off
 * running Windows programs from inside, makes `--user` the default user, and mounts only `--mount` at the same path Windows tools translate it to
 * (U:\a\b becomes /mnt/u/a/b), so a Studio run started in that folder still finds it. Nothing here is specific to one computer.
 */
const { spawnSync } = require('child_process');

/** `U:\a\b` -> `/mnt/u/a/b`. Refuses a path that is not an absolute drive path. */
function linuxPathOf(windowsPath) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath);
  if (!m || /\.\.|["'\n\0$`]/.test(windowsPath)) throw new Error(`'${windowsPath}' is not an absolute Windows folder path`);
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/').replace(/\/+$/, '')}`;
}

/** `rel` (a path inside `mount`, written relative like `tools` or absolute) as a plain relative path; refuses anything outside the shared folder. */
function relOf(mount, rel) {
  const B = String.fromCharCode(92);
  const norm = (p) => p.split(B).join('/').replace(/\/+$/, '');
  let r = norm(rel);
  if (/^[A-Za-z]:/.test(r)) {
    const base = norm(mount).toLowerCase();
    if (!r.toLowerCase().startsWith(`${base}/`)) throw new Error(`'${rel}' is not inside the shared folder`);
    r = r.slice(base.length + 1);
  }
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(r) || r.split('/').includes('..')) throw new Error(`'${rel}' is not a plain folder name inside the shared folder`);
  return r;
}

/**
 * With `expose` ({ ro: [...], rw: [...] }) the shared folder is mounted where the agent cannot go (a root-only folder) and only the listed entries are
 * bind-mounted into the visible path: `.git`, `.env`, backups and everything else not listed simply do not exist for the agent. Without it the whole folder is
 * mounted, as before.
 */
/** `/mnt/u/a/b` -> ['/mnt/u/a', '/mnt/u/a/b'] (everything below the drive's own folder). */
function ancestors(p) {
  const parts = p.split('/').filter(Boolean);
  return parts.slice(2).map((_, i) => `/${parts.slice(0, i + 3).join('/')}`);
}

function buildScript({ mount, user = 'agent', readonly = [], expose = null, network = null }) {
  if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(user)) throw new Error('--user must be a plain user name');
  const target = linuxPathOf(mount);
  const source = mount.replace(/\//g, String.fromCharCode(92)).replace(/\\+$/, '');
  const HIDDEN = '/var/lib/orkest-share';
  const mountLines = expose
    ? [
        `mkdir -p '${HIDDEN}/src' && chmod 700 '${HIDDEN}'`,
        `mount -t drvfs '${source}' '${HIDDEN}/src' -o metadata,uid=$UID_A,gid=$GID_A`,
        `mkdir -p '${target}'`,
        ...expose.rw.map((r) => { const rel = relOf(mount, r); return `mkdir -p '${HIDDEN}/src/${rel}' '${target}/${rel}' && mount --bind '${HIDDEN}/src/${rel}' '${target}/${rel}'`; }),
        ...expose.ro.map((r) => {
          const rel = relOf(mount, r);
          const dst = `'${target}/${rel}'`;
          return `if [ -d '${HIDDEN}/src/${rel}' ]; then mkdir -p ${dst} && mount --bind '${HIDDEN}/src/${rel}' ${dst} && mount -o remount,bind,ro ${dst}; elif [ -f '${HIDDEN}/src/${rel}' ]; then mkdir -p '${require('path').posix.dirname(`${target}/${rel}`)}' && : > ${dst} && mount --bind '${HIDDEN}/src/${rel}' ${dst} && mount -o remount,bind,ro ${dst}; fi`;
        }),
      ]
    : [
        `mkdir -p '${target}'`,
        `mount -t drvfs '${source}' '${target}' -o metadata,uid=$UID_A,gid=$GID_A`,
        ...readonly.map((r) => {
          const t = `${target}/${relOf(mount, r)}`;
          return `mkdir -p '${t}' && mount --bind '${t}' '${t}' && mount -o remount,bind,ro '${t}'`;
        }),
      ];
  // The agent's only way out is the allow-list proxy: it runs as another user, and the firewall refuses everything else the agent user sends.
  const netSetup = network
    ? [
        'id egress >/dev/null 2>&1 || useradd -r -M -s /usr/sbin/nologin egress',
        "cat > /etc/orkest-egress.json <<'EGRESSCONF'",
        JSON.stringify({ hosts: network.hosts, port: network.port, ...(network.limits ? { limits: network.limits } : {}) }),
        'EGRESSCONF',
        "cat > /usr/local/sbin/orkest-egress.js <<'EGRESSJS'",
        network.proxyCode,
        'EGRESSJS',
      ]
    : [];
  const netBoot = network
    ? [
        ': > /var/log/orkest-egress.log && chown egress /var/log/orkest-egress.log',
        "setsid su -s /bin/sh egress -c 'exec /usr/local/bin/node /usr/local/sbin/orkest-egress.js >> /var/log/orkest-egress.log 2>&1' < /dev/null > /dev/null 2>&1 &",
        // Fail closed: this script is plain sh, so a missing firewall program or a rule that does not apply must stop it here, before the "ready" flag below that
        // lets the agent start. (A firewall that silently did nothing once left the agent able to reach the internet directly, past the proxy.)
        "command -v iptables >/dev/null 2>&1 && command -v ip6tables >/dev/null 2>&1 || { echo 'orkest: the firewall program is missing, so the agent is not let in' >&2; exit 1; }",
        ...['iptables', 'ip6tables'].flatMap((t) => [
          `${t} -N ORKEST_AGENT 2>/dev/null; ${t} -F ORKEST_AGENT || exit 1`,
          `${t} -A ORKEST_AGENT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT || exit 1`,
          // By destination address, not by interface: in WSL's mirrored networking the loopback traffic does not leave through an interface called lo.
          ...[network.port, ...network.loopbackPorts].map((p) => `${t} -A ORKEST_AGENT -d ${t === 'iptables' ? '127.0.0.0/8' : '::1/128'} -p tcp --dport ${p} -j ACCEPT || exit 1`),
          `${t} -A ORKEST_AGENT -j REJECT || exit 1`,
          `${t} -C OUTPUT -m owner --uid-owner $UID_A -j ORKEST_AGENT 2>/dev/null || ${t} -A OUTPUT -m owner --uid-owner $UID_A -j ORKEST_AGENT || exit 1`,
        ]),
      ]
    : [];
  return [
    'set -euo pipefail',
    `UID_A=$(id -u ${user}); GID_A=$(id -g ${user})`,
    ...netSetup,
    // WSL recreates /mnt at every start and reads fstab before anything can add a folder there, so a boot command makes the folder and mounts it.
    "cat > /usr/local/sbin/orkest-mount.sh <<MOUNT",
    '#!/bin/sh',
    ...mountLines,
    // The folders that hold the mounts belong to root and cannot be written by the agent.
    ...ancestors(target).map((d) => `chown root:root '${d}' && chmod 755 '${d}'`),
    // Programs root (and the proxy's user) run live under /usr/local and /opt: whatever the agent user owns there is handed back to root at every boot, before the
    // proxy starts with /usr/local/bin/node and before the ready flag, and nothing there stays group or world writable. (Found by attack: the Node archive had left
    // /usr/local/bin/node and npm owned by the agent user, so the agent could have run its own code as the proxy's user, which the firewall rule does not restrict.)
    'find /usr/local /opt -xdev \\( -user $UID_A -o -group $GID_A \\) -exec chown -h root:root {} + 2>/dev/null || true',
    'chmod -R go-w /usr/local 2>/dev/null || true',
    // Defence in depth for what the attacks showed: wsl.conf already switches Windows interop off, but the kernel entry that hands a Windows program to it and the socket folder
    // were still there, and WSLg (the desktop bridge) left screen, clipboard and audio sockets owned by the agent user. Both are closed before the agent is let in; the short
    // watcher repeats the unmount in case WSL mounts the desktop folders after this boot command. (Written through an unquoted heredoc: the variables are escaped.)
    '[ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && echo -1 > /proc/sys/fs/binfmt_misc/WSLInterop 2>/dev/null || true',
    'chmod 700 /run/WSL 2>/dev/null || true',
    'umount -l /tmp/.X11-unix 2>/dev/null || true',
    'umount -R -l /mnt/wslg 2>/dev/null || true',
    "setsid sh -c 'n=0; while [ \\$n -lt 90 ]; do umount -l /tmp/.X11-unix 2>/dev/null; umount -R -l /mnt/wslg 2>/dev/null; n=\\$((n+1)); sleep 2; done' < /dev/null > /dev/null 2>&1 &",
    ...netBoot,
    // The agent is started only after this exists: WSL boots the distribution and runs this script at the same time.
    'touch /run/orkest-mounts-ready',
    'MOUNT',
    'chmod 755 /usr/local/sbin/orkest-mount.sh',
    "cat > /etc/wsl.conf <<'CONF'",
    '[user]',
    `default=${user}`,
    '[automount]',
    'enabled=false',
    'mountFsTab=false',
    '[interop]',
    'enabled=false',
    'appendWindowsPath=false',
    '[boot]',
    'command=/usr/local/sbin/orkest-mount.sh',
    'CONF',
    ': > /etc/fstab',
    "echo 'wsl.conf and the mount script written; restart the distribution to apply'",
    '',
  ].join('\n');
}

function exposeOf(argv) {
  if (argv.includes('--no-expose')) return null;
  const i = argv.indexOf('--expose');
  const file = i < 0 ? require('path').join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-mounts.json') : argv[i + 1];
  const c = JSON.parse(require('fs').readFileSync(file, 'utf-8'));
  return { ro: c.ro || [], rw: c.rw || [] };
}

/** The proxy's list for one agent, from configuration/sandbox-network.json; null with --no-network. */
function networkOf(argv) {
  if (argv.includes('--no-network')) return null;
  const fs = require('fs');
  const path = require('path');
  const i = argv.indexOf('--agent');
  const agent = i < 0 ? null : argv[i + 1];
  const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-network.json'), 'utf-8'));
  const hosts = [...(c.common || []), ...((agent && c.agents && c.agents[agent]) || [])];
  for (const h of hosts) if (!/^[.]?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(h)) throw new Error(`'${h}' is not a plain host name`);
  const ports = c.loopbackPorts || [];
  for (const p of ports) if (!/^[0-9]{1,5}(:[0-9]{1,5})?$/.test(p)) throw new Error(`'${p}' is not a port or a port range`);
  const limits = c.limits || {};
  for (const k of ['maxConnections', 'idleSeconds', 'logMaxBytes', 'logMaxLine', 'maxProcesses', 'maxOpenFiles']) {
    if (!Number.isInteger(limits[k]) || limits[k] <= 0) throw new Error(`limits.${k} in configuration/sandbox-network.json must be a whole number above 0`);
  }
  const { maxConnections, idleSeconds, logMaxBytes, logMaxLine } = limits;
  return { hosts, port: c.proxyPort || 3128, loopbackPorts: ports, limits: { maxConnections, idleSeconds, logMaxBytes, logMaxLine }, proxyCode: fs.readFileSync(path.join(__dirname, 'egress-proxy.js'), 'utf-8') };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  const target = get('--target') || '';
  const mount = get('--mount');
  if (!mount) { console.error('lockdown: --mount <Windows folder> is required'); process.exit(2); }
  let script;
  try { script = buildScript({ mount, user: get('--user') || 'agent', readonly: (get('--readonly') || '').split(',').filter(Boolean), expose: exposeOf(argv), network: networkOf(argv) }); } catch (e) { console.error(`lockdown: ${e.message}`); process.exit(2); }
  if (argv.includes('--dry-run')) { process.stdout.write(script); return; }
  const m = /^wsl:([\w.-]+)$/.exec(target);
  if (!m) { console.error('lockdown: --target must be wsl:<distro>'); process.exit(2); }
  const run = spawnSync('wsl.exe', ['-d', m[1], '-u', 'root', '--', 'bash', '-s'], { input: script, stdio: ['pipe', 'inherit', 'inherit'] });
  if (run.status === 0) spawnSync('wsl.exe', ['--terminate', m[1]], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildScript, linuxPathOf, relOf };
