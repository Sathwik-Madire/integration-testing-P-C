'use strict';

// GOV-042 SLA Metadata Declaration (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-042', [], (m, v, cfg) => {
  if (!u.ISO_DURATION_RE.test((m.props().sla_duration || '').trim())) v(m.process, 'the process has no sla_duration property with a valid ISO 8601 duration', 'Add <zeebe:property name="sla_duration" value="PT4H" /> to the process extension properties');
});
