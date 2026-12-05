'use strict';

// GOV-009 Agent Identity Audit (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-009', [], (m, v, cfg) => {
  for (const t of m.aiTasks()) {
    if (!(m.headers(t).agent_role || '').trim()) v(t, 'no agent_role header', 'Add header agent_role, for example Analyst');
  }
});
