'use strict';

// GOV-023 Idempotency Header (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-023', ['markers', 'mutationVerbs'], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask')) {
    const method = String(m.inputs(t).method || '').trim().replace(/^[="]+|"+$/g, '').toLowerCase();
    if ((['post', 'put', 'patch', 'delete'].includes(method) || m.isMutation(t)) && !(m.headers(t)['idempotency-key'] || '').trim()) {
      v(t, 'the task changes data (POST/PUT, is_mutation or a mutation verb) but has no idempotency-key header', 'Add header idempotency-key with a stable, unique value');
    }
  }
});
