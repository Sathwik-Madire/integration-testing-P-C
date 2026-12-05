'use strict';

// Structural rule (not a governance rule): a parallel join that one choice of an exclusive or event-based gateway leaves waiting.
// An inclusive join is not checked: Zeebe completes it as soon as no token can still reach it.
const { is, isAny } = require('bpmnlint-utils');
const { graphOf, reach, isScope } = require('../lib/structure');

// an end event that cancels its scope also removes the token waiting at the join, so nothing is left hanging
const CANCELS = ['bpmn:TerminateEventDefinition', 'bpmn:ErrorEventDefinition', 'bpmn:EscalationEventDefinition'];
const cancels = (node) => is(node, 'bpmn:EndEvent') && (node.eventDefinitions || []).some((d) => isAny(d, CANCELS));

/** A gateway and the flow it leaves empty when it goes another way, so that the join waits for ever; or null. */
function starvedBy(graph, join) {
  const base = reach(graph, graph.roots, { blocked: [join] });
  const inputs = graph.flows.filter((f) => f.targetRef === join && base.has(f.sourceRef));
  if (inputs.length < 2) return null;
  for (const gateway of base) {
    if (gateway === join || !isAny(gateway, ['bpmn:ExclusiveGateway', 'bpmn:EventBasedGateway'])) continue;
    const branches = graph.flows.filter((f) => f.sourceRef === gateway);
    if (branches.length < 2) continue;
    const elsewhere = reach(graph, graph.roots, { blocked: [join, gateway] });
    for (const taken of branches) {
      const without = reach(graph, graph.roots, { blocked: [join], without: taken });
      // the inputs that only this branch can feed
      const only = inputs.filter((f) => f === taken || !without.has(f.sourceRef));
      if (!only.length || only.length === inputs.length) continue;
      for (const other of branches) {
        if (other === taken) continue;
        const after = reach(graph, [other.targetRef], { blocked: [join] });
        // a way back to the choice can still take the first branch later
        if (after.has(gateway) || [...after].some(cancels)) continue;
        const fed = inputs.some((f) => !only.includes(f) && (f === other || after.has(f.sourceRef) || elsewhere.has(f.sourceRef)));
        if (fed) return { gateway, other, never: only[0] };
      }
    }
  }
  return null;
}

module.exports = function () {
  function check(scope, reporter) {
    if (!isScope(scope)) return;
    const graph = graphOf(scope);
    for (const join of graph.nodes) {
      if (!is(join, 'bpmn:ParallelGateway') || graph.flows.filter((f) => f.targetRef === join).length < 2) continue;
      const found = starvedBy(graph, join);
      if (found) {
        reporter.report(join.id, `Deadlock: this parallel join waits for every incoming flow, but ${found.gateway.id} takes only one way: `
          + `after ${found.other.id} nothing arrives on ${found.never.id}. Merge the alternative branches with an exclusive gateway before the join`);
      }
    }
  }
  return { check };
};
