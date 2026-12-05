'use strict';

// GOV-003 Model Version Locking (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-003', [], (m, v, cfg) => {
  for (const t of m.headerAiTasks()) {
    const value = m.headers(t).model_version || '';
    if (!value || /latest/i.test(value)) v(t, 'model_version is missing or says latest', 'Pin header model_version to an exact, tested version tag (never latest)');
  }
  for (const host of m.agents()) {
    const value = m.agentField(host, 'model');
    if (!value || /latest/i.test(value)) v(host, `the provider model (${m.agentGeneration(host) === 'v2' ? 'v2: provider.<type>.model.model, provider.model for custom' : 'v1: provider.<type>.model.model, or model.deploymentName on Azure'}) is missing or says latest`, 'Set the model to an exact, tested model version');
  }
});
