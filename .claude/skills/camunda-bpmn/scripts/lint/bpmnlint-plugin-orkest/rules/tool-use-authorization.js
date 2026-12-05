'use strict';

// GOV-010 Tool-Use Authorization (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-010', ['markers'], (m, v, cfg) => {
  const marker = m.marker('agentToolUseHeader');
  for (const t of m.headerAiTasks()) {
    const h = m.headers(t);
    if (u.isTrue(h[marker]) && !(h.authorized_tools || '').trim()) v(t, 'the agent uses tools but has no authorized_tools header', 'Add header authorized_tools listing the tools the agent may call');
  }
  for (const host of m.agents()) {
    const incoming = new Set(m.flows(host).map((f) => f.targetRef));
    const tools = m.nodes(host).filter((n) => !is(n, 'bpmn:BoundaryEvent') && !incoming.has(n));
    const listed = new Set((m.headers(host).authorized_tools || '').split(/[,\s]+/).filter(Boolean));
    const ids = new Set(tools.map((t) => t.id));
    if (!tools.length) v(host, 'the agent has no tool: its tool scope is empty', 'Model each tool the agent may call as a root activity inside the ad-hoc sub-process');
    if (listed.size !== ids.size || [...listed].some((x) => !ids.has(x))) v(host, 'header authorized_tools is missing or does not list exactly the agent tools', 'Add header authorized_tools with the ids of the tools inside the agent, comma separated');
    for (const tool of tools) {
      if (!(tool.documentation || []).length) v(tool, 'the tool has no documentation, so its scope is not stated', 'Add a bpmn:documentation that says what the tool does and when to call it');
    }
  }
});
