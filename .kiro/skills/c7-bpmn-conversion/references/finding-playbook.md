# Finding playbook

## Contents
- Ownership
- Model structure and namespaces
- Expressions
- Job types and implementations
- Listeners
- Activities
- Events
- DMN, forms, and code categories (not resolved here)
- `official-<messageId>` findings
- Error variables lost after a caught BPMN error

One entry per finding category of `.claude/standards/migration.md` §7. Each entry says what the finding means, how to resolve it, how to verify, and what to record. Severities and auto-fix flags are the standard's; this file never changes them.

Record format (docs/migration-architecture.md §5):

```json
{"findingId": "F0012", "verdict": "fixed", "resolution": "Task_A: camunda:class com.acme.X → zeebe:taskDefinition type=x retries=3", "resolvedBy": "claude", "at": "2026-10-22T10:15:00Z"}
```

Verdicts: `fixed` (the model now does the C8 equivalent), `no-action` (nothing to change — e.g. INFO removal already done by the converter, or a verified false positive), `accepted-risk` (behaviour differs and the **user** accepted it; `resolvedBy: "user"`), `blocked` (needs a redesign decision; has an open item), `open` (owned by a later stage, or waiting for an answer; has an open item when it waits for the user).

Every `WARNING`, `TASK`, and `REVIEW` finding needs a recorded verdict before Stage 7 (standard §1.8). INFO findings get `no-action` in bulk once you have checked the converter really did the removal.

## Ownership

| Owner | Categories |
|---|---|
| Stage 2 — this skill (BPMN) | `attribute-removed`, `namespace`, `job-type-derived`, `job-type-collision` (model side), `juel-simple`, `juel-method-call`, `juel-execution-access`, `script-feel`, `script-to-worker` (model side), `execution-listener` (model side), `execution-listener-unsupported`, `task-listener` (model side), `field-injection`, `input-output-complex`, `user-task`, `call-activity-mapping`, `call-activity-unsupported`, `multi-instance`, `loop-cardinality`, `message-correlation`, `timer`, `timer-unsupported`, `conditional-flow`, `conditional-event`, `error-code-variable`, `unsupported-element`, `initiator` (model side), `business-key` (model side), `connector` (model side), `decision-result-mapping` (BPMN readers), `official-*` on `.bpmn` files |
| Stage 2 — c7-dmn-conversion | `dmn-namespace`, `dmn-expression-language`, `dmn-hit-policy`, `dmn-input-variable`, `dmn-type`, `decision-result-mapping` (decision side), `official-*` on `.dmn` files |
| Stage 3 — c7-forms-migration | `form-generated`, `form-camunda`, `form-embedded`, `form-external`, `form-expression` |
| Stage 4/5 — code | `engine-api`, `transaction-boundary`, `java-serialized-variable`, `incident-handler`, `engine-plugin`, `eventual-consistency`, worker side of `job-type-*`, `script-to-worker`, listeners, `connector` |
| Stage 6 — tests | `test-migration` |
| Stage 1 decision, any stage applies | `cmmn` |

"Model side" means: this stage makes the model correct and records the job type in `jobTypeBindings[]` with `status: "planned"`; the finding verdict becomes `fixed` for the model and the worker work is tracked by the job type binding, not by leaving the finding open.

---

## Model structure and namespaces

### `attribute-removed` — INFO, auto-fix
- **Means**: a C7-only attribute (`asyncBefore/After`, `exclusive`, `historyTimeToLive`, `jobPriority`, `taskPriority`, `isStartableInTasklist`, candidate starters, `versionTag` below 8.6, `failedJobRetryTimeCycle` off a job element, `camunda:priority` on non-user tasks) had no C8 equivalent and was dropped.
- **Resolve**: confirm the attribute is gone. For `asyncBefore/After` on an element whose C7 code relied on a commit point (a delegate that must not roll back the previous step), raise a separate `transaction-boundary` open item for Stage 4 — do not re-add anything to the model.
- **Verify**: no `camunda:` attribute left on the element.
- **Record**: verdict `no-action`, resolution `"removed by converter: camunda:asyncBefore"`.

