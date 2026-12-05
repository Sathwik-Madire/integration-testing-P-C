'use strict';

// GOV-034 Process Versioning Tag (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-034', ['processVersionPattern'], (m, v, cfg) => {
  if (!new RegExp(cfg.processVersionPattern).test(m.props().process_version || '')) {
    v(m.process, 'the process has no process_version property in semantic-version form', 'Add <zeebe:property name="process_version" value="v1.0.0" /> to the process extension properties and bump it on every deploy');
  }
});
