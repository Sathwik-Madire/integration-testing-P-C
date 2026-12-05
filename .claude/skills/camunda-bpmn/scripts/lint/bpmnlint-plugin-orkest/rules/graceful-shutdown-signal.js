'use strict';

// GOV-048 Graceful Shutdown Signal (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-048', ['markers'], (m, v, cfg) => {
  const marker = m.marker('longRunningHeader');
  for (const t of m.els('bpmn:ServiceTask')) {
    const h = m.headers(t);
    if (u.isTrue(h[marker]) && !(h.cancellation_handler || '').trim()) v(t, `the task is marked ${marker}=true but has no cancellation_handler header`, 'Add header cancellation_handler naming the cleanup routine');
  }
});
