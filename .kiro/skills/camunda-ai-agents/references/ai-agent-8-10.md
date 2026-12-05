# AI Agent on Camunda 8.10+

Read for the template ids and job types of both generations, the guardrail and security differences between v1 (8.8/8.9) and v2 (8.10), and everything 8.10-only. Which generation a project uses is its `agentTemplate` row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; sections marked 8.10 or v2 do not apply to a v1 row.

## Contents

- Template generations
- Providers and backends (v2 templates)
- Extended thinking, effort and prompt caching
- Hybrid and Self-Managed options
- Camunda-provided LLM (SaaS)
- Memory storage
- Guardrails and security controls by generation
- Mocking the agent in CPT
- Observability and operations
- Exposing a process as an MCP tool
- External agents (LangGraph, CrewAI, ...)
- Tool-contract lint
- Troubleshooting

## Template generations

8.10 ships **native** AI Agent templates. Each uses the provider's own SDK, supports extended thinking and prompt caching where the provider does, and decouples the *provider* from the *backend* that hosts it. The legacy templates are **deprecated** but keep working. Migration is manual and done per element.

| Element | Generation | Template id | Job type |
|---|---|---|---|
| AI Agent Sub-process | Native (8.10+), use for new work | `io.camunda.connectors.agenticai.ai-agent-subprocess.v2` | `io.camunda.agenticai:aiagent:subprocess:2` |
| AI Agent Task | Native (8.10+) | `io.camunda.connectors.agenticai.ai-agent-task.v2` | `io.camunda.agenticai:aiagent:task:2` |
| Hybrid Sub-process / Task | Native (8.10+), hybrid / self-managed connector runtimes | `...ai-agent-subprocess.v2-hybrid` / `...ai-agent-task.v2-hybrid` | same as the matching v2 |
| AI Agent Sub-process | Legacy (deprecated) | `io.camunda.connectors.agenticai.aiagent.jobworker.v1` | `io.camunda.agenticai:aiagent-job-worker:1` |
| AI Agent Task | Legacy (deprecated) | `io.camunda.connectors.agenticai.aiagent.v1` | `io.camunda.agenticai:aiagent:1` |

Sources: the upgrade guide https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-upgrade/ (ids, job types, env vars) and the element templates in https://github.com/camunda/connectors/tree/main/connectors/agentic-ai/connector-aiagent/element-templates (`zeebe:taskDefinition type`, `engines`, versions). The hybrid ids add the suffix `-hybrid` to the v2 ids and keep their job types.

- **Job types carry a version suffix** (`:1` or `:2`): a worker, a CPT mock or a lint rule must match the whole string. The `jobType` of the 8.8/8.9 `agentTemplate` row in `camunda-versions.json` is the prefix `io.camunda.agenticai:aiagent-job-worker` (append `:1`); the 8.10 row holds the full v2 type. The Sub-process host and the Task variant have different job types in each generation: `io.camunda.agenticai:aiagent:1` is the v1 **Task** (service task), not the Sub-process host.
- **v1 template versions** (same id, one file per Camunda line): version 5 for 8.8 (`engines ^8.8`), 7 for 8.9 (`^8.9`), 13 for 8.10 (`^8.10`). v2 is version 1 (`^8.10`). Only version 13 writes `zeebe:agentDefinition`; version 5 lacks the provider `timeouts.timeout` fields.
- **Which generation to apply:** the project's `agentTemplate` row; v2 won't run on a cluster that runs v1. Match the BPMN's `executionPlatformVersion` and the cluster; `c8ctl element-template search "ai agent" --engine-version <templateEngineVersion from the row>` shows what is compatible. The v2 templates declare `engines: {"camunda":"^8.10"}` and need Desktop Modeler 5.51.0+ to edit visually.
- v2 templates write `<zeebe:agentDefinition agentType="aiAgentSubProcess" />` (or `aiAgentTask`). The Sub-process template also writes `<zeebe:property name="io.camunda.agenticai.toolContainer" value="true" />`.
- **v2 Task variant:** the template does not mark the tools ad-hoc subprocess. Add `io.camunda.agenticai.toolContainer=true` to it by hand, and `completedAt: now()` to its `outputElement`.
- **Legacy elements on 8.10:** update to template v1 **version 13** to get real-time agent visibility in Operate.
- Self-managed connector runtimes can override the job types: v2 with `CONNECTOR_AI_AGENT_TASK_TYPE` and `CONNECTOR_AI_AGENT_SUBPROCESS_TYPE`, v1 with `CONNECTOR_AI_AGENT_TYPE` (Task) and `CONNECTOR_AI_AGENT_JOB_WORKER_TYPE` (Sub-process). A deployed definition keeps its v1 job type until a new version with the v2 template is deployed.
- Upgrade guide: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-upgrade/

