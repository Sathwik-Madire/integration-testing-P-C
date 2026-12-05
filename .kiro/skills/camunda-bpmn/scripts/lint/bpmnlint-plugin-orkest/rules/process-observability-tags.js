'use strict';

// GOV-043 Process Observability Tags (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-043', ['observabilityTagKeys', 'ownerTeams'], (m, v, cfg) => {
  const props = m.props();
  for (const key of cfg.observabilityTagKeys) {
    const value = (props[key] || '').trim();
    if (!value || (key === 'owner_team' && cfg.ownerTeams.length && !cfg.ownerTeams.includes(value))) v(m.process, `the process has no valid value for the observability tag ${key}`, `Add a process property ${key} (the tag keys are observabilityTagKeys in governance-config.json)`);
  }
});
