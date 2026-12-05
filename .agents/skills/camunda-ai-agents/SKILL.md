---
name: camunda-ai-agents
license: Proprietary
compatibility: Requires c8ctl and Node.js.
description: |
  Models AI agents in Camunda 8 BPMN with the AI Agent Sub-process connector (fromAi() tools, prompts, provider, memory, MCP, failover). Use when a step must be an LLM agent that chooses tools, or agent tools or prompts need fixing. Not for a plain LLM call (use camunda-development).
---

# Camunda AI Agent

Build agentic AI processes in Camunda 8.8+: an LLM driver (the AI Agent connector, **Sub-process variant**) applied to an ad-hoc subprocess with tools modeled as BPMN activities. Covers shape, prompts, tool modeling with `fromAi()`, sub-flow tools, and multi-turn agent context.

**Rule: the tool count picks the variant.** Two or more tools: AI Agent sub-process (this skill). One tool or none: AI Agent task ([references/ai-agent-task.md](references/ai-agent-task.md)), as is any agent whose every tool call must be audited. `graph_check.py` check [9d] fails a sub-process with fewer than two tools.

## Prerequisites

- Camunda 8.8+ cluster; the template generation comes from the project's row (see **Template generations**).
- c8ctl CLI installed and a profile configured — see **camunda-c8ctl**
- An API key for the model provider you'll use (Anthropic, Amazon Bedrock, Azure OpenAI, Google Vertex AI, OpenAI, or any OpenAI-compatible provider). Store it as a Camunda cluster secret, never in the BPMN file. For local c8run, see **camunda-c8ctl** for the secrets bootstrap flow.
## Provider chosen by the person (pipeline runs)

When `engine.js status --json` holds `agentic.enabled: true`, the person already chose `provider`, `model` and `secretName` (and `baseUrl` for an OpenAI-compatible provider). Use exactly those; never ask again and never write a key. Map the provider with `.claude/skills/orkest-core/scripts/llm-providers.json` (`camundaProvider`):

| provider | connector provider | endpoint |
|---|---|---|
| openai, anthropic | the native `openai` / `anthropic` provider | none |
| gemini, groq, openrouter, ollama, opencode-zen | OpenAI compatible (custom endpoint) | `baseUrl` from state |

Set the API key field to `{{secrets.<secretName>}}`. Do not guess template property ids: run `c8ctl element-template get-properties <id>` and pick the provider, endpoint, authentication and model fields it lists. Base URLs marked unverified in the registry must be checked against the template before use.

**Backup providers.** `agentic.providers[]` (and the bindings `llm.providers[]`) lists up to 4 providers in order; entry 0 is the primary and `provider`, `model`, `secretName` stay as its alias. With more than one provider, or even with one, build the failover chain in [references/provider-fallback.md](references/provider-fallback.md): one agent sub-process per provider, each with its own `{{secrets.<secretName>}}`, so the workflow stays on when a key runs out of quota. Use every entry's own `model`, `secretName` and `baseUrl`.

Local Camunda 8 Run reads secrets from the connector runtime's own environment, so the plan tells the person to set one environment variable per provider in the window that starts Camunda 8 Run (see `.claude/docs/env-c8run.md`). Studio never sets it.

## Template generations

Read the template from the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (`agentTemplate`: `generation`, `templateId`, `jobType`, `taskTemplateId`; null = no agentic). Never choose by prose or by memory; `graph_check.py` check [9c] fails a wrong generation. Credential keys differ by generation (v1 flat `provider.<p>.authentication.*`, v2 `provider.<p>.backend.*`), so read keys with `get-properties` on the row's template, never reuse another generation's paths. Applying a v2 template on a cluster that runs v1 leaves the job without a worker. Ids and job types of both generations, providers, MCP, external agents, lint and troubleshooting: [references/ai-agent-8-10.md](references/ai-agent-8-10.md).

## Cross-References

- **camunda-bpmn**: BPMN basics, ad-hoc subprocess element, namespaces, the mandatory lint loop.
- **camunda-connectors**: The underlying `c8ctl element-template` workflow used to apply the AI Agent template (and the REST connector commonly used as a tool).
- **camunda-feel**: FEEL syntax for prompts, `fromAi()` calls, result expressions, type coercion.
- **camunda-process-mgmt**: Deploying the process, starting an instance, inspecting incidents from agent invocations.

## Authoritative References