### `namespace` — INFO, auto-fix
- **Means**: definitions needed the Zeebe/Modeler namespaces, execution platform attributes, or removal of `xmlns:camunda`.
- **Resolve**: `xmlns:zeebe`, `xmlns:modeler`, `modeler:executionPlatform="Camunda Cloud"`, `modeler:executionPlatformVersion="<target>.0"` on `definitions`; drop `xmlns:camunda` only when no `camunda:` node is left (some may legitimately remain while a finding is `blocked`).
- **Verify**: quality gate namespace rule; reparse succeeds.
- **Record**: `no-action` (converter) or `fixed` (you edited).

### `unsupported-element` — BLOCKER, no auto-fix
- **Means**: complex gateway, transaction subprocess, cancel event, multiple/parallel-multiple event, `standardLoopCharacteristics`, compensation event subprocess, conditional events below 8.9, or another element C8 cannot execute at the target.
- **Resolve**: only apply the redesign the user chose (assessment decision). Typical options to present: complex gateway → exclusive/parallel/inclusive combination expressing the same activation rule; transaction subprocess → embedded subprocess with error boundary + compensation (8.5+); standard loop → exclusive-gateway loop back or sequential multi-instance; multiple event → one event per trigger behind an event-based gateway. New elements get ids derived from the removed element id and their own DI.
- **Verify**: gate + lint clean; parity check later confirms coverage.
- **Record**: until decided: verdict `blocked`, `elementMappings.status = "blocked"`, open item. After applying: `fixed`, `resolvedBy: "user"` for the decision with the redesign described, mapping `status: "manual"`.

### `cmmn` — BLOCKER, no auto-fix
- **Means**: CMMN case models (or BPMN case tasks referencing them). C8 has no CMMN.
- **Resolve**: never translate automatically. Present: manual BPMN redesign (new process designed with camunda-bpmn, out of this pipeline), or exclude from scope. Case tasks in BPMN that call CMMN stay `blocked`.
- **Record**: `blocked` with open item, or `accepted-risk` (user excluded it) with scope note in `MIGRATION_REPORT.md`.

---

## Expressions

### `juel-simple` — REVIEW, auto-fix
- **Means**: a JUEL expression with a direct FEEL translation was converted.
- **Resolve**: re-check each translation against the operator mapping of the juel-to-feel skill: 0-based → 1-based indexes, `empty`, string quotes, `!` → `not()`, string concatenation with `string()`, ternary → `if ... else`, `==` on mixed types. Fix what the converter got wrong.
- **Verify**: `c8ctl feel evaluate '<expr>' --vars '<json>'` with representative variables (true and false case for conditions). When no cluster is reachable, only use `--engine local` after the user agrees (see the juel-to-feel skill).
- **Record**: `fixed` with `"<old> → <new>"` in the resolution, or `no-action` if the converter output is correct.

### `juel-method-call` — TASK, no auto-fix
- **Means**: the expression calls a method (`${orderService.isVip(customer)}`, `${list.size()}`, `${execution.getVariable("x")}`).
- **Resolve**: follow the juel-to-feel skill's untranslatable-expression decision table: (1) whitelisted pure rewrite (`size()` → `count()`, `getVariable("x")` → `x`, ...), (2) precompute in a worker on a preceding service task, (3) execution listener on the preceding element or the element itself (8.6+), (4) DMN when the logic is a business rule. Options 2–4 change the model; they need the user's choice unless the assessment already recorded one for this group.
- **Verify**: FEEL evaluates; any new element has DI; new job type recorded in `jobTypeBindings[]` (`planned`).
- **Record**: `fixed` with chosen option; new elements as `elementMappings` entries with `status: "manual"`. Waiting for a choice → `open` + open item.

### `juel-execution-access` — TASK, no auto-fix
- **Means**: the expression reads the engine context (`execution.processInstanceId`, `execution.processBusinessKey`, `execution.activityId`, `task.assignee`, `authenticatedUserId`).
- **Resolve**: same flow as `juel-method-call`. Business key → `business-key` entry. Process instance key / element ids → available to workers through the job (`job.getProcessInstanceKey()`, `job.getElementId()`), so precompute in the worker that needs it. Never emulate engine context in FEEL.
- **Record**: as above.

---

## Job types and implementations

