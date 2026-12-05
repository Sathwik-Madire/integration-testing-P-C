# Agentic AI Governance Rules

The governance rules for Camunda 8 BPMN processes. The bpmnlint plugin `.claude/skills/camunda-bpmn/scripts/lint/bpmnlint-plugin-orkest` enforces them; the files of this skill explain each rule (description, exact check, fix) so you can edit the BPMN XML to satisfy it. Each rule has a business **Priority** (Critical / High / Medium / Low); Critical and High fail the build. `rules.json` of the plugin lists id, name and priority of every rule.

Most rules check `zeebe:taskHeaders` (Extensions, Headers panel in the modeler) or `zeebe:taskDefinition` (Task Definition type and retries). Header values below are placeholders to replace with project values:

```xml
<bpmn:serviceTask id="Task_ScoreApplication" name="Score application">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="<namespaced job type>" retries="3" />
    <zeebe:taskHeaders>
      <zeebe:header key="max_tokens" value="<positive integer>" />
      <zeebe:header key="model_version" value="<exact model version tag>" />
      <zeebe:header key="agent_role" value="Analyst" />
      <zeebe:header key="min_confidence" value="<0 to 1>" />
    </zeebe:taskHeaders>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

## Template generations (v1 and v2)

The AI Agent connector has two template generations: v1 (legacy job-worker template) and v2 (native template). The project's version row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` names the one it builds with (`agentTemplate.generation`); the plugin tells them apart by the host's job type (`lib/agent-job-types.json`). It reads each connector field at the path of the host's own generation: a path of the other generation counts as missing. Every rule applies to both generations; only the field paths differ (GOV-001, GOV-003, GOV-007, GOV-017, GOV-025, GOV-049). Header-based rules (`agent_role`, `authorized_tools`, `prompt_registry_id`, ...) and the `data.*` fields (`data.limits.maxModelCalls`, `data.memory.contextWindowSize`, `data.response.format.*`) are identical. Paths with sources: `camunda-ai-agents` references/governance-fields.md.

## What no rule checks

v2 offers controls that no GOV rule checks (OAuth 2.0 client credentials and Entra ID on custom endpoints, thinking and effort, prompt caching, the Processes MCP server and MCP start event, Operate agent visibility); the docs give no governance threshold for them. The review for them is in `camunda-security-review` references/agentic-ai-review.md. The tool-contract checks of newer templates (`agent-fromai-contract` and others) belong to `bpmnlint-plugin-camunda-compat`, not to the governance plugin.
