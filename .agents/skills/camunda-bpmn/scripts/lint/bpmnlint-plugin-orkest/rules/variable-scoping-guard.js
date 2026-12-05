'use strict';

// GOV-013 Variable Scoping Guard (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-013', [], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t)) continue;
    const h = m.headers(t);
    const hasOutput = Object.keys(m.outputs(t)).length > 0 || 'resultVariable' in h || 'resultExpression' in h;
    if (!Object.keys(m.inputs(t)).length || !hasOutput) v(t, 'the task does not map its input and output variables explicitly', 'Define zeebe:input and zeebe:output (or a result variable) instead of sharing every process variable');
  }
});
