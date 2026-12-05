# Governance fields and headers on the AI Agent host

`python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py` (also run by `bpmn_quality_gate.py` and `graph_check.py` [9]) checks the AI Agent host (`bpmn:adHocSubProcess` with the agent template). The plugin picks the field paths by the host's job type: `io.camunda.agenticai:aiagent-job-worker:1` is **v1** (legacy template, Camunda 8.8/8.9), `io.camunda.agenticai:aiagent:subprocess:2` is **v2** (native template, 8.10); the ids are in the 8.10 reference of this skill, and the generation to apply is the project's `agentTemplate` row. A path of the other generation is not read: a v1 path on a v2 host (or the reverse) counts as missing. Set these when you apply the template and read the exact keys with `c8ctl element-template get-properties <templateId>`; the fix for each finding is in the `camunda-agentic-ai-governance` group files.

Source for every path below: the element templates in https://github.com/camunda/connectors/tree/main/connectors/agentic-ai/connector-aiagent/element-templates (v1 files at template versions 5 = 8.8, 7 = 8.9, 13 = 8.10; `agenticai-ai-agent-subprocess.v2.json`). The Task variant uses the same `provider.*` paths (`agenticai-ai-agent-task.v2.json`), but the governance rules read only the Sub-process host.

## Contents

- Connector fields, v1 and v2 side by side
- Same path in both generations
- Credentials and secret fields
- Headers on the host
- Not confirmed

## Connector fields, v1 and v2 side by side

`<p>` is the provider key. v1 `provider.type`: `anthropic`, `bedrock`, `azureOpenAi`, `google-vertex-ai`, `openai`, `openaiCompatible` (property prefixes `anthropic`, `bedrock`, `azureOpenAi`, `googleVertexAi`, `openai`, `openaiCompatible`). v2 `provider.type`: `anthropic`, `bedrock`, `openai`, `google-gemini` (prefix `googleGemini`), `mistral`, `custom`.

