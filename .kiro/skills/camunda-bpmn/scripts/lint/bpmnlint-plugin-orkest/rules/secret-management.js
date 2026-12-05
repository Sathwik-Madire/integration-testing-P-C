'use strict';

// GOV-025 Secret Management (Critical). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-025', [], (m, v, cfg) => {
  const SUFFIXES = ['apikey', 'secret', 'secretkey', 'accesskey', 'password', 'passwd', 'token', 'credential', 'credentials', 'authorization', 'bearertoken', 'jsonkey'];
  const sensitive = (key) => { const last = String(key || '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, ''); return SUFFIXES.some((s) => last.endsWith(s)); };
  const secretOk = (value) => {
    const t = String(value).trim();
    if (!t || u.SECRET_RE.test(t)) return true;
    return !!t.match(u.SECRET_INNER_RE) && ['', 'bearer', 'basic'].includes(t.replace(u.SECRET_INNER_RE, '').trim().toLowerCase());
  };
  for (const e of m.els(...u.ACTIVITIES, 'bpmn:IntermediateThrowEvent', 'bpmn:StartEvent', 'bpmn:EndEvent')) {
    for (const [kind, mapping] of [['header', m.headers(e)], ['input', m.inputs(e)]]) {
      for (const [key, value] of Object.entries(mapping)) {
        if (sensitive(key) && !secretOk(value)) v(e, `the ${kind} ${key} holds a value that is not a secret reference`, 'Use {{secrets.NAME}} (8.8/8.9) or =camunda.secrets.NAME (8.10) instead of the literal value; never write a key in the process');
      }
    }
  }
});
