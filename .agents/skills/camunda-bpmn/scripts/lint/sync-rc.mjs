#!/usr/bin/env node
/**
 * Write the repo .bpmnlintrc from .claude/skills/camunda-agentic-ai-governance/scripts/governance-config.json: the plugin's recommended config plus one rule config object
 * per governance rule (so c8ctl-compatible tools, `npx bpmnlint` and Camunda Desktop Modeler read the same values).
 *
 *   node .claude/skills/camunda-bpmn/scripts/lint/sync-rc.mjs [--check]
 *
 * --check exits 1 when the file on disk differs (used by the tests).
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', '..', '..');
const require = createRequire(path.join(here, 'package.json'));

const governance = JSON.parse(readFileSync(path.join(root, '.claude/skills/camunda-agentic-ai-governance/scripts/governance-config.json'), 'utf8'));
const table = require('bpmnlint-plugin-orkest/rules.json').rules;

const rules = {
  'camunda-compat/user-task-definition': 'off',
  'fake-join': 'error',
  // structural rules of the orkest plugin (not governance rules): a deadlocking parallel join, elements no start event reaches
  'orkest/join-deadlock': 'error',
  'orkest/unreachable-element': 'error'
};
for (const r of table) {
  const factory = require(`bpmnlint-plugin-orkest/rules/${r.rule}`);
  const config = Object.fromEntries(factory.configKeys.map((k) => [k, governance[k]]));
  const severity = ['Critical', 'High'].includes(r.severity) ? 'error' : 'warn';
  rules[`orkest/${r.rule}`] = Object.keys(config).length ? [severity, config] : severity;
}

// the compatibility rules of the table's default version; run-lint.mjs swaps in the version a project records
const version = JSON.parse(readFileSync(path.join(root, '.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json'), 'utf8')).default;

const rc = {
  extends: ['bpmnlint:recommended', `plugin:camunda-compat/camunda-cloud-${version.replace('.', '-')}`, 'plugin:orkest/recommended'],
  moddleExtensions: { zeebe: 'zeebe-bpmn-moddle/resources/zeebe.json' },
  rules
};
const text = JSON.stringify(rc, null, 2) + '\n';
const target = path.join(root, '.bpmnlintrc');
const modelerTarget = path.join(here, 'modeler-plugin', '.bpmnlintrc'); // the Modeler bundle resolves the plugin from its own node_modules

if (process.argv.includes('--check')) {
  for (const file of [target, modelerTarget]) {
    let current = '';
    try { current = readFileSync(file, 'utf8'); } catch { /* missing */ }
    if (current.replace(/\r\n/g, '\n') !== text) {
      process.stderr.write(`${file} is out of date: run node .claude/skills/camunda-bpmn/scripts/lint/sync-rc.mjs\n`);
      process.exit(1);
    }
  }
} else {
  writeFileSync(target, text);
  writeFileSync(modelerTarget, text);
  process.stdout.write(`wrote ${target} and ${modelerTarget}\n`);
}
