'use strict';

// GOV-001 Token Limit Guardrail (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-001', [], (m, v, cfg) => {
  for (const t of m.headerAiTasks()) {
    if (!u.positiveInt(m.headers(t).max_tokens)) v(t, 'the AI task has no positive max_tokens header', 'Add header max_tokens with a positive whole number, for example 2000');
  }
  for (const host of m.agents()) { // field per template generation: see AGENT_FIELDS.tokenLimit in lib/model.js
    if (m.agentFieldUnread(host)) continue;
    const limit = u.number(m.agentField(host, 'tokenLimit'));
    if (limit === null || limit <= 0) {
      v(host, `the AI Agent connector has no token limit (${m.agentGeneration(host) === 'v2' ? 'v2: provider.<type>.model.parameters.maxTokens, provider.openai.api.<completions|responses>.maxCompletionTokens|maxOutputTokens, provider.mistral.parameters.maxTokens' : 'v1: provider.<type>.model.parameters.maxTokens, maxCompletionTokens for OpenAI, maxOutputTokens for Vertex AI'})`, 'Set the provider maximum-tokens parameter to a positive whole number, for example 2000');
    }
  }
});
