'use strict';

// GOV-011 Job Retries Backoff (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-011', [], (m, v, cfg) => {
  for (const host of m.agents()) {
    const td = m.taskDefinition(host);
    if (!['1', '2'].includes(String(td && td.retries)) || !(m.headers(host).retryBackoff || '').trim()) v(host, 'the AI Agent host needs retries of 1 or 2 and a retryBackoff header', 'Set retries to 1 or 2 and add header retryBackoff, for example PT30S');
  }
  for (const t of m.els('bpmn:ServiceTask')) {
    if (m.isAgentTool(t)) continue;
    const td = m.taskDefinition(t);
    const h = m.headers(t);
    if (!td || !String(td.retries || '').trim()) v(t, 'the task definition has no retries value', 'Set retries on the task definition, for example 3');
    else if (!((h.retry_policy || '').toLowerCase() === 'exponential' || h.retryBackoff)) v(t, 'no exponential backoff: neither retry_policy=exponential nor retryBackoff is set', 'Add header retry_policy = exponential (a connector task uses retryBackoff, for example PT30S)');
  }
});
