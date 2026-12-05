'use strict';

// GOV-037 Dead Lane Detection (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-037', [], (m, v, cfg) => {
  for (const set of m.process.laneSets || []) {
    for (const lane of set.lanes || []) {
      if (!(lane.flowNodeRef || []).length) v(lane, `the lane '${lane.name || lane.id}' holds no task or event`, 'Assign a task or event to the lane, or remove it');
    }
  }
});
