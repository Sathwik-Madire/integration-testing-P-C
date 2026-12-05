'use strict';

/**
 * One valid and one invalid BPMN per rule (test/fixtures.json, the same documents for every rule), run with bpmnlint's RuleTester
 * for the valid ones and with the Linter for the invalid ones (a finding must carry the rule's GOV id and come from that rule only).
 *
 *   node --test test        (npm test in this folder)
 *
 * RuleTester is written for mocha: it uses the describe/it/beforeEach globals, which node's test runner provides as imports.
 */
const nodeTest = require('node:test');
Object.assign(globalThis, { describe: nodeTest.describe, it: nodeTest.it, beforeEach: nodeTest.beforeEach });

const assert = require('node:assert');
const { createRequire } = require('node:module');
const path = require('node:path');

const lintRoot = path.resolve(__dirname, '..', '..');
const requireFromLint = createRequire(path.join(lintRoot, 'package.json'));

const RuleTester = requireFromLint('bpmnlint/lib/testers/rule-tester');
const { createModdle } = requireFromLint('bpmnlint/lib/testers/helper');
const { Linter } = requireFromLint('bpmnlint');
const NodeResolver = requireFromLint('bpmnlint/lib/resolver/node-resolver');
const zeebe = requireFromLint('zeebe-bpmn-moddle/resources/zeebe.json');

const plugin = require('..');
const table = require('../rules.json').rules;
const fixtures = require('./fixtures.json');
const defaults = require('../lib/defaults.json');

const read = (xml) => createModdle(xml, { zeebe });

describe('the rule table', () => {
  it('lists 50 rules, GOV-001 to GOV-050, one file each', () => {
    assert.strictEqual(table.length, 50);
    assert.deepStrictEqual(table.map((r) => r.id), Array.from({ length: 50 }, (_, i) => `GOV-${String(i + 1).padStart(3, '0')}`));
    for (const r of table) assert.strictEqual(typeof requireFromLint(`bpmnlint-plugin-orkest/rules/${r.rule}`), 'function', r.rule);
  });

  it('exports every rule and a recommended config: Critical and High are errors, Medium and Low warnings', () => {
    assert.strictEqual(Object.keys(plugin.rules).length, 50);
    for (const r of table) {
      assert.strictEqual(plugin.configs.recommended.rules[`orkest/${r.rule}`], ['Critical', 'High'].includes(r.severity) ? 'error' : 'warn', r.rule);
    }
  });

  it('has fixtures for every rule', () => {
    for (const r of table) {
      assert.ok(fixtures[r.id] && fixtures[r.id].valid.length && fixtures[r.id].invalid.length, `${r.id} needs a valid and an invalid fixture`);
    }
  });

  it('keeps the built-in defaults equal to .claude/skills/camunda-agentic-ai-governance/scripts/governance-config.json', () => {
    const config = require('../../../../../camunda-agentic-ai-governance/scripts/governance-config.json');
    const expected = Object.fromEntries(Object.entries(config).filter(([k]) => !k.startsWith('$')));
    assert.deepStrictEqual(defaults, expected);
  });
});

for (const meta of table) {
  const factory = requireFromLint(`bpmnlint-plugin-orkest/rules/${meta.rule}`);
  const cases = fixtures[meta.id];

  // valid documents: no finding at all (bpmnlint's RuleTester)
  RuleTester.verify(`orkest/${meta.rule}`, factory, {
    valid: cases.valid.map((c) => ({ name: c.name, moddleElement: read(c.xml) })),
    invalid: []
  });

  describe(`${meta.id} ${meta.rule}: invalid documents`, () => {
    cases.invalid.forEach((c, index) => {
      it(`reports test case #${index + 1} ${c.name}`, async () => {
        const rc = { rules: { [`orkest/${meta.rule}`]: ['error', {}] } };
        const linter = new Linter({ config: rc, resolver: new NodeResolver({ require: requireFromLint }) });
        const { root } = await read(c.xml);
        const results = await linter.lint(root);
        const reports = results[`orkest/${meta.rule}`] || [];
        assert.ok(reports.length > 0, `${meta.id} found nothing in "${c.name}"`);
        for (const report of reports) {
          assert.ok(report.message.startsWith(`${meta.id} ${meta.name} - `), report.message);
          assert.ok(report.message.includes('. Fix: '), report.message);
          assert.strictEqual(report.category, 'error');
        }
      });
    });
  });
}

describe('the recommended config as bpmnlint resolves it', () => {
  it('lints a real process through plugin:orkest/recommended with the default values', async () => {
    const linter = new Linter({ config: { extends: ['plugin:orkest/recommended'] }, resolver: new NodeResolver({ require: requireFromLint }) });
    const { root } = await read(fixtures['GOV-016'].invalid[0].xml);
    const results = await linter.lint(root);
    assert.ok(results['orkest/mandatory-boundary-error'], 'GOV-016 fires with the recommended config');
    assert.strictEqual(results['orkest/mandatory-boundary-error'][0].category, 'error');
  });

  it('takes the values of a rule config object from .bpmnlintrc', async () => {
    const xml = fixtures['GOV-026'].invalid.find(() => true).xml; // activity "Application scoring"
    const withVerb = new Linter({ config: { rules: { 'orkest/verb-noun-naming': ['warn', { verbs: ['application'] }] } }, resolver: new NodeResolver({ require: requireFromLint }) });
    const { root } = await read(xml);
    assert.strictEqual(((await withVerb.lint(root))['orkest/verb-noun-naming'] || []).length, 0);
  });
});
