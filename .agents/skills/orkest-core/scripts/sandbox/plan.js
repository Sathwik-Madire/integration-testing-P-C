'use strict';
/**
 * Which allow-listed tools (configuration/toolchains.json) a project's sandbox needs, from its engine and version. The engine table (engine.js) says what each
 * engine needs; the Camunda version table says which Java. Nothing here installs anything: the answer goes to the person as one Accept card, then to provision.js.
 */
const fs = require('fs');
const path = require('path');
const { ENGINES } = require('../generation-state/engine.js');

const ALLOWED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json'), 'utf-8'));
const VERSIONS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8'));
const BASE = ['git', 'python', 'node:22', 'uv', 'iptables', 'seccomp'];
const BY_REQUIREMENT = { maven: 'maven', temporal: 'temporal-cli', 'camunda-8-run': 'camunda-8-run', 'camunda-7-run': 'camunda-7-run' };

/** The Java major the engine row asks for ("OpenJDK 21 to 25", "17 or later"): the lowest it names that the allow-list has, else the newest the list has. */
function javaFor(engine, engineVersion) {
  const row = (VERSIONS.versions || []).find((v) => v.id === engineVersion);
  const named = row && row.java ? Number(/\d+/.exec(row.java)[0]) : 21;
  const allowed = Object.keys(ALLOWED.tools.java.versions).map(Number).sort((a, b) => a - b);
  return String(allowed.includes(named) ? named : allowed[allowed.length - 1]);
}

function toolsFor(engine, engineVersion) {
  const def = ENGINES[engine];
  if (!def) throw new Error(`unknown engine '${engine}'`);
  const wants = [...BASE];
  for (const r of def.requirements || []) {
    if (r.id === 'java') wants.push(`java:${javaFor(engine, engineVersion)}`);
    else if (BY_REQUIREMENT[r.id]) wants.push(BY_REQUIREMENT[r.id]);
  }
  return [...new Set(wants)];
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (f) => { const i = a.indexOf(f); return i < 0 ? null : a[i + 1]; };
  try { console.log(JSON.stringify({ tools: toolsFor(get('--engine') || '', get('--version')) })); } catch (e) { console.error(e.message); process.exit(2); }
}

module.exports = { toolsFor, javaFor, BASE };
