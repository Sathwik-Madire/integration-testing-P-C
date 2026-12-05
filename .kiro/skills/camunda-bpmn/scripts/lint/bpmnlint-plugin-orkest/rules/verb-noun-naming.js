'use strict';

// GOV-026 Verb-Noun Naming (Medium). Explained in the camunda-agentic-ai-governance skill, table in docs/bpmn-linting.md.
const { is } = require('bpmnlint-utils');
const u = require('../lib/model');
const { govRule } = require('../lib/rule');

module.exports = govRule('GOV-026', ['verbs'], (m, v, cfg) => {
  const verbs = new Set(cfg.verbs.map((x) => x.toLowerCase()));
  for (const a of m.els(...u.ACTIVITIES)) {
    const words = (a.name || '').split(/\s+/).filter(Boolean);
    if (words.length < 2) v(a, 'the name does not have a verb and a noun', 'Rename it Verb + Noun, for example Score application');
    else if (!verbs.has(words[0].toLowerCase())) v(a, `the name does not start with a known verb (${words[0]})`, 'Start the name with a verb from the verbs list in governance-config.json, for example Score application');
  }
});