- [AI Agent connector overview](https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent/)
- [AI Agent Sub-process](https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-subprocess/) (recommended variant)
- [AI Agent upgrade guide (v1 to v2, 8.10)](https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-upgrade/)
- [AI Agent Task](https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-task/)
- [Tool Definitions](https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/agentic-ai-aiagent-tool-definitions/) — how tool name, description, and `inputSchema` are derived
- [`fromAi()` FEEL function](https://docs.camunda.io/docs/components/modeler/feel/builtin-functions/feel-built-in-functions-miscellaneous/#fromaivalue)

## Applying the AI Agent Connector

Apply the template with c8ctl instead of hand-writing the provider, prompt and memory fields (they change across template versions):

```bash
c8ctl element-template sync        # once per environment
c8ctl element-template get-properties <agentTemplate.templateId from the row>
c8ctl element-template get-properties <templateId> --detailed data.systemPrompt.prompt

c8ctl element-template apply -i <templateId> AgentTools process.bpmn \
  --set provider.type=<provider> \
  --set <api key property from get-properties>='{{secrets.<secretName>}}' \
  --set <model property from get-properties>=<model from state or registry> \
  --set data.systemPrompt.prompt='="You are a customer support agent. Use the tools to look up customers and orders; escalate to a human only when needed."' \
  --set data.userPrompt.prompt='="Customer " + customerId + " reports: " + issue' \
  --set data.limits.maxModelCalls='=10'
```

The template writes `zeebe:taskDefinition`, the `zeebe:adHoc` collection bindings, default input mappings and the provider fields. If `apply` rejects a key, rerun `get-properties`; do not guess keys. Provider keys per generation: the 8.10 reference and [governance-fields.md](references/governance-fields.md).

## The BPMN Shape

The host is `bpmn:adHocSubProcess` — not a service task and not a regular sub-process. Tools live inside it.

```
bpmn:adHocSubProcess  (template applied here)
└── <root activities, each one a tool>
    bpmn:serviceTask   — e.g., REST connector call
    bpmn:scriptTask    — FEEL computation
    bpmn:userTask      — human-in-the-loop
    bpmn:subProcess    — multi-step or async tool
```

Hard rules that the lint loop does NOT catch — verify by reading the BPMN:

- The element type must be `bpmn:adHocSubProcess`. A regular `bpmn:subProcess` or a service task will not host the connector.
- A tool's **root node** is the entry activity that the LLM picks. A root node has **no incoming sequence flow** and is **not a boundary event**. An incoming flow turns the node into a regular flow step and the agent never sees it.
- The ad-hoc subprocess must contain **at least one activity** — BPMN semantics; an empty agent is rejected.
- Somewhere in the tool's execution flow, the variable `toolCallResult` must be set — for a single-activity tool that's the activity itself; for a sub-flow tool, it can be any activity inside the sub-flow.

## Defining Tools

Three things determine whether the LLM picks a tool correctly:

1. **Tool name** — the **activity ID** in the ad-hoc subprocess (e.g., `LookupCustomer`, `GetCurrentWeather`). The connector uses the BPMN `id`, not the human-facing `name` attribute, as the tool name passed to the LLM. Pick descriptive IDs.

2. **Tool description** — the value of `<bpmn:documentation>` on the activity. If documentation is missing, the connector falls back to the activity's `name` attribute, but **always set documentation explicitly**. Strong descriptions say what the tool does, when to use it, when not to, and what it returns:

   > "Look up a customer by ID. Returns the customer's name, tier, and account status. Call this when the user mentions a customer ID or name. Do not call for anonymous queries."

   The LLM sees the description verbatim — keep it free of vendor names, internal URLs, or anything you wouldn't want quoted back. `c8ctl element-template apply` does not write `<bpmn:documentation>`; hand-edit it in after applying a tool connector template.

3. **Input schema** — derived automatically from `fromAi()` calls inside the activity's input mappings. No `fromAi()` calls → empty schema → the LLM can't pass parameters.

A tool can be a **single activity** (service task, script task, user task) or a **sub-flow** rooted at a `bpmn:subProcess` containing further activities. In both cases the LLM only sees the root node — descriptions, inputs, and schema are read from there. The internal sub-flow steps are invisible to the LLM; they execute in sequence per normal BPMN semantics and propagate variables up when the sub-process completes.

For a sub-flow tool this is literal: put `fromAi()` calls on the `bpmn:subProcess` root's own `zeebe:ioMapping`, not on a descendant activity — a `fromAi()` on a child task yields an empty schema, so the LLM calls the tool with no arguments and every downstream value (form fields included) comes back `null`.

Worked XML for each of the four shapes (REST, script, user task, sub-flow) is in [references/tool-modeling.md](references/tool-modeling.md).

## fromAi() — Declaring AI-Generated Parameters

`fromAi()` tags a value as "the LLM will provide this at runtime". The first argument must be a reference to `toolCall.<paramName>` — the last segment becomes the LLM-visible parameter name. The function takes an optional description, type (`"string"` default, plus `"number"`, `"boolean"`, `"array"`, `"object"`), a JSON-Schema fragment, and an options context for things like `{required: false}`.

```xml
<zeebe:input
  source='="https://api.example.com/customers/" + fromAi(toolCall.id, "Customer ID", "string")'
  target="url" />
```

Full signature, all 6 calling variants (positional, named, enum schemas, optional params, multi-call JSON bodies) in [references/fromai.md](references/fromai.md).

## toolCallResult — Returning Output to the Agent

When a tool completes, the connector reads the variable named `toolCallResult` from the tool's scope and forwards it to the LLM as the tool-call response. The rule is about **scope**, not which activity sets it:

- **Single-activity tool** — the activity itself sets `toolCallResult` (via a result expression / result variable / output mapping / script result variable).
- **Sub-flow tool** — any activity inside the sub-flow can set `toolCallResult`; BPMN variable scoping propagates the value to the sub-process scope when it completes.

Ways to set it depending on the activity type:

- **Connector with result expression**: `value="={toolCallResult: response.body}"`.
- **Connector with result variable**: name the result variable `toolCallResult`.
- **Output mapping**: `<zeebe:output source="=someValue" target="toolCallResult" />`.
- **Script task**: `<zeebe:script expression="..." resultVariable="toolCallResult" />`.

The value can be primitive (string, number) or a complex FEEL context — it'll be serialized to JSON before being sent to the LLM. If `toolCallResult` is missing or empty when the tool completes, the connector sends a generic "tool succeeded without returning a result" message to the LLM and the next turn degrades. Always set it meaningfully.

## Prompts

Both `data.systemPrompt.prompt` and `data.userPrompt.prompt` are FEEL strings — they start with `=`.

```xml
<zeebe:input
  source='="You are a customer support agent. Use available tools to look up customers and orders. Escalate to a human only when needed."'
  target="data.systemPrompt.prompt" />
<zeebe:input
  source='="Customer " + customerId + " (priority: " + priority + ") reports: " + issue'
  target="data.userPrompt.prompt" />
```

- **Static prompt**: `="You are ..."`; the `=` is mandatory even for plain text.
- **Variable interpolation**: `="Customer " + customerId + " reports: " + issue`. `+` coerces scalars to string.
- **Feedback-loop prompt**: `=if (is defined(followUpInput)) then followUpInput else initialUserInput`. Used when looping back into the agent with user follow-up — see the response reference.

For long, structured prompts, build the string in a script task upstream and pass it in via a variable.

## Tool-Call Feedback Loop

The tool feedback loop is **internal**: the agent job worker repeatedly calls the LLM, activates the tools it chose, collects results, and re-prompts until the LLM produces a final response or `data.limits.maxModelCalls` is reached. You don't model the loop — only the tools.

## Response, follow-up and memory

The agent writes to one result variable (default `agent`); the response fields, JSON-format compatibility per provider, the follow-up (user feedback) loop, `maxModelCalls` and memory storage are in [references/agent-response-and-memory.md](references/agent-response-and-memory.md). Always set `data.limits.maxModelCalls`; there is no time-based limit.

## Verify

Run `c8ctl bpmn lint process.bpmn` (see **camunda-bpmn**) and fix findings until clean. Lint flags `fromAi()` placed on a descendant of a sub-flow tool (`agent-fromai-contract`); newer lint also checks `toolCallResult` and tool descriptions. Lint does not validate connector inputs, so read the BPMN and tick:

```
- [ ] Host is bpmn:adHocSubProcess with the row's template applied
- [ ] Every tool root has no incoming flow and a <bpmn:documentation> (apply does not write it)
- [ ] Every tool flow ends with toolCallResult set in scope
- [ ] Both prompts start with "="; numbers inside strings wrapped in string()
- [ ] data.limits.maxModelCalls set; memory storage type hyphenated (in-process, camunda-document, custom)
- [ ] Keys come from {{secrets.*}} (or =camunda.secrets.* on 8.10)
- [ ] Governance fields set: python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project projects/<slug> shows no Critical or High finding
```

If a sub-flow tool's parameters still arrive `null` with clean lint, re-check "Defining Tools". Further failure modes: the Troubleshooting section of the 8.10 reference.

## References

- [tool-modeling.md](references/tool-modeling.md) — read when writing a tool's XML: the four shapes (REST connector, script task, user task, sub-flow), incl. async-callback sub-flows
- [fromai.md](references/fromai.md) — read when declaring LLM parameters: full `fromAi()` signature and calling variants
- [agent-response-and-memory.md](references/agent-response-and-memory.md) — read when consuming the agent output, adding a follow-up loop, or tuning limits and memory
- [governance-fields.md](references/governance-fields.md) — read before running `governance_audit.py`: connector fields (v1 and v2 paths) and headers the 50 governance rules read
- [provider-fallback.md](references/provider-fallback.md) — read when the state lists several providers: failover chain, one agent per provider
- [ai-agent-8-10.md](references/ai-agent-8-10.md) — read for template ids and job types of both generations, providers and backends, MCP start event, external agents, lint rules, troubleshooting
- [ai-agent-task.md](references/ai-agent-task.md) — read only to audit or intercept every tool call (the older Task variant)
