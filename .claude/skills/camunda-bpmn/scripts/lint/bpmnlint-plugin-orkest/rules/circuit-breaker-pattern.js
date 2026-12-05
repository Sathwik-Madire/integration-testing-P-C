'use strict';

// GOV-044 Circuit Breaker Pattern (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-044', ['markers', 'externalApiJobTypePrefixes'], (m, v, cfg) => {
  const marker = m.marker('externalApiHeader');
  for (const t of m.els('bpmn:ServiceTask')) {
    const h = m.headers(t);
    if (u.isTrue(h[marker]) || cfg.externalApiJobTypePrefixes.some((p) => m.taskType(t).startsWith(p))) {
      if (!(u.isTrue(h.circuit_breaker_enabled) && u.positiveInt(h.failure_threshold))) v(t, 'the external call has no circuit-breaker headers', 'Add headers circuit_breaker_enabled = true and failure_threshold (for example 5)');
    }
  }
});
