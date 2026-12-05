# Provider fallback chain (agentic processes)

Read when `engine.js status --json` shows `agentic.enabled` (the design bindings then hold `llm`). The goal is one sentence: **a quota or key problem at one model provider never stops the workflow**. Everything below was observed on a local Camunda 8 Run 8.9 install; the evidence is in `docs/provider-failover.md`.

## What the connector does (observed)

- Every model-call failure (429, 402, 401, 500) ends the job with the error code `FAILED_MODEL_CALL`. The error object holds `type`, `message` and `code`; the HTTP status is **not** a separate field, but `message` carries the provider's own body (`insufficient_quota`, `rate_limit_exceeded`, `invalid_api_key`). The chain switches provider on any `FAILED_MODEL_CALL` and does not parse the message.
- The error expression runs on the first failed attempt, before job `retries` are used. 429 and 500 are first retried inside the connector (3 calls in about 2 seconds); 402 and 401 are not (1 call).
- A failure the expression does not map (for example a **missing secret**) is not catchable: the job has no retries left, an incident (`AD_HOC_SUB_PROCESS_NO_RETRIES`) is raised and the instance stops until someone fixes the secret and resolves the incident. Say this in the plan; the chain cannot prevent it.
- Provider type is a fixed template dropdown and a secret cannot be built at run time (`="{{secrets." + name + "}}"` is sent literally), so there is **one agent sub-process per provider**. Endpoint and model can be variables, but do not rely on that: keep them literal.
- On 8.9 the connector runtime only exposes environment variables that start with `SECRET_`: `{{secrets.NAME}}` reads the variable `SECRET_NAME` (the runtime logs "Rename it to 'SECRET_NAME'" otherwise).

## Shape

```
Start -> Set up (providerIdx=0, waitCycles=0, exhaustedWait, maxWaitCycles) -> Retry join -> Pick provider (XOR)
  providerIdx = i -> Agent_i -> Done join -> End            (Agent_i gets its own tools, ids suffixed _i)
  Agent_i --error FAILED_MODEL_CALL--> Switch to next provider (providerIdx + 1) -> Retry join
  default (no provider left) -> Alert -> [alert error boundary -> same place] -> Wait (timer =exhaustedWait)
       -> Start over (providerIdx=0, waitCycles+1) -> [Asked an operator yet? when maxWaitCycles > 0] -> Retry join
```

A complete, lint-clean, layout-audited generator of this shape is `.claude/skills/camunda-e2e-pipeline/scripts/tests/llm_chain.py` (`build(providers, wait, max_wait_cycles)`): copy its process structure (draw the diagram with the layout tool, as `camunda-bpmn` says).

## Rules for each agent copy

1. Apply the template per provider as in SKILL.md (provider type, `{{secrets.<secretName>}}`, model, endpoint for OpenAI-compatible) with `c8ctl element-template apply`; never type a key.
2. Header `errorExpression` (the field "Error expression" of the template):
   `=if error.code = "FAILED_MODEL_CALL" then bpmnError("FAILED_MODEL_CALL", error.message, {providerError: error}) else null`
3. A boundary error event on the sub-process with `errorRef` to a `bpmn:error` whose `errorCode` is `FAILED_MODEL_CALL`; its flow goes to the script task `providerIdx + 1`, never to an end event.
4. Host `retries` 1 or 2 and header `retryBackoff` (`PT30S`); set the provider call timeout input `provider.<type>.timeouts.timeout` (`PT60S`) and `data.limits.maxModelCalls`.
5. Tools: generate the same tools per copy, ids suffixed `_<i>` (the tool name the model sees is the id). A new provider starts a fresh conversation (the chain passes no `agentContext`): a tool that already ran for the failed attempt may run again, so tools must be safe to repeat.
6. Result variable `agent` for every copy: only one copy completes.
7. Governance fields and headers on every copy (the governance-fields reference of this skill): token limit, temperature, context window, `agent_role`, `authorized_tools`, `min_confidence`, `prompt_registry_id`, `use_semantic_cache`, `data_sensitivity`, `deterministic`, `response_schema_id` (text providers). After the agents, a join, then a gateway with a `low_confidence` branch to a review user task (`llm_chain.py` shows the shape).

## The exhausted path

- Set `exhaustedWait` (ISO 8601, default `PT15M` from bindings `llm.exhaustedWait`) and `maxWaitCycles` once, in the set-up task; the timer reads `=exhaustedWait`. A person changes the wait in Studio (Settings or the project's plan) and the next run regenerates it.
- Alert: the project's own notification connector (Slack, email, webhook named in the requirements). If the requirements name none, record an open question and an explicit assumption (a REST connector to `{{secrets.PROVIDER_ALERT_URL}}`); never invent a target. Give the alert task an error boundary that continues to the wait, so an unreachable alert cannot stop the instance (observed: error code `408` with the connection message).
- `maxWaitCycles` above 0: after that many waits a user task "Operator action" (form `provider-operator-action`) is created; completing it sends the process back to the first provider. 0 means keep waiting for ever.
- Governance: rules Provider Fallback Declared and Exhausted State Non-Terminal; `graph_check.py` check [9b] verifies agent count, boundaries, distinct secrets, the alert, the timer and that no model-failure path reaches an end event.
