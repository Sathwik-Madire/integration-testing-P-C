# Camunda 8.10 notes for the decision matrix

## Contents

- Notes

## Notes

Apply these when the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` is 8.10; the 8.8 and 8.9 rows keep the SKILL.md matrix unchanged.

- **AI/LLM steps:** on 8.10, the AI Agent connector uses the native v2 templates (ids: `agentTemplate` in the versions file) (provider SDKs, extended thinking, prompt caching, Microsoft Foundry / Bedrock Mantle backends, a Camunda-provided LLM on SaaS). An LLM step that is an *agent* (it picks tools) still routes to **camunda-ai-agents**. An agent that runs **outside** Camunda (LangGraph, CrewAI) is modeled as a service task with `<zeebe:agentDefinition agentType="external" />` and reports through the Agent Instance API. Record that as a `workerBindings[]` entry with `decision: job-worker`.
- **Process-as-tool:** when a requirement asks for a process to be callable by an external LLM or MCP client, use the OOTB MCP start event template on a message start event (find its id with `c8ctl element-template search "mcp"`), and record it in `connectorBindings[]`.
- **Chat (Slack/Teams):** for sending, or for starting or continuing a process from a chat message, check the OOTB options first (step 1). Use the standard Slack or Microsoft Teams connector, or the 8.10 **App Integrations** connector (maturity and when to pick it: **camunda-connectors**, its 8.10 notes). Either choice goes in `connectorBindings[]` (`ootb`). 
- **Cloud storage (S3 / Azure Blob / GCS):** the 8.10 storage connectors create objects straight from variables (JSON/text/CSV/binary inline). A "serialize and upload" step is therefore `ootb`, not a job worker.
- **Document extraction:** 8.10 IDP supports **ABBYY** as an extraction provider alongside the existing ones. A requirement to extract data from documents goes to IDP (an OOTB capability) before a custom worker. Record the provider choice as an OPEN question if the BRD doesn't name one.
- **Custom templates with several operations:** use `steps` + `presets` (8.10) in one template instead of one template per operation. See **camunda-connectors-development**.
- **Credentials:** connectors keep `{{secrets.*}}`. Worker-backed tasks on 8.10 can receive secrets via `=camunda.secrets.*` input mappings instead of app-side configuration.
- **Template versions follow the target cluster.** Run `search`/`info` with `--engine-version` set to the cluster's `templateEngineVersion` (the BPMN's `executionPlatformVersion`).