### `job-type-derived` — REVIEW, auto-fix
- **Means**: a C7 implementation became `zeebe:taskDefinition type` by standard §3.
- **Resolve**: check the derivation rule (first match wins): external topic unchanged; class → simple name with lower-case first letter; delegateExpression → bean name; expression → bean + capitalized method, original kept as header `c7Expression`; `resultVariable` → header `resultVariable`. Check `retries` (`3`, or the retry-cycle count). Add the `jobTypeBindings[]` entry.
- **Verify**: no two different implementations produced the same type (else → `job-type-collision`); type is case-exact.
- **Record**: `fixed`/`no-action`; `jobTypeBindings[]` `{jobType, c7Implementation, c7Reference, status: "planned"}`.
- **Known tooling tension**: the `c7Expression` header keeps a `${...}` string inside `resources/`, which parity direction 4 ("no `${`") may flag. Do not strip the header (the standard requires it); report the flag to the user if the parity tool raises it.

### `job-type-collision` — TASK, no auto-fix
- **Means**: several elements derive the same job type but do different things. Typical causes: the same bean method called with different arguments (`${orderService.handle(execution, 'reserve')}` and `${orderService.handle(execution, 'release')}` both → `orderServiceHandle`), or two delegate classes with the same simple name in different packages (`com.acme.billing.SendMail` and `com.acme.crm.SendMail` both → `sendMail`).
- **Resolve**: keep ONE job type and add a discriminating task header to each element (e.g. `<zeebe:header key="operation" value="reserve"/>`; for class clashes use the FQCN as the header value, e.g. `key="c7Class"`); Stage 5 implements one dispatcher worker switching on it. Never register the same type twice and never rename the type to dodge the collision (standard §3).
- **Verify**: each colliding element has the header with a distinct value.
- **Record**: `fixed` (model side) with the header key/values; one `jobTypeBindings[]` entry noting "dispatcher on header operation".

### `field-injection` — REVIEW, auto-fix
- **Means**: `camunda:field` values were moved to `zeebe:ioMapping` inputs (or, 8.10+, static string fields of start/end execution listeners to listener task headers).
- **Resolve**: `camunda:string` → FEEL string literal (`="text"`) or static value; `camunda:expression` → translated FEEL. Name the input like the field so the worker reads a variable of the same name.
- **Verify**: no `camunda:field` left; FEEL valid.
- **Record**: `fixed`, listing field → input names; add a note to the job type binding that the worker reads them as variables.

### `connector` — REVIEW, partial
- **Means**: `camunda:connector` (usually `http-connector`).
- **Resolve**: if it is a plain HTTP request (static/FEEL URL, method, headers, body, result read from the JSON body), map to the REST connector `io.camunda:http-json:1` via the camunda-connectors skill and translate the output parameter to a `resultExpression`. If the connector input/output used scripts, Spin XML, or custom code, make it a job type `httpConnector` worker (standard §3) and keep the original configuration in the job type binding notes.
- **Verify**: element template applied completely (template id/version, required inputs); lint clean.
- **Record**: `fixed` with the chosen path; OOTB connector types need no `@JobWorker` (parity direction 5).

### `script-feel` — INFO, auto-fix
- **Means**: a FEEL (or trivially translatable) script became `zeebe:script`.
- **Resolve**: confirm `resultVariable` is set and the expression is prefixed `=`.
- **Record**: `no-action` or `fixed`.

### `script-to-worker` — TASK, no auto-fix (model side yes)
- **Means**: a Groovy/JavaScript/Python/JRuby script (inline, `camunda:resource`, script listener, or script condition) cannot run in C8.
- **Resolve (model)**: script task → `bpmn:serviceTask` with the same id and DI, job type `script-<processId>-<elementId>`, header `c7Script` with the script text (for `camunda:resource`, the resource path as `c7Script` value and the file content recorded in the job type binding), header `resultVariable` when present. Script **conditions** on flows: precompute the value in a worker on the preceding element and make the condition a FEEL read of that variable (juel-to-feel untranslatable flow). If the script is a pure value computation, prefer `zeebe:script` and switch the category resolution to `script-feel` semantics (record why).
- **Verify**: element tag change kept the id; the shape still references it; no `scriptFormat` / `bpmn:script` left on a converted service task.
- **Record**: `fixed` (model side) + `jobTypeBindings[]` with `c7Implementation: "script"`, `c7Reference: "<processId>/<elementId>"`, `status: "planned"`.

---

## Listeners

### `execution-listener` — TASK, partial
- **Means**: a C7 start/end execution listener that C8 supports (8.6+) on that element type.
- **Resolve**: `<zeebe:executionListeners><zeebe:executionListener eventType="start|end" type="<job type>"/>` with the job type from standard §3 applied to the listener implementation. Script listeners use the `script-<processId>-<elementId>` pattern plus a suffix only if the element already has a script job (`-start`/`-end`), recorded in notes. Keep listener order.
- **Verify**: unique `(eventType, type)` per element; job type in `jobTypeBindings[]`.
- **Record**: `fixed` (model side); binding with `c7Implementation: "listener"`.

