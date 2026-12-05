'use strict';

// GOV-031 Parallel Gateway Balance (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-031', [], (m, v, cfg) => {
  for (const scope of m.scopes()) {
    const edges = m.graph(scope);
    const incoming = new Map();
    for (const dsts of edges.values()) for (const d of dsts) incoming.set(d, (incoming.get(d) || 0) + 1);
    const gateways = new Set(m.nodes(scope).filter((n) => is(n, 'bpmn:ParallelGateway')));
    for (const g of gateways) {
      const branches = edges.get(g) || [];
      if (branches.length < 2) continue;
      const sets = branches.map((t) => new Set(m.reach(scope, [t])));
      const common = [...sets[0]].filter((n) => sets.every((s) => s.has(n)));
      if (!common.some((c) => gateways.has(c) && (incoming.get(c) || 0) > 1)) v(g, 'the parallel split has no parallel join that merges all its branches', 'Add a parallel join gateway that merges every branch of the split');
    }
  }
});
