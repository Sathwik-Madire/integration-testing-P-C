# Governance rules: 5. Clean Modeling

Part of the governance rule set (ids and priorities: `rules.json` of the plugin; workflow: [SKILL.md](../SKILL.md)).


| Rule | Priority | Description | Check | Fix |
|---|---|---|---|---|
| Verb-Noun Naming | Medium | Activities must be named using a Verb-Noun pattern for clarity. | Activity name has two or more words and starts with a word from `verbs`. | Rename to Verb + Noun, e.g. "Score application" not "Application processing". |
| XOR Gateway Labeling | High | Every XOR gateway must have a question label and labeled outgoing flows. | Exclusive split gateway name ends with `?` and every outgoing flow is labeled. | Name the gateway as a question ("Credit-worthy?"); label each outgoing flow with the answer ("Yes"/"No"). |
| Complexity Threshold | Medium | Limits the number of flow elements in a single diagram to enforce modularity. | At most `complexityLimit` flow elements in a process. | Extract a section into a Call Activity/subprocess to bring the element count within `complexityLimit`. |