### `execution-listener-unsupported` — TASK, no auto-fix
- **Means**: `take` listeners, start listeners on start events or boundary events, end listeners on gateways or error end events, any listener below 8.6.
- **Resolve**: present the relocation that preserves timing best and apply only what the user accepts: start-event start listener → process (or enclosing subprocess) start listener (runs for every start event of that scope); `take` listener on a flow → start listener on the flow's target, or an end listener on its source when the source has only this outgoing flow; boundary-event start → start listener of the attached activity; gateway end → start listener of each following element; error end-event end → listener on the catching element.
- **Record**: `open` + open item until decided; then `fixed` with `resolvedBy: "user"` for the relocation choice.

### `task-listener` — TASK, partial
- **Means**: a C7 task listener (8.8+ supports `creating/assigning/updating/completing/canceling`).
- **Resolve**: map events (`create→creating`, `assignment→assigning`, `update→updating`, `complete→completing`, `delete→canceling`) into `zeebe:taskListeners`. `timeout` → TASK: propose a non-interrupting timer boundary event plus a service task (element-mapping §7.2). Target below 8.8: keep `open` with open item.
- **Record**: `fixed` (model side) + job type binding; timeout proposals need the user's acceptance.

---

## Activities

### `user-task` — INFO, auto-fix
- **Means**: user task converted to a Camunda user task (`<zeebe:userTask/>`), assignment/schedule/priority mapped.
- **Resolve**: confirm exactly one `zeebe:userTask`; FEEL assignment expressions evaluate to string / list of strings; due dates are ISO 8601; priority within 0–100 (REVIEW note when C7 values were outside). Form findings are left for Stage 3.
- **Record**: `no-action` or `fixed`.

### `input-output-complex` — WARNING, no auto-fix
- **Means**: `camunda:inputOutput` parameters with `camunda:list`, `camunda:map`, or `camunda:script`, or outputs whose propagation semantics change.
- **Resolve**: list → FEEL list; map → FEEL context (C7 entries are strings unless they were expressions); script → precompute (juel-to-feel untranslatable flow). Check output propagation (element-mapping §4.2).
- **Verify**: `c8ctl feel evaluate` each new expression.
- **Record**: `fixed` with the FEEL; `accepted-risk` only for user-accepted propagation differences.

### `call-activity-mapping` — REVIEW, auto-fix
- **Means**: called element and `camunda:in/out` mapped to `zeebe:calledElement` and `zeebe:ioMapping`.
- **Resolve**: confirm both propagation flags are explicit (`false` unless C7 had `variables="all"` in that direction); every C7 `in`/`out` has a matching input/output; `sourceExpression` translated; binding attributes only on 8.6+.
- **Record**: `fixed`/`no-action`.

### `call-activity-unsupported` — TASK, no auto-fix
- **Means**: `local="true"`, `variableMappingClass`, `variableMappingDelegateExpression`, numeric `calledElementVersion`, tenant id.
- **Resolve**: delegated variable mapping → read the Java class, express its inputs/outputs as `zeebe:input`/`zeebe:output` (REVIEW each), or keep `open` if the class computes values that need a worker. Numeric version → ask: `deployment`, `latest`, or `versionTag` binding. `local="true"` → mappings target the call activity's local scope in C8 anyway for inputs; outputs need explicit mapping — confirm with the user.
- **Record**: `fixed` after the user's choice or when the mapping class is fully expressible; else `open` + open item.

### `multi-instance` — REVIEW, auto-fix
- **Means**: MI collection, element variable, completion condition, and (if detected) result aggregation were mapped.
- **Resolve**: confirm `inputCollection` is FEEL and evaluates to a list; `inputElement` kept; completion condition FEEL; `outputCollection`/`outputElement` only where C7 code aggregated results (name the output after the C7 aggregate variable). A collection computed by a listener on the MI body → precompute earlier (TASK).
- **Record**: `fixed`/`no-action`; aggregation code noted as deletion candidate in the job type binding notes.

### `loop-cardinality` — REVIEW, auto-fix
- **Means**: MI with `loopCardinality` only.
- **Resolve**: `inputCollection="=for i in 1..N return i"` with a guard for `N < 1` (FEEL ranges count down), `loopCardinality` removed.
- **Verify**: evaluate with N = 0, 1, 3.
- **Record**: `fixed`.

### `decision-result-mapping` (BPMN readers) — REVIEW, auto-fix
- **Means**: `camunda:mapDecisionResult` was removed; the variable shape may change.
- **Resolve**: for every element reading the `resultVariable` (gateway conditions, I/O, Java via the code stages), apply the result-shape rules of the c7-dmn-conversion skill: rewrite the readers or add the shape-preserving output mapping. Missing `resultVariable` → `<elementId>Result`.
- **Record**: `fixed` listing the rewritten readers.

---

## Events

### `message-correlation` — TASK, no auto-fix
- **Means**: a message catch event / receive task / boundary needs `zeebe:subscription correlationKey`.
- **Resolve**: find the C7 correlation call for this message name in the code (`correlateMessage`, `createMessageCorrelation(...).processInstanceBusinessKey(...)`, `.processInstanceVariableEquals(...)`, REST `/message` callers). Variable equality → `=<thatVariable>`. Business key → a process variable carrying the key (`business-key` TASK too). Several correlation styles for one message → open item. Message start events need no subscription.
- **Verify**: exactly one `zeebe:subscription` on the `bpmn:message`; the key variable exists in scope when the subscription opens (it is evaluated on element activation).
- **Record**: `fixed` with the evidence (file:line of the C7 correlation call); unknown → `open` + open item.

### `timer` — REVIEW, auto-fix
- **Means**: timer definition kept/translated.
- **Resolve**: literals unchanged; JUEL → FEEL; type allowed on the event (element-mapping §2.2); variables hold ISO 8601 values; INFO about timer start events cancelled on redeploy.
- **Record**: `fixed`/`no-action`.

### `timer-unsupported` — WARNING, no auto-fix
- **Means**: timer type not allowed on that event in C8 (e.g. `timeCycle` on an interrupting boundary, `timeDuration` on a start event) or a cron form C8 does not accept.
- **Resolve**: propose the closest legal form (`timeDuration` start → `timeDate` computed by the starter; cycle on interrupting boundary → `timeDuration` of the first occurrence) and apply after the user agrees.
- **Record**: `open` until decided; then `fixed`/`accepted-risk`.

### `conditional-event` — REVIEW, auto-fix
- **Means**: conditional event kept (8.9+), id added to `conditionalEventDefinition`, filters mapped.
- **Resolve**: FEEL condition; `variableEvents` create/update → `zeebe:conditionalFilter`; `delete` and `variableName` have no equivalent (explain in resolution; ask if behaviour depends on them).
- **Record**: `fixed`; `accepted-risk` for user-accepted filter differences. Target 8.8 → `unsupported-element` BLOCKER instead.

