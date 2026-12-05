'use strict';

// GOV-022 Private Connector Enforcement (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-022', ['approvedConnectorTemplatePrefixes', 'approvedConnectorTemplates'], (m, v, cfg) => {
  const prefixes = cfg.approvedConnectorTemplatePrefixes, listed = cfg.approvedConnectorTemplates;
  for (const e of m.els('bpmn:ServiceTask', 'bpmn:SendTask', 'bpmn:AdHocSubProcess', 'bpmn:IntermediateThrowEvent', 'bpmn:StartEvent')) {
    if (!m.template(e) && !m.taskType(e).startsWith('io.camunda:')) continue;
    const id = m.template(e) || m.taskType(e);
    if (!listed.includes(id) && !prefixes.some((p) => id.startsWith(p))) v(e, `connector ${id} is not approved`, 'Use a connector id that starts with one of approvedConnectorTemplatePrefixes or is listed in approvedConnectorTemplates');
  }
});
