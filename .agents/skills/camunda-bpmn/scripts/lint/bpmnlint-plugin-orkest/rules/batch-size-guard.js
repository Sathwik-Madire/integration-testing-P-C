'use strict';

// GOV-046 Batch Size Guard (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-046', ['markers', 'batchJobTypeMarkers'], (m, v, cfg) => {
  const marker = m.marker('batchHeader');
  const words = cfg.batchJobTypeMarkers.map((k) => k.toLowerCase());
  for (const t of m.els('bpmn:ServiceTask')) {
    const batch = u.isTrue(m.headers(t)[marker]) || words.some((k) => m.taskType(t).toLowerCase().includes(k));
    if (batch && !u.positiveInt(m.headers(t).max_batch_size)) v(t, 'the batch task has no max_batch_size header', 'Add header max_batch_size with a bounded positive whole number, for example 500');
  }
});
