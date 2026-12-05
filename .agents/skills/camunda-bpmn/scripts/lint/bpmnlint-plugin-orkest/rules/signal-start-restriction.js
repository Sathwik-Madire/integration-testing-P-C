'use strict';

// GOV-015 Signal Start Restriction (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-015', ['adminProcessIdPrefixes'], (m, v, cfg) => {
  const signals = m.els('bpmn:StartEvent').filter((s) => m.hasDefinition(s, 'bpmn:SignalEventDefinition'));
  if (!cfg.adminProcessIdPrefixes.some((p) => (m.process.id || '').startsWith(p))) {
    for (const s of signals) v(s, 'a signal start event is used outside the Admin process namespace', 'Move the process into the Admin namespace (process id prefix from adminProcessIdPrefixes) or use a message start event');
  }
});
