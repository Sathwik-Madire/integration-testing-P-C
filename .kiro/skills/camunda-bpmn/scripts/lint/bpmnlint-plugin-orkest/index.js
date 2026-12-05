'use strict';

/**
 * bpmnlint-plugin-orkest: the 50 Orkest governance rules (GOV-001 to GOV-050) for Camunda 8 BPMN.
 * Use in .bpmnlintrc: "extends": ["plugin:orkest/recommended"]. Critical and High rules are errors, Medium and Low warnings.
 * rules/join-deadlock.js and rules/unreachable-element.js are structural rules, not governance rules: the repo .bpmnlintrc
 * turns them on by name (lint/sync-rc.mjs).
 */
const table = require('./rules.json').rules;

module.exports = {
  rules: Object.fromEntries(table.map((r) => [r.rule, `./rules/${r.rule}`])),
  configs: {
    recommended: {
      rules: Object.fromEntries(table.map((r) => [`orkest/${r.rule}`, ['Critical', 'High'].includes(r.severity) ? 'error' : 'warn']))
    }
  }
};
