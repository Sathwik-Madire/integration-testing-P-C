'use strict';

// GOV-030 Human-in-the-Loop (HITL) Fallback (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-030', [], (m, v, cfg) => {
  const agents = new Set(m.agents());
  for (const t of m.aiTasks()) {
    const scope = t.$parent;
    const ahead = m.reach(scope, m.targets(scope, t), (n) => agents.has(n), false);
    const handled = ahead.some((n) => is(n, 'bpmn:ExclusiveGateway')
      && m.outgoing(scope, n).some((f) => /low_confidence/.test((f.conditionExpression && f.conditionExpression.body) || '')));
    if (!handled) v(t, 'no gateway after the AI task handles a low_confidence result', 'Route the output through an exclusive gateway with a low_confidence branch to a human review task');
  }
});
