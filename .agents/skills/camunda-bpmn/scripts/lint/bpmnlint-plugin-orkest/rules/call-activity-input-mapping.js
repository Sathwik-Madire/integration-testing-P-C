'use strict';

// GOV-038 Call Activity Input Mapping (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-038', [], (m, v, cfg) => {
  for (const c of m.els('bpmn:CallActivity')) {
    const ce = u.ext(c, 'zeebe:CalledElement');
    if (!ce || ce.propagateAllChildVariables !== false || !Object.keys(m.inputs(c)).length) v(c, 'the call activity does not map its variables explicitly', 'Set propagateAllChildVariables="false" and define zeebe:input and zeebe:output mappings');
  }
});
