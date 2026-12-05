'use strict';

// Structural rule (not a governance rule): every element can be reached from a start event of its scope.
const { is } = require('bpmnlint-utils');
const { graphOf, reach, isScope } = require('../lib/structure');

/** The elements of a scope no token can reach; compensation handlers and boundary events of such an element are not listed. */
function unreachable(scope) {
  const graph = graphOf(scope);
  if (!graph.roots.length) return []; // a scope without a start event is reported by start-event-required
  const live = reach(graph, graph.roots);
  return graph.nodes.filter((n) => !live.has(n) && !n.isForCompensation && !(is(n, 'bpmn:BoundaryEvent') && !live.has(n.attachedToRef)));
}

/** A sub-process that is itself unreachable is reported once, not once more for each element inside. */
function dead(scope) {
  const parent = scope.$parent;
  if (!parent || !isScope(parent)) return false;
  return unreachable(parent).includes(scope) || dead(parent);
}

module.exports = function () {
  function check(scope, reporter) {
    if (!isScope(scope) || dead(scope)) return;
    for (const node of unreachable(scope)) reporter.report(node.id, 'No start event leads to this element: connect it to the flow or remove it');
  }
  return { check };
};
