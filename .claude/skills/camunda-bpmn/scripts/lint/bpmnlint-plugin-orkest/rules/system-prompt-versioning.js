'use strict';

// GOV-005 System Prompt Versioning (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-005', ['promptRegistryPattern'], (m, v, cfg) => {
  // No connector field for a prompt registry: header prompt_registry_id in the configured format (default PR-[0-9]+).
  const pattern = new RegExp(`^(?:${cfg.promptRegistryPattern})$`);
  for (const t of m.aiTasks()) {
    if (!pattern.test(m.headers(t).prompt_registry_id || '')) v(t, `prompt_registry_id is missing or does not match ${cfg.promptRegistryPattern}`, 'Add header prompt_registry_id referencing the central prompt registry, for example PR-1042');
  }
});
