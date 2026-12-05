'use strict';

// GOV-035 Link Event Pair Validation (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-035', [], (m, v, cfg) => {
  for (const scope of m.scopes()) {
    const throws = new Map(), catches = new Map();
    for (const e of m.nodes(scope)) {
      const d = m.definition(e, 'bpmn:LinkEventDefinition');
      if (!d) continue;
      const bucket = is(e, 'bpmn:IntermediateThrowEvent') ? throws : is(e, 'bpmn:IntermediateCatchEvent') ? catches : null;
      if (bucket) bucket.set(d.name, [...(bucket.get(d.name) || []), e]);
    }
    for (const [name, events] of throws) {
      const n = (catches.get(name) || []).length;
      if (n !== 1) v(events[0], `link throw '${name}' has ${n} matching catch events (needs exactly one)`, 'Add the missing link catch event with the same name or remove the orphaned link');
    }
    for (const [name, events] of catches) {
      if (!throws.has(name)) v(events[0], `link catch '${name}' has no matching throw event`, 'Add the matching link throw event or remove the orphaned catch');
    }
  }
});
