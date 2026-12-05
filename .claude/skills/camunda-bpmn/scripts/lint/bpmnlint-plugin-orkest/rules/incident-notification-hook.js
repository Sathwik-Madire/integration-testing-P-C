'use strict';

// GOV-041 Incident Notification Hook (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-041', [], (m, v, cfg) => {
  if (!(m.props().incident_notification_target || '').trim()) v(m.process, 'the process has no incident_notification_target property', 'Add a process property incident_notification_target with a webhook URL or Slack topic');
});
