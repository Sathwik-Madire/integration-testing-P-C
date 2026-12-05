'use strict';

// GOV-016 Mandatory Boundary Error (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-016', [], (m, v, cfg) => {
  const agentIds = new Set(m.agents());
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t)) continue;
    if (!m.boundaries(t).some((b) => m.hasDefinition(b, 'bpmn:ErrorEventDefinition'))) v(t, 'the service task has no error boundary event', 'Attach an error boundary event and route it to a recovery or dead-letter step');
  }
  for (const host of m.agents()) {
    const scope = host.$parent;
    const failed = m.boundaries(host).filter((b) => m.catchesFailedCall(b));
    if (!failed.length) v(host, 'the AI Agent host has no FAILED_MODEL_CALL error boundary event', 'Attach an error boundary for FAILED_MODEL_CALL and route it to the step that switches to the next provider');
    for (const b of failed) {
      const ends = m.reach(scope, m.targets(scope, b), (n) => agentIds.has(n)).filter((n) => is(n, 'bpmn:EndEvent'));
      if (ends.length) v(host, `the FAILED_MODEL_CALL path reaches the end event ${ends[0].id}: a model failure must go to the next provider or the wait`, 'Route the boundary to the next provider or to the exhausted wait, never to an end event');
    }
  }
});
