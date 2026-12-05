#!/usr/bin/env node
'use strict';
/**
 * Makes sure the agent's sandbox exists and holds what one project needs, doing only what is missing. Studio calls this when a project is created, so the person
 * sets nothing up by hand. Idempotent: a sandbox that already has the tools is left alone (a marker inside it records what was installed).
 *
 *   node .claude/skills/orkest-core/scripts/sandbox/ensure.js --distro orkest-agent --share <Windows folder> --engine camunda --version 8.9 --agent codex [--public-key <Studio's approval-key.pub.pem>] [--readonly tools,apps/studio,...]
 *
 * Steps: create the WSL distribution if it is missing, install the project's tools and the agent's program from the allow-list (provision.js), then close the
 * distribution to everything except the shared folder (lockdown.js). The agent's own sign-in is the one step it cannot do: that is the person's.
 */
const { spawnSync } = require('child_process');
const path = require('path');
const { toolsFor, BASE } = require('./plan.js');
const { linuxPathOf } = require('./lockdown.js');
const { confineScript } = require('./confine.js');
const { SYSTEM_KEY } = require('../signed_chat.js');
const BASE_TOOLS = BASE;
const fs = require('fs');

/** The port of the allow-list proxy: configuration/sandbox-network.json (proxyPort) is the one place that names it. */
function proxyPortOf() {
  const file = path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-network.json');
  let port;
  try { port = JSON.parse(fs.readFileSync(file, 'utf-8')).proxyPort; } catch (e) { throw new Error(`the proxy port could not be read from ${file}: ${e.message}`); }
  if (!Number.isInteger(port) || port <= 0) throw new Error(`proxyPort is missing or not a port number in ${file}`);
  return port;
}

/** The sandbox limits (processes, open files, and the proxy's own): configuration/sandbox-network.json "limits". */
function limitsOf() {
  const file = path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'sandbox-network.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')).limits; } catch (e) { throw new Error(`the limits could not be read from ${file}: ${e.message}`); }
}

/**
 * The script that starts the agent inside the sandbox. It caps the agent user's processes and open files (a runaway agent must not exhaust the machine), drops the
 * desktop-bridge variables, sends everything through the allow-list proxy, waits until the mounts and the firewall are in place, and only then runs the agent. Pure.
 */
function launcherScript({ prog, proxyPort, limits }) {
  for (const k of ['maxProcesses', 'maxOpenFiles']) if (!Number.isInteger(limits && limits[k]) || limits[k] <= 0) throw new Error(`limits.${k} must be a whole number above 0`);
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const mavenProxy = `-Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=${proxyPort} -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${proxyPort} -Dhttp.nonProxyHosts=localhost|127.0.0.1`;
  return [
    // bash, not sh: on Ubuntu sh is dash, which has no `ulimit -u` (the process cap was silently never applied). A limit that cannot be set stops the launcher.
    '#!/bin/bash',
    `ulimit -u ${limits.maxProcesses} || { echo "orkest: the process limit could not be set, so the agent is not started" >&2; exit 1; }`,
    `ulimit -n ${limits.maxOpenFiles} || { echo "orkest: the open-file limit could not be set, so the agent is not started" >&2; exit 1; }`,
    'unset DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR PULSE_SERVER WSL_INTEROP WSLG_RUNTIME_DIR',
    `export HTTPS_PROXY=${proxy} HTTP_PROXY=${proxy} https_proxy=${proxy} http_proxy=${proxy} ALL_PROXY=${proxy} NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1`,
    `export MAVEN_OPTS="${mavenProxy}" JAVA_TOOL_OPTIONS="${mavenProxy}"`,
    'i=0',
    'while [ ! -e /run/orkest-mounts-ready ] && [ "$i" -lt 300 ]; do sleep 0.2; i=$((i+1)); done',
    '[ -e /run/orkest-mounts-ready ] || { echo "the protected environment is not ready" >&2; exit 1; }',
    `exec /usr/local/sbin/orkest-confine ${prog} "$@"`,
    '',
  ].join('\n');
}

const IMAGE = 'Ubuntu-24.04';
const AGENT_TOOL = { codex: 'codex-cli', claude: 'claude-cli' };
const DEFAULT_READONLY = ['apps/studio', '.claude', 'configuration'];
const MARKER = '/etc/orkest-sandbox';

