#!/usr/bin/env node
'use strict';
/**
 * Installs the tools a project needs into the agent's sandbox, and nothing else.
 *
 *   node .claude/skills/orkest-core/scripts/sandbox/provision.js --tools java:21,maven,node:22 --target wsl:orkest-agent [--dry-run]
 *
 * Only names in configuration/toolchains.json are accepted; a name or version that is not listed is refused before anything runs. The agent never runs
 * this: Studio does, after the person accepts, as the administrator of the sandbox. Targets: `print` (the script, run nothing), `local` (this Linux
 * computer, needs root) and `wsl:<distro>` (a WSL distribution). Debian and Ubuntu packages are used, so the same list works on any machine with those.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LIST = path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json');
const SAFE = /^[A-Za-z0-9@._\/-]+$/;
const RELEASE_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/releases\/download\/([0-9A-Za-z.+-]+)\/([A-Za-z0-9._-]+\.tar\.gz)$/;

function fail(msg) { console.error(`provision: ${msg}`); process.exit(2); }

/** The script for the requested tools. Pure: reads the allow-list, returns text, throws on anything not allowed. */
function buildScript(requested, list) {
  const lines = ['set -euo pipefail', 'export DEBIAN_FRONTEND=noninteractive', 'apt-get update -qq', 'id agent >/dev/null 2>&1 || useradd -m -s /bin/bash agent'];
  const asAgent = [];
  for (const raw of requested) {
    const [name, version] = raw.split(':');
    const tool = list.tools[name];
    if (!tool) throw new Error(`'${name}' is not on the allow-list (configuration/toolchains.json)`);
    if (tool.kind === 'apt') {
      let pkgs = tool.package;
      if (tool.versions) {
        pkgs = tool.versions[version];
        if (!pkgs) throw new Error(`${name} version '${version}' is not allowed (allowed: ${Object.keys(tool.versions).join(', ')})`);
      } else if (version) throw new Error(`${name} takes no version`);
      pkgs = [].concat(pkgs);
      if (!pkgs.every((p) => SAFE.test(p))) throw new Error(`${name}: unsafe package name`);
      lines.push(`apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils ${pkgs.join(' ')}`);
    } else if (tool.kind === 'node-tarball') {
      if (!tool.majors.includes(version)) throw new Error(`node major '${version}' is not allowed (allowed: ${tool.majors.join(', ')})`);
      lines.push(
        'apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils',
        `V=$(curl -fsSL ${tool.source}/index.json | python3 -c "import json,sys;print([r['version'] for r in json.load(sys.stdin) if r['version'].startswith('v${version}.')][0])")`,
        `cd /tmp && curl -fsSLO "${tool.source}/$V/node-$V-linux-x64.tar.xz"`,
        `curl -fsSL "${tool.source}/$V/SHASUMS256.txt" | grep "node-$V-linux-x64.tar.xz" | sha256sum -c -`,
        // --no-same-owner: the archive carries user id 1000, which is the agent user in the sandbox; the files must belong to root (the egress proxy runs /usr/local/bin/node).
        'tar -xJf "node-$V-linux-x64.tar.xz" -C /usr/local --strip-components=1 --no-same-owner && rm -f "node-$V-linux-x64.tar.xz"',
      );
    } else if (tool.kind === 'release-tarball') {
      // A release archive pinned by version and SHA-256 (no installer script is run): verified BEFORE it is unpacked, installed by root so the agent user cannot replace it.
      if (version) throw new Error(`${name} takes no version`);
      if (typeof tool.version !== 'string' || !/^[0-9A-Za-z.+-]+$/.test(tool.version)) throw new Error(`${name}: unsafe version`);
      if (typeof tool.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(tool.sha256)) throw new Error(`${name}: sha256 must be 64 hexadecimal digits`);
      const at = typeof tool.url === 'string' ? RELEASE_URL.exec(tool.url) : null;
      if (!at || at[3] !== tool.version) throw new Error(`${name}: the release address must be https://github.com/<owner>/<repo>/releases/download/<version>/<file>.tar.gz for the pinned version`);
      const bins = [].concat(tool.binaries || []);
      if (!bins.length || !bins.every((b) => /^[a-z0-9._-]+$/.test(b))) throw new Error(`${name}: unsafe program name`);
      lines.push(
        'apt-get install -y -qq --no-install-recommends ca-certificates curl',
        'D=$(mktemp -d) && cd "$D"',
        `curl -fsSL -o release.tar.gz "${tool.url}"`,
        `echo "${tool.sha256}  release.tar.gz" | sha256sum -c -`,
        'tar -xzf release.tar.gz --strip-components=1',
        `install -m 0755 -o root -g root ${bins.join(' ')} /usr/local/bin/`,
        'cd / && rm -rf "$D"',
      );
    } else if (tool.kind === 'npm-global') {
      if (!SAFE.test(tool.package)) throw new Error(`${name}: unsafe package name`);
      asAgent.push(`npm config set prefix "$HOME/.npm-global" && npm install -g ${tool.package}@"$(npm view ${tool.package} version)"`);
    } else if (tool.kind === 'managed-by-studio') {
      lines.push(`echo "${name}: installed by Studio's own installer, not here"`);
    } else throw new Error(`${name}: unknown kind '${tool.kind}'`);
  }
  if (asAgent.length) lines.push(`su - agent -c 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"; set -e; ${asAgent.join('; ').replace(/'/g, "'\''")}'`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
  const tools = (get('--tools') || '').split(',').filter(Boolean);
  const target = get('--target') || 'print';
  if (!tools.length) fail('--tools needs a list such as java:21,maven,node:22');
  let script;
  try { script = buildScript(tools, JSON.parse(fs.readFileSync(LIST, 'utf-8'))); } catch (e) { fail(e.message); }
  if (argv.includes('--dry-run') || target === 'print') { process.stdout.write(script); return; }
  let run;
  if (target === 'local') run = spawnSync('bash', ['-s'], { input: script, stdio: ['pipe', 'inherit', 'inherit'] });
  else if (/^wsl:[\w.-]+$/.test(target)) run = spawnSync('wsl.exe', ['-d', target.slice(4), '-u', 'root', '--', 'bash', '-s'], { input: script, stdio: ['pipe', 'inherit', 'inherit'] });
  else fail("--target must be print, local or wsl:<distro>");
  process.exit(run.status ?? 1);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildScript };
