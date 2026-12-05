---
name: camunda-feel
license: Proprietary
compatibility: Requires c8ctl for feel evaluate.
description: |
  Writes, debugs and evaluates FEEL expressions for Camunda 8 with c8ctl feel evaluate. Use when writing gateway conditions, I/O mappings, timers or form visibility, or on FEEL_RESOLUTION_ERROR. Not for BPMN XML (use camunda-bpmn), DMN tables (use camunda-dmn) or Camunda 7 JUEL (use juel-to-feel).
---

# Camunda FEEL Expressions

Write, debug, and evaluate FEEL expressions used in Camunda 8 BPMN processes, DMN decisions, and forms.

## Prerequisites

- c8ctl installed with a profile for a reachable cluster (`camunda-c8ctl`); it provides `c8ctl feel evaluate`.
- Default evaluation runs on the cluster (`POST /v2/expression/evaluation`). If c8ctl reports the endpoint unavailable, the cluster is too old: ask the user before using `--engine local` (see below). On 8.10 the endpoint also accepts an optional `scopeKey` (a process instance key or an element instance key) to evaluate against a live instance's variables; scoped calls need `READ_PROCESS_INSTANCE`, and the response lists any `referencedSecrets[]`.

## Cross-References

- **camunda-bpmn**: Use when FEEL expressions are part of BPMN conditions or I/O mappings
- **camunda-dmn**: Use when FEEL appears inside DMN — input expressions, input entries (unary tests), output entries, literal expressions
- **camunda-forms**: Use when FEEL expressions control form validation or conditional visibility
- **juel-to-feel**: Use when the expression comes from a Camunda 7 model (JUEL `${...}` / `#{...}`); then also read migration-mode.md
- **camunda-ai-agents**: Use when FEEL expressions are prompts, `fromAi()` parameter declarations, or `toolCallResult` shaping in an AI Agent process

## Instructions

### FEEL in Camunda

FEEL is used in gateway conditions, input/output mappings, timers, DMN tables, and form validation. In BPMN XML every FEEL expression must be prefixed with `=`:
```xml
<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=amount &gt; 1000</bpmn:conditionExpression>
```

Rules that differ from what you may expect:
- Every `if` requires an `else`.
- Lists are 1-based (`list[1]`, last is `list[-1]`); `list[0]` returns `null`.
- No automatic type coercion in `+`; wrap numbers in `string()` (see Common Patterns below).
- `bpmnError()` exists only in connector error expressions.

General syntax (data types, operators, `for`, quantifiers, list and context operations) is in [references/function-reference.md](references/function-reference.md) under Core Syntax Quick Reference.

### Expression Evaluation

Workflow for every expression you write or change:

```
- [ ] 1. Write the expression and list the variables it will see at runtime
- [ ] 2. Evaluate it on the cluster engine with those variables
- [ ] 3. On an error or an unexpected null, fix and evaluate again
- [ ] 4. Only then put it into the BPMN, DMN or form
```

`c8ctl feel evaluate` runs the cluster's Scala FEEL engine, the one Zeebe uses at runtime, so results match production.

```bash
c8ctl feel evaluate '=amount * 1.15' --var amount=100                 # individual variable, leading = optional
c8ctl feel evaluate 'sum(items)' --var 'items=[1,2,3]'                 # JSON value
c8ctl feel evaluate 'orderTotal > 1000 and customer.tier = "premium"'   --vars '{"orderTotal": 1500, "customer": {"tier": "premium"}}'       # bulk variables
c8ctl feel evaluate 'customer.name' --var customer.name=Alice          # dot-path nesting
```

#### Offline evaluation (`--engine local`)

`--engine local` uses the `feelin` JavaScript engine and needs no cluster. Use it only when the user asks for it, or when no cluster is reachable and the user has confirmed the fallback; never fall back silently. `feelin` differs from the engine Zeebe runs (type coercion, function support, date/time), so an expression that passes locally can fail on the cluster and the reverse: re-validate on the cluster before relying on a local result.

Concrete divergence: `today()` is a `date` on the cluster but a date-time at midnight on `--engine local`, so `today() = date("<an ISO date>")` is `true` on the cluster and `false` locally, and a downstream date-typed function can raise a type error only the cluster never sees.

### Common Patterns

Examples of gateway conditions, date arithmetic, list filtering, null-safe access and `fromAi()` are in [references/common-patterns.md](references/common-patterns.md). Camunda-specific shapes you need in every mapping:

```feel
="https://api.example.com/users/" + string(userId)
```
`string()` is required, not stylistic: `"prefix-" + userId` with a numeric `userId` evaluates to `null` with a `Can't add 'N' to '"prefix-"'` warning, not an error (full rule: common-patterns.md, Type Coercion Pitfalls).

```feel
=if response.statusCode >= 400 then bpmnError("HTTP_ERROR", string(response.statusCode)) else null
```
Connector error expression: `bpmnError()` exists only there.

```feel
="PT" + string(delayHours) + "H"
```
Timer duration from a variable (a static duration is written without `=`, see camunda-bpmn).

### Camunda 8.10 FEEL context additions

Use only when the project's version row is 8.10 or later.

- **`camunda.secrets.NAME`** is an engine-side secret reference. In FEEL it must be the whole value, unquoted, concatenation excepted (`="Bearer " + camunda.secrets.API_TOKEN`); dashed names need backticks. Where it is allowed (input mappings of job-creating elements) and the legacy `{{secrets.NAME}}` placeholder (not FEEL) are explained once in **camunda-bpmn** (`zeebe-extensions.md`, Secrets). A process variable named `camunda` shadows the namespace.
- **`camunda.processInstance.key`** and **`camunda.processInstance.businessId`** give the current instance's key and Business ID (call-activity `businessId` overrides, correlation).
- **Cluster variables** (`camunda.vars.*`): only the value is visible from FEEL, not its `metadata`.
- **Debug against a running instance:** evaluate with `scopeKey` (see Prerequisites) to use the exact variables an incident saw.

## Troubleshooting

- **FEEL_RESOLUTION_ERROR**: a variable in the expression is missing from the context at evaluation time. Run `c8ctl feel evaluate '<expr>' --vars '<json>'` with the variables you expect at runtime.
- **Unexpected `null`**: type mismatch in `+` (use `string()`); 0-based indexing (use `events[1]`, not `events[0]`); a helper that does not exist (`first()`, `year()`, `month()`, `hour()`: use `list[1]`, `date.year`, `date.month`, `time.hour`); missing commas between context entries. In text mode `c8ctl feel evaluate` prints a real null as `<null>`, to tell it from the FEEL string `"null"`.

## References

- [function-reference.md](references/function-reference.md) - read for syntax (data types, operators, `if`, `for`, quantifiers) and any built-in function signature, by category, plus temporal property access
- [common-patterns.md](references/common-patterns.md) - read for date arithmetic, list filtering, multi-entry contexts, null-safe access, type coercion, `fromAi()`
- [migration-mode.md](references/migration-mode.md) - read only for expressions from a Camunda 7 model (also linked above)
