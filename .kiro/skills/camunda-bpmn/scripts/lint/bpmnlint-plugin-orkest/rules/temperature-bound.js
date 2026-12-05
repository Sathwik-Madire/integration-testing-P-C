'use strict';

// GOV-007 Temperature Bound (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-007', ['markers', 'deterministicTemperatureMax'], (m, v, cfg) => {
  const limit = Number(cfg.deterministicTemperatureMax);
  const marker = m.marker('deterministicHeader');
  const plain = new Set(m.headerAiTasks());
  for (const t of m.aiTasks()) {
    if (!u.isTrue(m.headers(t)[marker])) continue;
    if (!plain.has(t) && m.agentFieldUnread(t)) continue;
    const temperature = plain.has(t) ? u.number(m.headers(t).temperature) : u.number(m.agentField(t, 'temperature'));
    if (temperature === null || temperature > limit) v(t, `a task marked ${marker}=true has no temperature of ${limit} or less`, `Set the temperature (v1: provider.<type>.model.parameters.temperature; v2: the same, provider.openai.api.<completions|responses>.temperature for OpenAI, provider.mistral.parameters.temperature for Mistral; or header temperature on a worker task) to ${limit} or lower`);
  }
});
