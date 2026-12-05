'use strict';

// GOV-004 Semantic Cache Toggle (Low). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-004', [], (m, v, cfg) => {
  // No connector field for caching: header use_semantic_cache on the AI task or host.
  for (const t of m.aiTasks()) {
    if (!['true', 'false'].includes((m.headers(t).use_semantic_cache || '').toLowerCase())) v(t, 'use_semantic_cache is missing or not true/false', 'Add header use_semantic_cache = true or false');
  }
});
