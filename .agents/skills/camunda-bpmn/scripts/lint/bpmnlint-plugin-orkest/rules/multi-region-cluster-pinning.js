'use strict';

// GOV-014 Multi-Region Cluster Pinning (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-014', ['regions'], (m, v, cfg) => {
  const props = m.props();
  const regions = cfg.regions;
  const primary = props.primary_region || '', failover = props.failover_region || '';
  for (const [key, value] of [['primary', primary], ['failover', failover]]) {
    if (!regions.includes(value)) v(m.process, `process property ${key}_region is missing or not one of the configured regions`, `Add a process property ${key}_region with one of ${regions.join(', ')}`);
  }
  if (primary && primary === failover) v(m.process, 'the failover region equals the primary region', 'Choose a different failover_region');
});