Example apply for a v2 row (confirm every key with `get-properties` first; keys may differ between template versions):

```bash
c8ctl element-template apply -i <agentTemplate.templateId from the row> AgentTools process.bpmn \
  --set provider.type=anthropic \
  --set provider.anthropic.backend.type=anthropic-api \
  --set provider.anthropic.backend.anthropic.apiKey='=camunda.secrets.ANTHROPIC_API_KEY' \
  --set provider.anthropic.model.model=<model-id>
```

On a v1 template the key path is flat, e.g. `provider.anthropic.authentication.apiKey`.

## Providers and backends (v2 templates)

On the standard v2 templates, `provider.type` is one of `anthropic`, `bedrock`, `openai`, `google-gemini` or `custom`. Each provider then picks a **backend**, the place where the model is hosted. The property key is not always the `provider.type` value: Gemini properties live under `provider.googleGemini.*`.

| `provider.type` | Property prefix | `...backend.type` values | Key fields |
|---|---|---|---|
| `anthropic` | `provider.anthropic` | `anthropic-api`, `aws-bedrock-mantle`, `custom` | `provider.anthropic.backend.anthropic.apiKey`. Bedrock Mantle: `region`, `endpoint` (must include `/anthropic`), `authentication.type` = `credentials`, `apiKey` or `defaultCredentialsChain` |
| `bedrock` (Converse API) | `provider.bedrock` | none | `region`, `endpoint`, `authentication.*`, `model.model` |
| `openai` | `provider.openai` | `openai-api`, `foundry`, `custom` | `provider.openai.backend.openai.apiKey`; `provider.openai.api.type` = `responses` (default) or `completions`. Foundry: `endpoint`, `authentication.type` (API key, Entra ID client credentials or managed identity), `apiVersion` |
| `google-gemini` | `provider.googleGemini` | `google-gemini-api`, `google-vertex-ai` | Gemini API: `apiKey`. Vertex: `projectId`, `region`, `authentication.type` = `serviceAccountCredentials` or `applicationDefaultCredentials` |
| `custom` | `provider` | none | `provider.providerType`, `provider.parameters`, `provider.model` |

Provider docs: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-model-providers/

## Extended thinking, effort and prompt caching

- Anthropic: `provider.anthropic.model.parameters.*` with `thinking.mode` = `modelDefault`, `enabled`, `adaptive` or `disabled`, plus `thinking.budgetTokens`, `thinking.display` = `summarized` or `omitted`, `effort` and `promptCaching.enabled`.
- Bedrock: `provider.bedrock.model.parameters.promptCaching.enabled`.
- OpenAI: `provider.openai.api.responses.effort` or `provider.openai.api.completions.effort`, matching `api.type`.
- Gemini: `provider.googleGemini.model.parameters.thinking.thinkingBudget` and `...thinking.thinkingLevel`.

Enable prompt caching for long, static system prompts. Each provider also has a `...timeouts.timeout` field (default `PT3M`).

## Hybrid and Self-Managed options

The 8.10 provider docs (https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-model-providers/) mark only these as Self-Managed or hybrid: Default Credentials Chain (Bedrock Converse, Anthropic on Bedrock Mantle), Entra ID managed identity (Microsoft Foundry), Application Default Credentials (Google Enterprise Agent Platform) and the custom chat-model provider (a `ChatModelFactory` bean). Mistral is available from Camunda 8.10.5. The items below were earlier recorded as hybrid-only; the docs and the current template files list them on the standard v2 template, so check with `get-properties` which template and version you have:

