'use strict';

// GOV-029 Agent Confidence Check (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-029', [], (m, v, cfg) => {
  for (const t of m.aiTasks()) {
    const value = u.number(m.headers(t).min_confidence);
    if (value === null || value < 0 || value > 1) v(t, 'no min_confidence header between 0 and 1', 'Add header min_confidence, for example 0.75');
  }
});
