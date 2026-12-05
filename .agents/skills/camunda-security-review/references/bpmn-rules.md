# BPMN process models (BP-01 .. BP-07)

Load when the inventory lists `bpmn` files. BPMN is XML the engine parses; in Camunda 7 it can contain
executable code. Check `camunda_line` first: **Camunda 8 has no in-engine scripting** — a `<zeebe:script
expression="=...">` script task is a FEEL expression, not BP-01.

| ID | Sev | CWE | Spot it | Confirm (triage) | Fix |
|----|-----|-----|---------|------------------|-----|
| BP-01 | Critical | 94 | C7: `scriptTask` with `scriptFormat`, `camunda:script` listeners, `conditionExpression language="groovy/javascript"`, `camunda:resource="*.groovy/.js"` | Any of these in a deployable model = CONFIRMED. C8 `zeebe:script` (FEEL) = not BP-01 | Job worker or DMN instead; restrict deployment rights; remove unused script engines from the class path |
| BP-02 | High | 917/470 | `delegateExpression`/`expression` calling `getBean`, `Runtime`, `Class`, reflection or `${handlers[type]}`; C8 `taskDefinition type="=..."` | Can a variable choose the bean/method/job type? | Fixed bean names and job types; expressions = simple reads/comparisons |
| BP-03 | High | 798/312 | Literal values in `zeebe:header`, `zeebe:input`, `camunda:inputParameter`, properties named auth/token/password/secret/key; URLs with credentials | `{{secrets.X}}`, `=expr`, `${...}` are references (safe) | Connector secrets / env / vault; environment-specific URLs |
| BP-04 | High | 611 | `<!DOCTYPE`, `<!ENTITY`, XInclude, remote `schemaLocation` | No legitimate use in a model: CONFIRMED | Fail the pipeline; patched engine; restricted deployment API |
| BP-05 | Medium | 400/835 | `timeCycle` faster than 1 min without a small repeat count; loops without counter; multi-instance over caller-supplied lists; incident floods from huge retries | Is the collection bounded? Does the loop have an exit? | Counters/maximums, bounded collections, rate limits at the start endpoint, boundary timers |
| BP-06 | Medium | 862/359 | Variables like `ssn`, `passport`, `cardNumber`, `iban` flowing through the process (task assignment / who may start is an auth topic: only with `--include-auth`) | What personal data flows through history/Operate? | References instead of personal data; history TTL |
| BP-07 | Medium | 284 | Generic job types (`email`, `task`, `process`); one credential for all job types; model job types with no worker / workers with no model | Shared cluster? Shared credentials? | Namespaced job types, per-application credentials/tenants, `fetchVariables` |

## Camunda 8 connector tasks (see also extension-rules.md)
`zeebe:taskDefinition type="io.camunda:..."` is an out-of-the-box connector executed by the connector
runtime. Its `zeebe:input` mappings decide **where data goes** (recipient, URL) and **what is sent** (subject,
body). The report does not cover these; the skill checks them as EX-05 (message injection/relay), EX-06
(URL from data, unsigned inbound webhooks), EX-11 (personal data sent out) and EX-04 (caller-chosen decision
outcome triggering the connector).

## Reading a C8 model quickly
- Start variables: whatever the start call passes (often one object such as `request` or `order`). Anything not produced by a
  `resultVariable`, `zeebe:output` or a worker's returned map is **caller-supplied**.
- `zeebe:calledDecision resultVariable="x"`: x comes from DMN; if the DMN inputs are caller-supplied, so is x.
- `exclusiveGateway default="..."`: a default flow means "no match" does not dead-end (good control).
- `errorEventDefinition` on a boundary event: failures are routed (good control; check the handler path).
