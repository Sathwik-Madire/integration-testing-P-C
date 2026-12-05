'use strict';

// GOV-020 User Task Candidate Groups (High). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-020', [], (m, v, cfg) => {
  for (const t of m.els('bpmn:UserTask')) {
    const ad = u.ext(t, 'zeebe:AssignmentDefinition');
    if (ad && (ad.assignee || '').trim()) v(t, 'the user task is assigned to a named person', 'Use candidateGroups (for example ops-team) instead of an assignee');
    else if (!ad || !(ad.candidateGroups || '').trim()) v(t, 'the user task has no candidate groups', 'Add zeebe:assignmentDefinition with candidateGroups, for example ops-team');
  }
});
