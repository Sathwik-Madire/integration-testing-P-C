'use strict';

// GOV-036 Subprocess Boundary Check (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-036', [], (m, v, cfg) => {
  for (const sp of m.els('bpmn:SubProcess')) {
    if (sp.$type !== 'bpmn:SubProcess' || sp.triggeredByEvent) continue;
    const errorEnd = (sp.flowElements || []).some((e) => is(e, 'bpmn:EndEvent') && m.hasDefinition(e, 'bpmn:ErrorEventDefinition'));
    if (errorEnd && !m.boundaries(sp).some((b) => m.hasDefinition(b, 'bpmn:ErrorEventDefinition'))) v(sp, 'the sub-process ends with an error but has no error boundary event on it', 'Attach an error boundary event to the sub-process so the parent can handle the failure');
  }
});
