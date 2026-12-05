# Governance rules: 6. AI & Agentic

Part of the governance rule set (ids and priorities: `rules.json` of the plugin; workflow: [SKILL.md](../SKILL.md)).


| Rule | Priority | Description | Check | Fix |
|---|---|---|---|---|
| Agent Confidence Check | High | AI-driven tasks must have a defined confidence threshold metadata. | Header `min_confidence` (0 to 1) on the host or worker task. | Add header `min_confidence` with a defined threshold, e.g. `0.75`. |
| Human-in-the-Loop (HITL) Fallback | Critical | If an AI task returns low confidence, the next node must handle the fallback path. | A gateway with a `low_confidence` condition follows the AI task or host. | Route the AI task's output through an Exclusive Gateway with a `low_confidence` branch to a human review task. |
