# Governance rules: 9. Provider Fallback

Part of the governance rule set (ids and priorities: `rules.json` of the plugin; workflow: [SKILL.md](../SKILL.md)). These two rules apply only when the process has an AI Agent sub-process (`has.aiAgentSubprocess`). The chain they describe is in `camunda-ai-agents` (its provider-fallback reference); check [9b] of `graph_check.py` verifies the same facts.


| Rule | Priority | Description | Check | Fix |
|---|---|---|---|---|
| Provider Fallback Declared | Medium | An agentic process declares its model providers in order and has one AI Agent sub-process per provider, so a provider that runs out of quota does not stop the workflow. | Each AI Agent host has its own `{{secrets.NAME}}` or `=camunda.secrets.NAME` key (v1 `provider.<type>.authentication.apiKey`; v2 `provider.<type>.backend.<backend>.apiKey`, required only for the key-based backend, not for Foundry, Bedrock Mantle, Vertex AI or custom), a `FAILED_MODEL_CALL` boundary and an error expression that maps it; at most 4 hosts. | Generate one agent copy per provider from the bindings, each with its own secret, boundary and error expression, and a step that switches to the next provider. |
| Exhausted State Non-Terminal | High | When every provider has failed, the process alerts the team and waits, then tries again from the first provider. A model failure never reaches an end event (error or terminate). | Every `FAILED_MODEL_CALL` path reaches an agent or the wait, never an end event; the default flow reaches an alert (with error boundary), a timer and an agent again. | Route "no provider left" to the alert, then the timer (`exhaustedWait`), then reset the provider index; never route it to an end event. |
