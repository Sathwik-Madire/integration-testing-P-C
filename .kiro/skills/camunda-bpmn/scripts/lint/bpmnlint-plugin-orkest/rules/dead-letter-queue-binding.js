'use strict';

// GOV-040 Dead Letter Queue Binding (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-040', [], (m, v, cfg) => {
  const agentIds = new Set(m.agents());
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t)) continue;
    const scope = t.$parent;
    for (const b of m.boundaries(t).filter((x) => m.hasDefinition(x, 'bpmn:ErrorEventDefinition'))) {
      const starts = m.targets(scope, b);
      const reached = m.reach(scope, starts);
      const bad = reached.some((n) => is(n, 'bpmn:EndEvent') && (m.hasDefinition(n, 'bpmn:ErrorEventDefinition') || m.hasDefinition(n, 'bpmn:TerminateEventDefinition')));
      if ((starts.length && is(starts[0], 'bpmn:EndEvent')) || bad) v(t, 'the error path ends the process at once instead of reaching a dead-letter or recovery step', 'Route the error boundary to a step that keeps the failed payload (dead-letter) before any end event, and do not end in an error or terminate end event');
    }
  }
  for (const host of m.agents()) {
    const scope = host.$parent;
    for (const b of m.boundaries(host).filter((x) => m.catchesFailedCall(x))) {
      const reached = m.reach(scope, m.targets(scope, b), (n) => agentIds.has(n));
      if (!reached.some((n) => is(n, 'bpmn:IntermediateCatchEvent') && m.hasDefinition(n, 'bpmn:TimerEventDefinition'))) v(host, 'no alert plus timed wait can be reached after the model providers fail', "Route 'no provider left' to an alert step and a timer catch event, then back to the first provider");
    }
  }
});
