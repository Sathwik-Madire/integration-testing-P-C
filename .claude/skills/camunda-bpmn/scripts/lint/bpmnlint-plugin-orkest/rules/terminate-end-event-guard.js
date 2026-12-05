'use strict';

// GOV-032 Terminate End Event Guard (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-032', [], (m, v, cfg) => {
  for (const e of m.els('bpmn:EndEvent')) {
    const p = e.$parent;
    if (m.hasDefinition(e, 'bpmn:TerminateEventDefinition') && p.$type === 'bpmn:SubProcess' && !p.triggeredByEvent) v(e, 'a terminate end event is used inside an embedded sub-process', 'Use a none end event (or an error end event if the failure must reach the parent)');
  }
});
