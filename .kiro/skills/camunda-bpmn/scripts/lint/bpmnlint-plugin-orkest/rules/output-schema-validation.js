'use strict';

// GOV-006 Output Schema Validation (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-006', [], (m, v, cfg) => {
  for (const t of m.headerAiTasks()) {
    if (!m.headers(t).response_schema_id) v(t, 'no response_schema_id header', 'Add header response_schema_id referencing a registered JSON schema');
  }
  for (const host of m.agents()) {
    const kind = (m.agentInput(host, 'data.response.format.type') || 'text').toLowerCase();
    const schema = m.agentInput(host, 'data.response.format.schema');
    if (kind === 'json' && schema) continue;
    if (kind !== 'json' && m.headers(host).response_schema_id) continue; // a provider without a JSON mode keeps text; the schema is registered under this header
    v(host, 'the response has no JSON schema (data.response.format.type=json with data.response.format.schema, or header response_schema_id when the provider has no JSON mode)', 'Set data.response.format.schema to a FEEL context literal such as ={ type: "object", properties: { ... } }, or add header response_schema_id');
  }
});