- `provider.type=mistral` (`provider.mistral.*`, backends `mistral-api` or `custom`).
- Anthropic backend `foundry` (Microsoft Foundry / Azure): `endpoint`, `authentication.type` = `apiKey`, `clientCredentials` (Entra ID: `clientId`, `clientSecret`, `tenantId`, `authorityHost`, `entraIdScope`) or `managedIdentity`.
- **OAuth 2.0 client credentials** on the `custom` backends of Anthropic, OpenAI and Mistral: `authentication.type=oauth-client-credentials-flow` with `oauthTokenEndpoint`, `clientId`, `clientSecret`, `audience`, `clientAuthentication` (`BASIC_AUTH_HEADER` or `CREDENTIALS_BODY`) and `scopes`.

If a `--set` for one of these fails with "key not found", the template version or the cluster is older than the docs: switch to the `-hybrid` id or pick a supported provider. Pull every credential from secrets.

## Camunda-provided LLM (SaaS)

Runs agents without your own LLM credentials. Use the OpenAI-compatible provider with endpoint `{{secrets.CAMUNDA_PROVIDED_LLM_API_ENDPOINT}}` and key `{{secrets.CAMUNDA_PROVIDED_LLM_API_KEY}}`; these cluster secrets are auto-populated. Enterprise organizations must first enable the "Camunda Provided LLM" toggle in Hub. Not available on Self-Managed or c8run.

## Memory storage

`data.memory.storage.type` on 8.10 also accepts `aws-agentcore` (Amazon Bedrock AgentCore Memory: `region`, `memoryId`, `actorId`, `authentication.*`). `camunda-document` takes `timeToLive` and `customProperties`; `custom` takes `storeType` and `parameters`.

## Guardrails and security controls by generation

Same in v1 and v2 (the upgrade guide: "Tools, memory, limits, response, and error handling are conceptually unchanged"): `data.limits.maxModelCalls` (default 10, error `MAXIMUM_NUMBER_OF_MODEL_CALLS_REACHED`), `data.memory.contextWindowSize` (default 20, oldest messages dropped, system prompt kept), per-provider timeout (must not exceed the job worker timeout), retries and retry backoff, `data.events.behavior`, the error codes `FAILED_MODEL_CALL`, `MODEL_RESPONSE_CONTENT_FILTERED`, `FAILED_TO_PARSE_RESPONSE_CONTENT`, `NO_USER_MESSAGE_CONTENT`, connector secrets for every credential, provider-side spend limits ("closely monitor your LLM API usage and cost"), no audio or video input. In-process memory shows raw messages as JSON in the Variables tab of Operate; `camunda-document` storage needs a TTL. Source: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-subprocess/ (8.10) and its copy under /docs/8.9/.

| Control | v1 (8.8/8.9, deprecated on 8.10) | v2 (8.10) |
|---|---|---|
| Credential field path | `provider.<p>.authentication.*` | `provider.<p>.backend.<backend>.*` and `...backend.<backend>.authentication.*` (full table: the governance-fields reference linked from SKILL.md) |
| Provider authentication | Bedrock: credentials, API key (template 7+), default chain (Self-Managed/hybrid). Azure OpenAI: API key or client credentials. Vertex AI: service account or ADC (Self-Managed/hybrid). OpenAI-compatible: API key or an `Authorization: Bearer` header (the header wins over the key) | per backend: API key, Entra ID client credentials or managed identity (Self-Managed/hybrid), Bedrock Mantle credentials, API key or default chain, service account or ADC, **OAuth 2.0 client credentials** on custom endpoints (token endpoint, client id and secret, audience, scopes, client authentication header or body). Each connector replica fetches and caches its own Entra ID token |
| Secrets syntax | `{{secrets.NAME}}` | `{{secrets.NAME}}` or the centralized `=camunda.secrets.NAME` |
| Reasoning, caching | none | Anthropic thinking and effort, OpenAI effort, Gemini thinking budget or level; prompt caching on Anthropic and Bedrock Converse |
| Backends | one endpoint field per provider | Bedrock Mantle, Microsoft Foundry, Google Gemini API, custom/compatible, custom chat-model provider (Self-Managed/hybrid); OpenAI API `responses` (default) or `completions` |
| Agent visibility | Operate agent view only after updating to v1 version 13 | Operate shows state, tool calls, token and model-call usage against the limits, model, system prompt and history; `zeebe:agentDefinition` is written |
| Memory | in-process, camunda-document, custom; `aws-agentcore` from version 13 | in-process, camunda-document, aws-agentcore, custom |
| MCP client, A2A | MCP Client and Remote Client connectors (8.9 docs; Orchestration Cluster MCP server on 8.9) | same, plus the Processes MCP server (`/mcp/processes`, MCP start event) |
| Tool-contract lint | none for the v1 template | `agent-fromai-contract`, `agent-tool-output-key`, `agent-tool-documentation` (see below) |

