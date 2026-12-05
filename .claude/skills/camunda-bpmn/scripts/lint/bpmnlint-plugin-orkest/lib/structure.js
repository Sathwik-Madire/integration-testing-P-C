'use strict';

/**
 * The flow graph of one scope (a process or a sub-process) as the engine can walk it, for the two structural rules.
 * Besides the sequence flows, a boundary event is reached from its task and a link catch event from the link throw of its name.
 */
const { is, isAny } = require('bpmnlint-utils');

const isScope = (el) => isAny(el, ['bpmn:Process', 'bpmn:SubProcess']);

const linkName = (el) => (el.eventDefinitions || []).find((d) => is(d, 'bpmn:LinkEventDefinition'))?.name;

function graphOf(scope) {
  const elements = scope.flowElements || [];
  const nodes = elements.filter((e) => is(e, 'bpmn:FlowNode'));
  const flows = elements.filter((e) => is(e, 'bpmn:SequenceFlow') && e.sourceRef && e.targetRef);
  const out = new Map(nodes.map((n) => [n, []]));
  const add = (from, to, flow) => out.get(from)?.push({ to, flow });
  for (const f of flows) add(f.sourceRef, f.targetRef, f);
  for (const n of nodes) {
    if (is(n, 'bpmn:BoundaryEvent')) add(n.attachedToRef, n, null);
    if (is(n, 'bpmn:IntermediateThrowEvent') && linkName(n) !== undefined) {
      for (const c of nodes) if (is(c, 'bpmn:IntermediateCatchEvent') && linkName(c) === linkName(n)) add(n, c, null);
    }
  }
  // where a token can first appear: start events and event sub-processes; in an ad-hoc sub-process every activity without a flow into it
  const entered = new Set(flows.map((f) => f.targetRef));
  const roots = is(scope, 'bpmn:AdHocSubProcess')
    ? nodes.filter((n) => !entered.has(n) && !is(n, 'bpmn:BoundaryEvent') && !n.isForCompensation)
    : nodes.filter((n) => is(n, 'bpmn:StartEvent') || n.triggeredByEvent);
  return { nodes, flows, out, roots };
}

/** The nodes reached from `from`; nothing is followed out of a `blocked` node, and the flow `without` is not taken. */
function reach(graph, from, { blocked = [], without = null } = {}) {
  const seen = new Set(from);
  const queue = [...seen];
  while (queue.length) {
    const node = queue.pop();
    if (blocked.includes(node)) continue;
    for (const { to, flow } of graph.out.get(node) || []) {
      if ((without && flow === without) || seen.has(to)) continue;
      seen.add(to);
      queue.push(to);
    }
  }
  return seen;
}

module.exports = { graphOf, reach, isScope };
