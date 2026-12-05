#!/usr/bin/env node
/**
 * Lint BPMN files with the repo .bpmnlintrc (bpmnlint:recommended, camunda-compat, plugin orkest) and print JSON.
 *
 *   node .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs [--config <rc>] <file.bpmn> ...
 *
 * Without --config the camunda-compat ruleset is chosen per file: the version the generation state of the file's project records
 * (a Camunda 8 row of camunda-versions.json), else the one the repo rc holds (the table's default). A --config file is used as it is.
 * Every file gets its own linter, so no rule remembers anything of the file before.
 * Output: {"config": "<rc>", "files": [{"file", "compat", "parseError", "findings": [{"rule","category","elementId","message","govId"}]}]}
 * Exit 0 when the linter ran (findings are data, the caller decides), 2 when it could not run (bad rc, missing plugin, rule crash,
 * unreadable file), so a broken toolchain is never read as a clean result. It needs only node and the packages of this folder
 * (npm install here once); it does not use the network.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, 'package.json'));

function fail(message) {
  process.stderr.write(`run-lint: ${message}\n`);
  process.exit(2);
}

const repo = path.resolve(here, '..', '..', '..', '..', '..');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const COMPAT = /^plugin:camunda-compat\/camunda-cloud-/;

const args = process.argv.slice(2);
let configPath = path.join(repo, '.bpmnlintrc');
let ownConfig = false;
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config') { configPath = path.resolve(args[++i] || ''); ownConfig = true; }
  else files.push(args[i]);
}
if (!files.length) fail('no BPMN file given');

let Linter, NodeResolver, BpmnModdle;
try {
  ({ Linter } = require('bpmnlint'));
  NodeResolver = require('bpmnlint/lib/resolver/node-resolver');
  ({ BpmnModdle } = require('bpmn-moddle'));
} catch (error) {
  fail(`bpmnlint or bpmn-moddle is not installed (run npm install in .claude/skills/camunda-bpmn/scripts/lint): ${error.message}`);
}

let config;
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch (error) {
  fail(`cannot read ${configPath}: ${error.message}`);
}

const extensions = {};
for (const [name, ref] of Object.entries(config.moddleExtensions || {})) {
  try {
    extensions[name] = require(ref);
  } catch (error) {
    fail(`cannot load moddle extension ${name} (${ref}): ${error.message}`);
  }
}

let stateDir, rows;
try {
  ({ stateDir } = readJson(path.join(repo, 'configuration', 'paths.json')));
  rows = readJson(path.resolve(here, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json')).versions;
} catch (error) {
  fail(`cannot read the version table or the project paths: ${error.message}`);
}

/** The compat ruleset of the Camunda 8 version recorded by the nearest project above the file, or null. */
function projectCompat(file) {
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    const state = path.join(dir, stateDir, 'generation-state.json');
    try {
      const { engineVersion } = readJson(state);
      const row = rows.find((r) => r.id === engineVersion);
      return row ? `plugin:camunda-compat/camunda-cloud-${row.id.replace('.', '-')}` : null;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') fail(`cannot read ${state}: ${error.message}`);
    }
    if (path.dirname(dir) === dir) return null;
  }
}

const result = { config: configPath, files: [] };

for (const file of files) {
  const compat = ownConfig ? null : projectCompat(file);
  const fileConfig = compat ? { ...config, extends: [].concat(config.extends).map((name) => (COMPAT.test(name) ? compat : name)) } : config;
  const entry = { file, compat: [].concat(fileConfig.extends || []).find((name) => COMPAT.test(name)) || null, parseError: null, findings: [] };
  result.files.push(entry);
  let xml;
  try {
    xml = readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`);
  }
  let root;
  try {
    ({ rootElement: root } = await new BpmnModdle(extensions).fromXML(xml));
  } catch (error) {
    entry.parseError = error.message;
    continue;
  }
  let reports;
  try {
    reports = await new Linter({ config: fileConfig, resolver: new NodeResolver({ require }) }).lint(root);
  } catch (error) {
    fail(`the linter could not run: ${error.message}`);
  }
  for (const [rule, list] of Object.entries(reports)) {
    for (const r of list) {
      if (r.category === 'rule-error') fail(`rule ${rule} crashed: ${r.message}`);
      const gov = /^(GOV-\d{3}) /.exec(r.message || '');
      entry.findings.push({ rule, category: r.category, elementId: r.id || '', message: r.message, govId: gov ? gov[1] : null });
    }
  }
}

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
