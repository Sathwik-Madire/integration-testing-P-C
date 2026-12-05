'use strict';

// GOV-039 Escalation Handler Required (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-039', [], (m, v, cfg) => {
  // Corrected form: Camunda 8 does not run escalation boundary events on user tasks, so the escalation path is either an escalation
  // boundary event or a non-interrupting timer boundary event (cancelActivity="false") that has an outgoing flow.
  for (const t of m.els('bpmn:UserTask')) {
    const b = m.boundaries(t);
    const timers = b.filter((x) => m.hasDefinition(x, 'bpmn:TimerEventDefinition'));
    const escalates = b.some((x) => m.hasDefinition(x, 'bpmn:EscalationEventDefinition'))
      || timers.some((x) => x.cancelActivity === false && m.outgoing(t.$parent, x).length > 0);
    if (timers.length && !escalates) v(t, 'the user task has a timer boundary but no escalation path (an escalation boundary or a non-interrupting timer with a flow)', 'Add a non-interrupting timer boundary event (cancelActivity=false) wired to a manager-notification task, or an escalation boundary event');
  }
});
