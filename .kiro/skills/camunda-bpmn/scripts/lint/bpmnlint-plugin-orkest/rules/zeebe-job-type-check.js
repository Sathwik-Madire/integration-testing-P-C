'use strict';

// GOV-021 Zeebe Job Type Check (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-021', [], (m, v, cfg) => {
  for (const t of m.els('bpmn:ServiceTask', 'bpmn:SendTask')) {
    if (!m.taskType(t)) v(t, 'the task has no job type', 'Set zeebe:taskDefinition type to a namespaced job type, for example io.myorg:my-service');
  }
  for (const e of m.all()) {
    const legacy = Object.keys(e.$attrs || {}).filter((k) => /^camunda:(class|delegateExpression|expression|topic)$/.test(k));
    if (legacy.length) v(e, `the element uses the Camunda 7 attribute ${legacy[0].slice(8)}`, 'Replace it with a zeebe:taskDefinition job type');
  }
});