### `conditional-flow` — TASK, auto-fix (gateway insert, review)
- **Means**: a conditional sequence flow leaves an activity (not a gateway); C8 does not evaluate conditions there.
- **Resolve**: insert an exclusive gateway `<activityId>_Gateway` directly after the activity: new flow `<activityId>_ToGateway` from the activity to the gateway; every original outgoing flow keeps its id, condition, and target, with `sourceRef` changed to the gateway; move a `default` attribute from the activity to the gateway. Add a BPMNShape for the gateway (50×50, placed in free space between the activity and its targets) and a BPMNEdge for the new flow; re-route the waypoints of the moved flows so they start at the gateway, and touch no other shape or edge. **Check semantics first**: C7 took *every* outgoing flow whose condition was true plus every unconditional one. An exclusive gateway is equivalent only when the conditions are mutually exclusive and there is no unconditional outgoing flow; otherwise keep the finding `open` and ask the user (an inclusive gateway reproduces C7's behaviour).
- **Verify**: lint (no implicit split), gate, flow ids preserved, worked-examples.md example 2.
- **Record**: `fixed`; new gateway and flow as `elementMappings` entries with `status: "manual"`.

### `error-code-variable` — TASK, no auto-fix
- **Means**: `camunda:errorCodeVariable` / `errorMessageVariable` on an error catch.
- **Resolve**: remove the attributes; record which downstream elements read those variables and which worker throws the error, so Stage 5 passes them as variables in `CamundaError.bpmnError(code, message, variables)`.
- **Record**: `fixed` (model) with the variable names and throwing job types; Stage 5 tracks the worker change.

### `initiator` — TASK, partial
- **Means**: `camunda:initiator="x"` on a start event.
- **Resolve**: removed from the model (converter). Record that every start path (REST, `CamundaClient.newCreateInstanceCommand`, message start publishers, forms) must pass variable `x`; list them in an open item for Stage 4.
- **Record**: `fixed` (model) + open item for callers.

### `business-key` — TASK, no auto-fix
- **Means**: the model reads the business key (`${execution.processBusinessKey}`, call-activity `businessKey` propagation).
- **Resolve**: model expressions read a process variable instead (name agreed with the user, default `businessKey`); call activity per standard §5.7 (8.10 inheritance, else pass the variable). Stage 4 makes starters pass it (8.9+: business id; 8.8: variable/tags).
- **Record**: `fixed` (model side) with the variable name; open item for starters.

---

## DMN, forms, and code categories (not resolved here)

| Category | Severity | What this skill does |
|---|---|---|
| `dmn-namespace`, `dmn-expression-language`, `dmn-hit-policy`, `dmn-input-variable`, `dmn-type`, `decision-result-mapping` (decision side) | INFO/TASK/TASK/TASK/REVIEW/REVIEW | nothing; c7-dmn-conversion resolves them in the same stage |
| `form-generated`, `form-camunda`, `form-embedded`, `form-external`, `form-expression` | TASK/REVIEW/BLOCKER/REVIEW/TASK | ensure `<zeebe:userTask/>`; leave any converter-written `zeebe:formDefinition` untouched; verdict stays `open` for Stage 3 (the embedded BLOCKER needs the Stage 1 decision) |
| `engine-api`, `transaction-boundary`, `java-serialized-variable`, `incident-handler`, `engine-plugin` | TASK | none; stay `open` for Stage 4/5 |
| `test-migration` | REVIEW | none; Stage 6 |

## `official-<messageId>` — severity per official converter

- **Means**: a message from the official Diagram Converter, normalized by `convert_models.py`.
- **Resolve**: map it to the matching standard category and resolve it there (e.g. `official-delegate-expression-as-job-type` → `job-type-derived`; `official-expression-method-not-possible` → `juel-method-call`; `official-correlation-key-hint` → `message-correlation`; `official-form-data` → `form-generated`; `official-conditional-flow` → `conditional-flow`; `official-element-not-supported` → `unsupported-element`; `official-loop-cardinality` → `loop-cardinality`; `official-execution-listener-on-start-event` → `execution-listener-unsupported`; `official-script-job-type` / `official-camunda-script` → `script-to-worker`; `official-attribute-removed` → `attribute-removed`). When both an inventory finding and an official finding describe the same element and issue, resolve once and record the same resolution text on both ids.
- **Record**: verdict on the official finding id; mention the mapped category in the resolution.
- Where the official converter output differs from the standard (e.g. it keeps `bpmn:scriptTask` with a task definition, or writes `zeebe:jobPriorityDefinition` on 8.10), the standard wins; note the difference in the resolution.

## Error variables lost after a caught BPMN error (behavioural, found by the differential test)

- **Means**: a C7 delegate does `setVariable(...)` then throws `BpmnError`; in C8 the worker sends the variables with the error, but Zeebe puts them in the catching event's scope, so they are gone from the process scope after the boundary/catch event completes.
- **Resolve**: `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> map-error-variables --error <errorCode> --vars a,b,c` (adds `zeebe:ioMapping` outputs `=v` -> `v` on every catch event of that error; idempotent). Re-run the gate and `runtime_smoke.py --baseline`.
- **`--vars` must list EVERY variable the Java delegate sets before the throw.** The converter cannot know them: read them from the delegate's `setVariable(...)` calls that precede the `BpmnError` (e.g. the loan sample sets `creditScore`, `creditCheckedAt`, `reviewSla`). A variable left out silently stays in the boundary event's scope and is gone afterwards; the differential baseline reports it as `missing in C8`. Each mapping is `=v` -> `v`, so a throw of the same error code that does not carry `v` would set `v` to null at process scope: if several tasks throw the same code, check each one carries all listed variables.
- Run-specific values (wall-clock timestamps) are handled in the scenario with `baselineIgnoreValue: ["name"]` (variable must still exist on both sides, value not compared), never with `baselineIgnore` (which hides a missing variable).