/** The tools to install for a project and agent. Pure. */
function wantedTools(engine, version, agent) {
  // A project that has no engine yet gets the base tools; the engine's own tools follow when it is chosen.
  const tools = engine ? toolsFor(engine, version) : [...BASE_TOOLS];
  if (AGENT_TOOL[agent]) tools.push(AGENT_TOOL[agent]);
  return [...new Set(tools)];
}

/** What the marker file records for a tool: its name, and for a tool pinned to a release the name@version, so a new pin is installed again on a sandbox that has the old one. */
function markerOf(tool) {
  const name = String(tool).split(':')[0];
  let entry;
  try { entry = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json'), 'utf-8')).tools[name]; } catch { entry = undefined; }
  return entry && typeof entry.version === 'string' && !String(tool).includes(':') ? `${name}@${entry.version}` : String(tool);
}

const wsl = (args, input) => spawnSync('wsl.exe', args, { input, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
const text = (r) => `${r.stdout || ''}${r.stderr || ''}`.replace(/\0/g, '').trim();

function distroExists(name) {
  const r = spawnSync('wsl.exe', ['-l', '-q'], { encoding: 'utf-16le' });
  return (r.stdout || '').replace(/\0/g, '').split(/\r?\n/).map((l) => l.trim()).includes(name);
}

/**
 * The root script that installs Studio's PUBLIC key where the tools look first (signed_chat.js SYSTEM_KEY), owned by root so the agent's user cannot replace it,
 * and the marker that says which key is in place (the marker changes with the key, so a new key is written again). Pure; the key travels over stdin, never as a file path.
 */
function publicKeyInstall(pem) {
  const text = String(pem).replace(/\r\n/g, '\n').trim();
  if (!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/.test(text)) throw new Error('the public key file is not a PEM public key');
  const marker = `public-key-${require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  const file = SYSTEM_KEY;
  const dir = path.posix.dirname(file);
  const script = ['set -e', `mkdir -p ${dir}`, `cat > ${file} <<'ORKESTKEY'`, text, 'ORKESTKEY', `chown root:root ${dir} ${file}`, `chmod 755 ${dir}`, `chmod 644 ${file}`, `echo ${marker} >> ${MARKER}`, ''].join('\n');
  return { marker, script };
}

function ensure({ distro, share, engine, version, agent, publicKey, readonly = DEFAULT_READONLY, log = () => {} }) {
  if (!/^[\w.-]+$/.test(distro)) throw new Error('the distro name may use letters, numbers, dots, dashes and underscores only');
  const tools = wantedTools(engine, version, agent);
  const done = [];
  if (!distroExists(distro)) {
    log(`Creating the ${distro} environment (a one-time download)…`);
    const r = spawnSync('wsl.exe', ['--install', IMAGE, '--name', distro, '--no-launch'], { encoding: 'utf-8' });
    if (!distroExists(distro)) throw new Error(`the environment could not be created: ${text(r)}`);
    done.push('created');
  }
  const have = text(wsl(['-d', distro, '-u', 'root', '--', 'cat', MARKER]));
  const missing = tools.filter((t) => !have.split('\n').includes(markerOf(t)));
  if (missing.length) {
    log(`Installing ${missing.join(', ')}…`);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'provision.js'), '--tools', missing.join(','), '--target', `wsl:${distro}`], { encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`the tools could not be installed: ${text(r).split('\n').slice(-3).join(' ')}`);
    const record = [...new Set([...have.split('\n').filter(Boolean), ...missing.map(markerOf)])].join('\n');
    wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], `printf '%s\n' '${record.replace(/'/g, '')}' > ${MARKER}\n`);
    done.push(`installed ${missing.join(', ')}`);
  }
  // The repository's own .venv is a Windows environment, so the agent's Python tools get a Linux one inside the sandbox, from the same requirements file.
  if (!have.split('\n').includes('python-env')) {
    log('Installing the Python packages the tools need…');
    const req = `${linuxPathOf(share)}/.claude/skills/orkest-core/scripts/requirements.txt`;
    const script = ['set -e', 'export PATH="$HOME/.local/bin:$PATH"', '[ -x "$HOME/venv/bin/python" ] || uv venv "$HOME/venv" --python 3.12', `uv pip install --python "$HOME/venv/bin/python" -r '${req}'`, ''].join('\n');
    const r = wsl(['-d', distro, '-u', 'agent', '--', 'bash', '-s'], script);
    if (r.status !== 0) throw new Error(`the Python packages could not be installed: ${text(r).split('\n').slice(-3).join(' ')}`);
    wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], `echo python-env >> ${MARKER}\n`);
    done.push('installed the Python packages');
  }
  // Codex lists every skill with its description within a budget of 2% of the model's context, which cuts each description to about 200 characters. The agent's own config
  // raises it (tested: 9500 lists all 82 skills whole; passing it as a command-line flag, or 10000 in the file, lists none).
  if (agent === 'codex' && !have.split('\n').includes('codex-skills-budget')) {
    const r = wsl(['-d', distro, '-u', 'agent', '--', 'bash', '-s'], ['mkdir -p "$HOME/.codex"', `grep -q max_context_tokens "$HOME/.codex/config.toml" 2>/dev/null || printf '%b' '[skills]\nmax_context_tokens = 9500\n' >> "$HOME/.codex/config.toml"`, ''].join('\n'));
    if (r.status !== 0) throw new Error(`the agent's skills setting could not be written: ${text(r).split('\n').slice(-2).join(' ')}`);
    wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], `echo codex-skills-budget >> ${MARKER}\n`);
    done.push('raised the skills catalog budget');
  }
  // The confinement wrapper the launcher runs the agent through (confine.js): root-owned, so the agent cannot change it. Written before the launcher that calls it.
  if (AGENT_TOOL[agent] && !have.split('\n').includes('confine-1')) {
    const r = wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], ["cat > /usr/local/sbin/orkest-confine <<'CONFINE'", confineScript(), 'CONFINE', 'chown root:root /usr/local/sbin/orkest-confine', 'chmod 755 /usr/local/sbin/orkest-confine', `echo confine-1 >> ${MARKER}`, ''].join('\n'));
    if (r.status !== 0) throw new Error(`the confinement wrapper could not be written: ${text(r).split('\n').slice(-2).join(' ')}`);
    done.push('wrote the confinement wrapper');
  }
  // The agent is started through a launcher that waits until the mounts are in place, so a run that boots the distribution never sees half of them.
  if (AGENT_TOOL[agent] && !have.split('\n').includes(`launcher-${agent}-5`)) {
    const prog = `/home/agent/.npm-global/bin/${agent}`;
    const proxyPort = proxyPortOf();
    const launcher = launcherScript({ prog, proxyPort, limits: limitsOf() });
    const r = wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], [`cat > /usr/local/bin/orkest-${agent} <<'LAUNCHER'`, launcher, 'LAUNCHER', `chmod 755 /usr/local/bin/orkest-${agent}`, `echo launcher-${agent}-5 >> ${MARKER}`, ''].join('\n'));
    if (r.status !== 0) throw new Error(`the launcher could not be written: ${text(r).split('\n').slice(-2).join(' ')}`);
    done.push(`wrote the ${agent} launcher`);
  }
  // Studio's public key goes in as root: the planning interview and the engine check the person's signed messages against it, and the agent's user can read but not change it.
  if (publicKey) {
    const install = publicKeyInstall(fs.readFileSync(publicKey, 'utf-8'));
    if (!have.split('\n').includes(install.marker)) {
      const r = wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], install.script);
      if (r.status !== 0) throw new Error(`Studio's key could not be installed: ${text(r).split('\n').slice(-2).join(' ')}`);
      done.push("installed Studio's public key");
    }
  }
  const locked = text(wsl(['-d', distro, '-u', 'root', '--', 'cat', '/etc/wsl.conf'])).includes('automount') && have.split('\n').includes('network-v4') && have.split('\n').includes(`exposed-${agent}`);
  if (!locked) {
    log('Closing the environment to everything except the project folder…');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'lockdown.js'), '--target', `wsl:${distro}`, '--mount', share, '--readonly', readonly.join(','), '--agent', agent || ''], { encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`the environment could not be closed: ${text(r).split('\n').slice(-3).join(' ')}`);
    wsl(['-d', distro, '-u', 'root', '--', 'bash', '-s'], `printf 'network-v4\nexposed-${agent}\n' >> ${MARKER}
`);
    done.push('locked down');
  }
  return { distro, tools, done };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  try {
    const out = ensure({ distro: get('--distro') || 'orkest-agent', share: get('--share'), engine: get('--engine'), version: get('--version'), agent: get('--agent'), publicKey: get('--public-key'), readonly: (get('--readonly') || DEFAULT_READONLY.join(',')).split(',').filter(Boolean), log: (m) => console.error(m) });
    console.log(JSON.stringify(out));
  } catch (e) { console.error(e.message); process.exit(1); }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { ensure, wantedTools, publicKeyInstall, markerOf, launcherScript };
