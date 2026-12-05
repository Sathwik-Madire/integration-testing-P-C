'use strict';

// GOV-017 Timeout Guardrail (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-017', [], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask', 'bpmn:UserTask')) {
    if (m.isAgentTool(t)) continue;
    if (!m.boundaries(t).some((b) => m.hasDefinition(b, 'bpmn:TimerEventDefinition'))) v(t, 'no timer boundary event: the task can stall the process', 'Attach a timer boundary event, for example PT1H');
  }
  for (const host of m.agents()) {
    // v1 template fields: no provider timeout before version 7 (8.8), none for Vertex AI before version 13 (8.10); only the call limit can be required there
    const ver = m.agentTemplateVersion(host);
    const hasTimeoutField = !(m.agentGeneration(host) === 'v1' && ver !== null && (ver < 7 || (ver < 13 && m.agentInput(host, 'provider.type') === 'google-vertex-ai')));
    if ((hasTimeoutField && !m.agentField(host, 'timeout')) || !m.agentInput(host, 'data.limits.maxModelCalls')) v(host, 'the AI Agent host needs a provider timeout and data.limits.maxModelCalls', 'Set provider.<type>.timeouts.timeout (for example PT60S) and data.limits.maxModelCalls');
  }
});
