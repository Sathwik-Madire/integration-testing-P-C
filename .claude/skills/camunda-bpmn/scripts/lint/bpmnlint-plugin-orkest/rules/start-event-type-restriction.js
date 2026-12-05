'use strict';

// GOV-033 Start Event Type Restriction (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-033', [], (m, v, cfg) => {
  // Only event sub-processes: an embedded sub-process needs a blank start event (bpmnlint sub-process-blank-start-event).
  for (const sp of m.els('bpmn:SubProcess').filter((s) => s.triggeredByEvent)) {
    for (const e of (sp.flowElements || []).filter((x) => is(x, 'bpmn:StartEvent'))) {
      if (!m.definitions(e).length) v(e, 'the start event of an event sub-process has no event definition', 'Add a message, timer, signal or error definition to the start event');
    }
  }
});
