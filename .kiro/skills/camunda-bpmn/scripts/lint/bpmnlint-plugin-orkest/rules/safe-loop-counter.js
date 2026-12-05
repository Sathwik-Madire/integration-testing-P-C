'use strict';

// GOV-018 Safe Loop Counter (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-018', ['loopCounterVariables'], (m, v, cfg) => {
  // Documented exception: the provider-fallback loops carry providerIdx and waitCycles (camunda-ai-agents references/provider-fallback.md).
  const counters = new Set(cfg.loopCounterVariables);
  for (const scope of m.scopes()) {
    const edges = m.graph(scope);
    const order = [...edges.keys()];
    for (const group of u.loops(edges)) {
      const members = new Set(group);
      const written = new Set();
      group.forEach((n) => m.written(n).forEach((w) => written.add(w)));
      const inside = m.flows(scope).filter((f) => members.has(f.sourceRef));
      const conditions = inside.map((f) => (f.conditionExpression && f.conditionExpression.body) || '').join(' ');
      const hasExit = inside.some((f) => !members.has(f.targetRef));
      const counted = [...written].some((w) => counters.has(w)) && [...counters].some((c) => conditions.includes(c));
      if (!(hasExit && counted)) {
        const first = [...group].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
        v(first, 'a loop has no counter that bounds it or no way out', 'Add a counter variable (for example loopCount) that is written in the loop and checked in a gateway condition that leaves the loop');
      }
    }
  }
});
