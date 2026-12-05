'use strict';

// GOV-012 Compensation Handler (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-012', ['markers', 'mutationVerbs'], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t) || !m.isMutation(t)) continue;
    if (!m.boundaries(t).some((b) => m.hasDefinition(b, 'bpmn:CompensateEventDefinition'))) v(t, 'the task changes data (marker is_mutation or a mutation verb in its job type) but has no compensation boundary event', 'Attach a compensation boundary event wired to a compensation handler');
  }
});
