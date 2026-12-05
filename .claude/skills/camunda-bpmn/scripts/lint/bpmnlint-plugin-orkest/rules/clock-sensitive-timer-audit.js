'use strict';

// GOV-047 Clock-Sensitive Timer Audit (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-047', [], (m, v, cfg) => {
  for (const e of m.all()) {
    for (const d of m.definitions(e).filter((x) => is(x, 'bpmn:TimerEventDefinition'))) {
      const date = d.timeDate && d.timeDate.body;
      if (date !== undefined && !String(date).trim().startsWith('=')) v(e, 'the timer uses a fixed date and time', 'Use a duration or cycle, or an expression computed at run time; a fixed date needs a review before deployment');
    }
  }
});
