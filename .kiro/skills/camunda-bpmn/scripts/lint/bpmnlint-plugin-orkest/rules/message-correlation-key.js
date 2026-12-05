'use strict';

// GOV-019 Message Correlation Key (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-019', [], (m, v, cfg) => {
  const catching = [...m.els('bpmn:ReceiveTask'), ...m.els('bpmn:IntermediateCatchEvent', 'bpmn:BoundaryEvent').filter((e) => m.hasDefinition(e, 'bpmn:MessageEventDefinition'))];
  for (const e of catching) {
    const def = m.definition(e, 'bpmn:MessageEventDefinition');
    const message = is(e, 'bpmn:ReceiveTask') ? e.messageRef : def && def.messageRef;
    const subscription = (message && u.ext(message, 'zeebe:Subscription')) || u.ext(e, 'zeebe:Subscription');
    if (!subscription || !(subscription.correlationKey || '').trim()) v(e, 'the message catch has no correlation key', 'Add <zeebe:subscription correlationKey="=orderId" /> to the message');
  }
});
