'use strict';

// GOV-024 Call Activity Versioning (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-024', [], (m, v, cfg) => {
  for (const c of m.els('bpmn:CallActivity')) {
    const ce = u.ext(c, 'zeebe:CalledElement');
    if (!ce || !ce.processId) v(c, 'the call activity names no child process', 'Set zeebe:calledElement processId');
    else if (!Object.prototype.hasOwnProperty.call(ce, 'propagateAllChildVariables')) v(c, 'propagateAllChildVariables is not set explicitly', 'Set propagateAllChildVariables on zeebe:calledElement (false)');
    else if (ce.bindingType !== undefined && !['latest', 'deployment', 'versionTag'].includes(ce.bindingType)) v(c, 'the binding type is not latest, deployment or versionTag', 'Use bindingType latest, deployment or versionTag');
  }
});
