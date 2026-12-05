'use strict';

// GOV-028 Complexity Threshold (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-028', ['complexityLimit'], (m, v, cfg) => {
  const count = m.nodes(m.process).length;
  if (count > Number(cfg.complexityLimit)) v(m.process, `the process has ${count} flow elements (limit ${cfg.complexityLimit})`, 'Extract a section into an embedded sub-process or a call activity');
});
