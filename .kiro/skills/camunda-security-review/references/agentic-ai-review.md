# Agentic AI review (AI Agent connector, MCP, tools)

Load when a BPMN has a job type or template starting with `io.camunda.agenticai` (the AI Agent connector), an MCP Client or MCP Remote Client connector, or an MCP start event. The scanners have no agent rules; the questions below are manual review (workflow step 4). Record each as a `manual_review` entry and add findings under an existing ID (column "Report as"), never under a new ID.

The connector has two template generations, v1 (the AI Agent connector from 8.8) and v2 (8.10). Which one the project builds with is the `agentTemplate` row of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; the exact job types and field paths belong to **camunda-ai-agents** (references/governance-fields.md), never copied here. Read the generation off the BPMN's template id. Facts below are from the Camunda docs and the connector templates; each section cites its page.

## Checklist

| Area | Ask | Where to look | Report as |
|---|---|---|---|
| Prompt injection | Does text from outside (form field, e-mail, web page, tool or MCP result) reach `data.userPrompt.prompt`, the system prompt or a tool result? Is it cleaned before the agent sees it? Can the model's answer start a privileged action with no check? | prompts and `toolCallResult` mappings in the host and its tools | EX-04 (privileged action chosen by untrusted input), EX-05 (model text sent as mail, chat or SMS), EX-11 |
| Agent shape | Sub-process only with two or more tools, else an AI Agent task? A Task agent escapes the GOV lint: read its provider, secret, limits and error handling by hand. | host element, [9d] | BP-05 |
| Tool exposure | Every activity in the agent's ad-hoc sub-process without an incoming flow is callable by the model. Does any tool write, delete, pay, or send? Is it the least that the use case needs? Is a human task or a gateway in front of the privileged ones? | the host's root activities, `fromAi()` inputs | EX-04, BP-06 |
| Model-chosen values in sinks | Does a `fromAi()` value reach a URL, SQL, a path, a script or a recipient? | `zeebe:ioMapping` of the tools | EX-06 (URL from a variable), JW-01..05, EX-05 |
| Secrets | Is every credential a secret reference (`{{secrets.X}}`; on 8.10 also `=camunda.secrets.X`) in the right field of the generation: v1 `provider.<p>.authentication.*`, v2 `provider.<p>.backend.<backend>.*` (client secrets, Vertex AI `jsonKey`)? One secret per provider? | host inputs, MCP connector inputs | EX-06, BP-03 |
| Cost and loops | Are the model-call limit (`data.limits.maxModelCalls`), the token limit and the provider timeout set explicitly, not left to defaults? Is provider-side spend limited? | host inputs | BP-05 |
| Data exposure | What personal data goes into prompts? In-process memory shows raw messages as JSON in Operate's Variables tab; `camunda-document` storage needs a TTL. | `data.memory.storage.*`, who can read Operate | EX-11 |
| MCP clients | Authentication on the remote server (none, basic, bearer, OAuth 2.0 client credentials)? **Included tools**/**Excluded tools** set, or does the agent get every tool of the server? Are STDIO commands trusted (they run as OS processes in the connector runtime)? Credentials in plain YAML? | MCP connector inputs, connector runtime config (`camunda.connector.agenticai.mcp.*`) | EX-06, PL-04, EX-15 |
| Agent permissions | Which cluster authorizations does the connector's client and any external agent have (`READ_PROCESS_INSTANCE`, `UPDATE_PROCESS_INSTANCE` for the Agent Instance API)? | runtime and identity config | EX-03 (opt-in) |
| Job type | Is the agent job type the template's own? A custom `CONNECTOR_AI_AGENT_*_TYPE` must match the models exactly. | `zeebe:taskDefinition`, runtime env | BP-07 |

Sources: https://docs.camunda.io/docs/components/agentic-orchestration/model-recommendations-agentic/ ("Always clean and validate the output from tools before the AI agent uses it in a prompt"; this "also reduces the risk of prompt injections coming from external tool results"); https://docs.camunda.io/docs/guides/build-with-ai/ai-usage-guidelines/ (least data, permissions and interfaces; measures against prompt injection and exfiltration); https://docs.camunda.io/docs/components/agentic-orchestration/ao-design/ (guardrail agent, deterministic fallbacks, human escalation).

## What differs between v1 and v2

| Control | v1 (8.8 and later) | v2 (8.10 and later) |
|---|---|---|
| Credential paths and backends | `provider.<p>.authentication.*`, one endpoint per provider | `provider.<p>.backend.<backend>.*`: Bedrock Mantle, Microsoft Foundry, Gemini API, custom endpoints |
| Strong authentication | Azure OpenAI client credentials; Bedrock and Vertex AI default credential chains only on Self-Managed or hybrid | adds Entra ID managed identity (Self-Managed/hybrid) and **OAuth 2.0 client credentials** on custom endpoints; per-replica token caching |
| Authorization header | OpenAI-compatible: a legacy `Authorization: Bearer` header overrides the API key, so a literal token can hide in Headers | API key and OAuth fields; no header override |
| Secrets syntax | `{{secrets.X}}` | `{{secrets.X}}` or `=camunda.secrets.X` |
| Visibility and audit | none in Operate unless updated to v1 template version 13 | Operate agent view: state, tool calls, token and model-call usage against limits, model, system prompt, history; `zeebe:agentDefinition` marks the element |
| Tool-contract lint | none | `agent-fromai-contract`, `agent-tool-output-key`, `agent-tool-documentation` (run `c8ctl bpmn lint`; treat all as blocking) |
| Exposing processes | n/a | MCP start event on a process makes it a tool of the Processes MCP server (`/mcp/processes`): review who can call it, only the latest deployed version is exposed |
| MCP client and tool filters | same in both | same in both |

Sources: https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-upgrade/ (field mapping, security and credentials section, new features); https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-model-providers/ (authentication per backend); https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-mcp-client-connector/, `.../agentic-ai-mcp-remote-client-connector/` and `.../agentic-ai-mcp-client-config/` (MCP authentication, tool filters, STDIO warning); https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-mcp/orchestration-cluster-api-mcp-setup/.

## Not confirmed in the docs

- How authentication and authorization apply to the Processes MCP server (`/mcp/processes`); the docs state the same model as the REST API only for `/mcp/cluster`. Treat as NEEDS-HUMAN with the fact that decides it.
- A permission specific to agent instances. Operate needs `READ_PROCESS_DEFINITION` and `READ_PROCESS_INSTANCE`.
- Tool include/exclude filters on the Remote Client connector page (documented on the MCP client configuration page).
- Any Camunda guidance that is specific to prompt-injection settings of the connector: the docs name none; the controls are in the process (sanitize tool output, least-privilege tools, human review).