MCP client controls, identical in both generations (https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-mcp-client-connector/ and `.../agentic-ai-mcp-remote-client-connector/`): authentication none, basic, bearer or OAuth 2.0 client credentials (store the password, token and client secret as secrets); optional **Included tools** and **Excluded tools** lists (excluded wins; with no filter the agent can use every tool of the server; filters also block execution); the STDIO MCP client runs OS processes in the connector runtime, so the configured commands must be trusted, and the MCP Client is disabled by default (`camunda.connector.agenticai.mcp.client.enabled`). The Remote Client page does not document tool filters.

Not confirmed in the docs: how authentication and authorization apply to `/mcp/processes` (the docs describe them for `/mcp/cluster`: the same model as the Orchestration Cluster REST API); a permission specific to agent instances (Operate needs `READ_PROCESS_DEFINITION` and `READ_PROCESS_INSTANCE`).

## Mocking the agent in CPT

A `mockJobWorker` takes the job type of the element it replaces, so for the AI Agent Sub-process host use the host's own `zeebe:taskDefinition type` (the project's `agentTemplate.jobType`; a v1 row holds the prefix, append `:1`). For the Task variant the types are `io.camunda.agenticai:aiagent:1` (v1) and `io.camunda.agenticai:aiagent:task:2` (v2). The CPT docs (https://docs.camunda.io/docs/components/agentic-orchestration/evaluate-agents/test-ai-agents/) show no agent job-type mock: they keep the real agent and LLM, disable the HTTP JSON connector (`CONNECTOR_OUTBOUND_DISABLED: "io.camunda:http-json:1"`) and complete the tools with `context.when(...).then(...)`. The mock-by-job-type form is the documented `mockJobWorker` of CPT (https://docs.camunda.io/docs/apis-tools/testing/utilities/). CPT needs 8.9 or later.

## Observability and operations

- **Operate** shows each agent's live state (thinking, calling a tool, idle), tool calls, token and model-call usage against limits, the model, the system prompt, and the full conversation history including reasoning. Works on v2 templates and on legacy templates updated to v1 version 13.
- **Optimize: Agentic control plane.** A dashboard for agent adoption, token usage, reliability and performance across processes.
- **Testing.** CPT 8.10 adds LLM-as-a-judge and semantic-similarity assertions for agent output. See **camunda-process-test** § AI agent testing.

## Exposing a process as an MCP tool

The **MCP start event** template (`io.camunda.mcp.start-message`, `^8.10`) goes on a **message start event**. It makes the deployed process a tool on the cluster's **Processes MCP Server** at `<cluster>/mcp/processes` (on the cluster's REST address). Properties (`zeebe:property`):

- `io.camunda.tool:name` (required; alphanumerics plus `-`, `_` and `.`; max 100 characters)
- `io.camunda.tool:purpose` (required)
- `io.camunda.tool:inputs` (required)
- `io.camunda.tool:when_to_use`, `io.camunda.tool:when_not_to_use`, `io.camunda.tool:results` (optional)

Apply with `c8ctl element-template apply -i io.camunda.mcp.start-message <StartEventId> process.bpmn --set ...`. Only the latest deployed version of a process is exposed. The server also offers static tools: `searchVariables`, `getProcessInstance` and `searchIncidents`.

