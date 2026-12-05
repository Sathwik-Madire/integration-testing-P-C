'use strict';

// GOV-008 Context Window Warning (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-008', ['maxContextWindowSize'], (m, v, cfg) => {
  for (const t of m.headerAiTasks()) {
    const count = Object.keys(m.inputs(t)).length;
    if (count > 10) v(t, `the AI task passes ${count} variables (limit 10)`, 'Reduce zeebe:input mappings to 10 or fewer, or pass one context object');
  }
  const limit = Number(cfg.maxContextWindowSize);
  for (const host of m.agents()) { // corrected form: the connector's own context limit (it adds its own inputs, so counting inputs would always fail)
    const size = u.number(m.agentInput(host, 'data.memory.contextWindowSize'));
    if (size === null || size <= 0 || size > limit) v(host, `data.memory.contextWindowSize is not set to a number between 1 and ${limit}`, 'Set data.memory.contextWindowSize, for example =20 (the limit is maxContextWindowSize in governance-config.json)');
  }
});
