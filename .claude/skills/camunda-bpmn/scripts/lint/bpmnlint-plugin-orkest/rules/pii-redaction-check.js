'use strict';

// GOV-002 PII Redaction Check (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-002', [], (m, v, cfg) => {
  // The connector has no redaction field: the rule reads the headers data_sensitivity and redact_pii on the AI task or host.
  for (const t of m.aiTasks()) {
    const h = m.headers(t);
    if ((h.data_sensitivity || '').toLowerCase() === 'high' && !u.isTrue(h.redact_pii)) v(t, 'data_sensitivity is high but redact_pii is not true', 'Add header redact_pii = true whenever data_sensitivity is high');
  }
});
