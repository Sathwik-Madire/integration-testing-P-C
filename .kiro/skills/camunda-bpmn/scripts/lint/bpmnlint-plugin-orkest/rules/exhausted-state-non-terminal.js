'use strict';

// GOV-050 Exhausted State Non-Terminal (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-050', [], (m, v, cfg) => {
  const agents = m.agents();
  if (!agents.length) return;
  const scope = agents[0].$parent;
  const agentSet = new Set(agents);
  for (const host of agents) {
    for (const b of m.boundaries(host).filter((x) => m.catchesFailedCall(x))) {
      const ends = m.reach(scope, m.targets(scope, b), (n) => agentSet.has(n)).filter((n) => is(n, 'bpmn:EndEvent'));
      if (ends.length) v(host, `a model failure reaches the end event ${ends[0].id}`, 'Never end the process on a model failure: go to the next provider or the wait');
    }
  }
  let exhausted = null;
  for (const g of m.nodes(scope).filter((n) => is(n, 'bpmn:ExclusiveGateway'))) {
    if (g.default && m.targets(scope, g).some((t) => agentSet.has(t))) exhausted = g.default.targetRef;
  }
  if (!exhausted) { v(agents[0], "no gateway sends 'no provider left' down a default flow", 'Add the exclusive gateway whose default flow is the exhausted path'); return; }
  const isTimer = (n) => is(n, 'bpmn:IntermediateCatchEvent') && m.hasDefinition(n, 'bpmn:TimerEventDefinition');
  const path = m.reach(scope, [exhausted], isTimer);
  const timers = path.filter(isTimer);
  const alerts = path.filter((n) => is(n, 'bpmn:ServiceTask') || is(n, 'bpmn:SendTask') || is(n, 'bpmn:UserTask'));
  if (!timers.length) v(agents[0], 'the exhausted path has no timer catch event: it must wait, then try again', 'Add the timer catch event (=exhaustedWait) on the exhausted path');
  else if (!m.reach(scope, m.targets(scope, timers[0]), (n) => agentSet.has(n)).some((n) => agentSet.has(n))) v(agents[0], 'after the wait the process never reaches an agent again', 'Reset to the first provider and route back to the first agent');
  if (!alerts.length) v(agents[0], 'the exhausted path has no alert step before the wait', 'Add an alert step so the team hears that every provider is out of quota');
  for (const a of alerts) {
    if (!is(a, 'bpmn:UserTask') && !m.boundaries(a).some((b) => m.hasDefinition(b, 'bpmn:ErrorEventDefinition'))) v(a, 'the alert step has no error boundary', 'Add an error boundary so an unreachable alert target cannot stop the instance');
  }
});
