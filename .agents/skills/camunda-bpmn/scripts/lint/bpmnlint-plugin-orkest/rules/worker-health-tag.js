'use strict';

// GOV-045 Worker Health Tag (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-045', ['ownerTeams'], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t)) continue;
    const value = (m.headers(t).owner_team || '').trim();
    if (!value || (cfg.ownerTeams.length && !cfg.ownerTeams.includes(value))) v(t, 'the task has no owner_team header (or not a configured team)', 'Add header owner_team naming the team that owns the worker');
  }
});