| Rule | Field | v1 path (8.8/8.9) | v2 path (8.10) |
|---|---|---|---|
| GOV-001 | maximum tokens, a positive number | `provider.<p>.model.parameters.maxTokens` (Anthropic, Bedrock, Azure OpenAI); `...maxCompletionTokens` (OpenAI, OpenAI-compatible); `...maxOutputTokens` (Vertex AI) | `provider.<anthropic\|bedrock\|googleGemini>.model.parameters.maxTokens`; OpenAI `provider.openai.api.completions.maxCompletionTokens` or `provider.openai.api.responses.maxOutputTokens` (by `provider.openai.api.type`); Mistral `provider.mistral.parameters.maxTokens` |
| GOV-003 | exact model, never `latest` | `provider.<p>.model.model`; Azure OpenAI `provider.azureOpenAi.model.deploymentName` | `provider.<p>.model.model` (Azure OpenAI is now the OpenAI provider with backend `foundry`: `provider.openai.model.model`); custom `provider.model` |
| GOV-007 | temperature, 0.3 or less when header `deterministic` = true | `provider.<p>.model.parameters.temperature` | `provider.<anthropic\|bedrock\|googleGemini>.model.parameters.temperature`; OpenAI `provider.openai.api.<completions\|responses>.temperature`; Mistral `provider.mistral.parameters.temperature` |
| GOV-017 | provider timeout (ISO 8601) | `provider.<p>.timeouts.timeout`; absent from template version 5 (8.8) and, for Vertex AI, before version 13, so GOV-017 requires only `data.limits.maxModelCalls` there (the host's `zeebe:modelerTemplateVersion` decides) | `provider.<p>.timeouts.timeout` |
| GOV-049, GOV-025 | API key (a secret reference) | `provider.<p>.authentication.apiKey` | `provider.<p>.backend.<backend>.apiKey` or `...backend.<backend>.authentication.apiKey`; Bedrock Converse `provider.bedrock.authentication.apiKey` |

Provider key fields per generation (cited by GOV-049/GOV-025; every one must be a secret reference):

| Provider | v1 | v2 |
|---|---|---|
| Anthropic | `authentication.apiKey` | `backend.anthropic.apiKey` (backend `anthropic-api`); Bedrock Mantle `backend.awsBedrockMantle.authentication.{apiKey,accessKey,secretKey}`; Foundry `backend.foundry.authentication.{apiKey,clientSecret}`; custom `backend.custom.authentication.{apiKey,clientSecret}` |
| OpenAI | `authentication.apiKey` | `backend.openai.apiKey`; Foundry `backend.foundry.authentication.{apiKey,clientSecret}`; custom `backend.custom.authentication.{apiKey,clientSecret}` |
| OpenAI-compatible | `provider.openaiCompatible.authentication.apiKey` | OpenAI backend `custom` (as above) |
| Azure OpenAI | `provider.azureOpenAi.authentication.{apiKey,clientSecret}` | OpenAI backend `foundry` (as above) |
| Bedrock | `authentication.{accessKey,secretKey,apiKey}` (`apiKey` from template version 7) | the same under `provider.bedrock.authentication.*` |
| Google | Vertex AI `provider.googleVertexAi.authentication.jsonKey` | `provider.googleGemini.backend.googleGeminiApi.apiKey`; Vertex `backend.googleVertexAi.authentication.jsonKey` |
| Mistral | not available | `provider.mistral.backend.mistral.apiKey`; custom `backend.custom.authentication.*` |

## Same path in both generations

- `data.limits.maxModelCalls` (GOV-017): the template default is 10.
- `data.memory.contextWindowSize` (GOV-008): a number from 1 to 20 (template default 20).
- `data.response.format.type` = `json` with `data.response.format.schema`, or header `response_schema_id` when the provider has no JSON mode (GOV-006).
- `data.memory.storage.type`: `in-process`, `camunda-document`, `aws-agentcore` (v1 template version 13 and v2), `custom`.
- `data.events.behavior`: `WAIT_FOR_TOOL_CALL_RESULTS` or `INTERRUPT_TOOL_CALLS`.

## Credentials and secret fields

GOV-025 treats any host input whose last path segment ends with `apiKey`, `secret`, `secretKey`, `accessKey`, `password`, `token`, `credential(s)`, `authorization`, `bearerToken` or `jsonKey` as a secret: the value must be `{{secrets.NAME}}` or the whole-value `=camunda.secrets.NAME`. v2 adds `clientSecret` (Entra ID and OAuth 2.0 client credentials), Bedrock Mantle keys and `jsonKey` of Vertex AI. Use `{{secrets.NAME}}` on 8.8/8.9; `=camunda.secrets.NAME` (centralized secrets) exists on 8.10 only.

## Headers on the host

Headers on the host (`zeebe:taskHeaders`; the connector has no field for these) are the same for both generations:

| Header | Rule | Value |
|---|---|---|
| `agent_role` | GOV-009 | the agent's role, for example `Support assistant` |
| `authorized_tools` | GOV-010 | the ids of the tools inside the agent, comma separated |
| `min_confidence` | GOV-029 | a number from 0 to 1 |
| `prompt_registry_id` | GOV-005 | matches `PR-[0-9]+` |
| `use_semantic_cache` | GOV-004 | `true` or `false` |
| `data_sensitivity` | GOV-002 | `low`, `medium` or `high`; with `high` also `redact_pii` = `true` |
| `deterministic` | GOV-007 | `true` when the agent must be repeatable |
| `retryBackoff` | GOV-011 | for example `PT30S` |

After the agent, route its result through an exclusive gateway with a `low_confidence` branch to a human review user task (GOV-030). Every user task needs `candidateGroups` and a timer boundary event. Values that a requirement does not give are recorded as an explicit assumption and an open question.

## Not confirmed

- v2 `custom` provider (`provider.providerType`, `provider.parameters`, `provider.model`): the token limit and temperature live inside the free-form `provider.parameters` map, whose key names the templates do not fix. GOV-001 and GOV-007 therefore skip a v2 `custom` host; GOV-003 reads `provider.model`.
- Task variant (service task, `io.camunda.agenticai:aiagent:1` or `...:task:2`): the same `provider.*` paths exist, but the governance rules only classify the ad-hoc Sub-process host as an agent.
- v1 template versions between 5 and 13 differ only in the fields listed here (timeouts and Bedrock `apiKey` from 7; AgentCore memory, `googleVertexAi.endpoint` and the Vertex AI timeout in 13); other drift was not diffed.
