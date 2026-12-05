'use strict';

// GOV-049 Provider Fallback Declared (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

// v1: the providers whose only credential is an API key. v2: the key sits under provider.<p>.backend.<b>; only the key-based
// backend (the default one of each provider) needs it, the others (Bedrock Mantle, Foundry, Vertex, custom) use other authentication.
const V2_KEY_BACKENDS = { openai: 'openai-api', anthropic: 'anthropic-api', 'google-gemini': 'google-gemini-api', mistral: 'mistral-api' };
function keyExpected(m, host, type) {
  if (m.agentGeneration(host) !== 'v2') return [null, 'openai', 'openaiCompatible', 'anthropic'].includes(type);
  if (type === null) return true;
  const prefix = type === 'google-gemini' ? 'googleGemini' : type;
  const backend = m.agentInput(host, `provider.${prefix}.backend.type`);
  return Object.prototype.hasOwnProperty.call(V2_KEY_BACKENDS, type) && (backend === null || backend === V2_KEY_BACKENDS[type]);
}

module.exports = govRule('GOV-049', [], (m, v, cfg) => {
  const agents = m.agents();
  const secrets = new Map();
  if (agents.length > 4) v(agents[4], `${agents.length} AI agents are chained (limit 4)`, 'Chain at most four providers');
  for (const host of agents) {
    const key = m.agentField(host, 'apiKey');
    const endpoint = m.agentInput(host, '.endpoint') || '';
    const local = endpoint.includes('localhost') || endpoint.includes('127.0.0.1');
    const type = m.agentInput(host, 'provider.type');
    if (key === null && !local && keyExpected(m, host, type)) v(host, 'the agent has no API key input', 'Set the key to {{secrets.<NAME>}} (8.8/8.9) or =camunda.secrets.<NAME> (8.10), one name per provider');
    else if (key !== null && !u.SECRET_RE.test(key.trim())) v(host, 'the agent key is not a secret reference ({{secrets.NAME}} or =camunda.secrets.NAME)', 'Read the key from {{secrets.<NAME>}} or =camunda.secrets.<NAME>; never write a key in the process');
    else if (key !== null) secrets.set(key.trim(), [...(secrets.get(key.trim()) || []), host]);
    if (!m.boundaries(host).some((b) => m.catchesFailedCall(b))) v(host, 'the agent has no FAILED_MODEL_CALL error boundary', 'Attach an error boundary for FAILED_MODEL_CALL');
    if (!(m.headers(host).errorExpression || '').includes(u.FAILED_CALL)) v(host, 'the error expression does not map FAILED_MODEL_CALL, so the boundary never fires', 'Set the errorExpression header to map FAILED_MODEL_CALL to a BPMN error');
  }
  for (const [secret, owners] of secrets) {
    if (owners.length > 1) v(owners[1], `${secret} is used by more than one agent`, 'Give each provider its own secret');
  }
});