Enabling the server:
- c8run and Docker Compose: on by default.
- Helm: `camunda.mcp.enabled: true` in `orchestration.extraConfiguration`.
- SaaS: Hub, cluster Settings, "Enable MCP support".
- Authenticated clusters: connect through `npx -y @camunda8/cli@4.6.1 mcp-proxy /mcp/processes` (a pinned version: change it here when you upgrade on purpose).

## External agents (LangGraph, CrewAI, ...)

To orchestrate an agent that runs outside Camunda, model a service task carrying `<zeebe:agentDefinition agentType="external" />`. The external agent then:
1. Activates the job with `withLease: true`.
2. Reports its state and history through the **Agent Instance API** (`POST /v2/agent-instances`, `PATCH /v2/agent-instances/{key}`, `POST /v2/agent-instances/search`, `POST /v2/agent-instances/{key}/history/search`, plus `/v2/agent-definitions/...`), passing back the `jobLeaseToken`.
3. Gets the same Operate visibility as native agents.

The API client needs `READ_PROCESS_INSTANCE` and `UPDATE_PROCESS_INSTANCE`. Reference: https://docs.camunda.io/docs/components/agentic-orchestration/connect-external-agent/

## Tool-contract lint

Run `c8ctl bpmn lint` (a c8ctl release that ships these rules; see **camunda-c8ctl**). These `bpmnlint-plugin-camunda-compat` rules match the 8.10 Modeler's Fix button and its "Input from agent" / "Output to agent" autofill:

- `agent-fromai-contract` (error): the key must be a single-segment `toolCall.x` path; the description must be a string literal; `fromAi()` may only appear in the tool entry element's input mapping (for a sub-flow tool, the `bpmn:subProcess` root's own `zeebe:ioMapping`).
- `agent-tool-output-key` (warning): a tool is missing `toolCallResult`, or has it misspelled.
- `agent-tool-documentation`: a tool entry element has no `<bpmn:documentation>`.

These rules run only inside an ad-hoc sub-process marked as agentic: the `io.camunda.agenticai.toolContainer` property, or an AI Agent element template. In a plain ad-hoc sub-process, lint reports every `fromAi()` as an error ("sub-process is not marked as agentic, so fromAi() has no effect") and skips the other tool checks. Fix that by applying the AI Agent template to the host, not by removing `fromAi()`. Treat all three findings as blocking, even those reported as warnings: the LLM gets a broken tool.

The Modeler's autofill and Fix button are UI aids only. When you write the XML, produce what they would produce and confirm it with lint.

## Troubleshooting

- **Gemini / OpenAI effort keys not found** — Gemini properties are `provider.googleGemini.*` (not `provider.google-gemini.*`); OpenAI effort is `provider.openai.api.<responses|completions>.effort`.
- **`mistral`, Anthropic `foundry` or OAuth rejected** — Mistral needs Camunda 8.10.5 or later; managed identity exists only on Self-Managed or hybrid. Re-run `get-properties`; the `.v2-hybrid` id is the fallback.
- **"deprecated secret expression format" warning on `{{secrets.X}}`** — expected on an 8.10 row: `{{secrets.*}}` is the legacy connector syntax and still works. The engine-side form `=camunda.secrets.X` (input mapping, secret in the 8.10 centralized secret store, see **camunda-c8ctl** § Centralized secrets) clears it. Governance rule Secret Management accepts both forms (`{{secrets.X}}` and the whole-value `=camunda.secrets.X`, backticks for names with dashes). Use `=camunda.secrets.X` on a v2 (8.10) row to clear the warning; keep `{{secrets.X}}` on a v1 row.
- **v2 template applied on an 8.8/8.9 cluster** — job type `io.camunda.agenticai:aiagent:subprocess:2` has no worker, so the job sits unactivated. Use the v1 template or upgrade the cluster.
- **`--set` key not found after upgrading** — v2 templates moved credentials under `provider.<p>.backend.*`. Re-run `get-properties` instead of reusing v1 key paths.
- **Lint is clean but no tool rules ran** — the agent lint rules only apply inside a recognized tool container: `io.camunda.agenticai.toolContainer=true`, or the legacy template id / job type. Add the property to a v2 Task variant's ad-hoc subprocess.
