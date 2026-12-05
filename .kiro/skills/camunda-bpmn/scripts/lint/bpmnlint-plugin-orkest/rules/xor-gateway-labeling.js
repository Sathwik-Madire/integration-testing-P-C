'use strict';

// GOV-027 XOR Gateway Labeling (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-027', [], (m, v, cfg) => {
  for (const g of m.els('bpmn:ExclusiveGateway')) {
    const outgoing = m.outgoing(g.$parent, g);
    if (outgoing.length < 2) continue;
    if (!(g.name || '').trim().endsWith('?')) v(g, 'the split gateway is not labeled as a question', 'Name the gateway as a question, for example Credit-worthy?');
    for (const f of outgoing) {
      if (!(f.name || '').trim()) v(f, `the outcome flow ${f.id} has no label`, 'Label the flow with its answer, for example Yes or No');
    }
  }
});
