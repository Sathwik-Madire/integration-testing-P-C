# Camunda 7 → 8 Migration Standard

Authoritative rules for every conversion Orkest-Migrate performs. Skills cite this standard; they do not restate or contradict it. Layout, naming, and file formats are defined in `docs/migration-architecture.md`.

---

## 1. Principles

1. **Faithful, minimal change.** Convert what C7 did; do not redesign, rename, re-layout, or "improve" a process. Element ids, process ids, decision ids, message names, error codes, variable names, and BPMN DI are preserved.
2. **Originals are read-only.** The C7 input and `projects/<slug>/c7-source/` are never edited. Converted artifacts live in `projects/<slug>/resources/` and `projects/<slug>/app/`.
3. **Deterministic first, AI second.** The converter (official CLI or builtin) does the mechanical pass. Claude only resolves recorded findings, and records every resolution in the bindings file.
4. **Never guess a mapping.** If a construct has no C8 equivalent at the target version, record a finding (`TASK` or `BLOCKER`) and an open item. Never invent behavior.
5. **Never offer a feature above the target version.** Every rule below states its minimum C8 version.
6. **Parse XML with a namespace-aware parser.** Never edit BPMN/DMN with regex. Python: `xml.etree.ElementTree` with explicit namespaces (or `lxml`).
7. **No secrets in reports.** Replace credentials, tokens, and private URLs with `<redacted>`.
8. **Every WARNING, TASK, and REVIEW finding needs a recorded verdict** in `findingResolutions[]` before Stage 7.

---

## 2. Namespaces

| Prefix | URI |
|---|---|
| bpmn | `http://www.omg.org/spec/BPMN/20100524/MODEL` |
| bpmndi | `http://www.omg.org/spec/BPMN/20100524/DI` |
| dc | `http://www.omg.org/spec/DD/20100524/DC` |
| di | `http://www.omg.org/spec/DD/20100524/DI` |
| camunda (C7) | `http://camunda.org/schema/1.0/bpmn` |
| camunda (C7 DMN) | `http://camunda.org/schema/1.0/dmn` |
| zeebe (C8) | `http://camunda.org/schema/zeebe/1.0` |
| modeler | `http://camunda.org/schema/modeler/1.0` |
| DMN 1.3 | `https://www.omg.org/spec/DMN/20191111/MODEL/` |
| DMN 1.1 (C7 legacy) | `http://www.omg.org/spec/DMN/20151101/dmn.xsd` |
| DMN 1.2 | `http://www.omg.org/spec/DMN/20180521/MODEL/` |

Converted BPMN `definitions` carry `xmlns:zeebe`, `xmlns:modeler`, `modeler:executionPlatform="Camunda Cloud"`, `modeler:executionPlatformVersion="<target>.0"`, and no `xmlns:camunda` once no camunda attribute remains. Every executable process keeps `isExecutable="true"`.

---

## 3. Job types

A C7 implementation that becomes a C8 job gets a job type by these rules (first match wins):

| C7 implementation | Job type |
|---|---|
| `camunda:type="external"` + `camunda:topic="T"` | `T` (unchanged) |
| `camunda:class="com.acme.ChargeCardDelegate"` | simple class name, first letter lower-cased: `chargeCardDelegate` |
| `camunda:delegateExpression="${chargeCard}"` | bean name: `chargeCard` |
| `camunda:expression="${paymentService.charge(execution)}"` | `paymentServiceCharge` (bean + capitalized method); the original expression is kept as task header `c7Expression` |
| `camunda:connector` with `connectorId="http-connector"` | OOTB REST connector (`io.camunda:http-json:1`) when the call is a plain HTTP request; otherwise a worker whose job type is the connector id (`http-connector`) |
| script task, language ≠ FEEL | `script-<processId>-<elementId>` worker, script kept as header `c7Script` (see §5.4) |
| execution listener (8.6+) | same rules as above applied to the listener implementation |
| task listener (8.8+) | same rules as above applied to the listener implementation |

Job types are case-sensitive and must match `@JobWorker(type = "...")` exactly. When several C7 elements collapse to one job type with different behavior (typically `camunda:expression` on one bean), implement ONE dispatcher worker that switches on a task header; never register the same job type twice.

---

## 4. Element support matrix (C8 minimum version)

| C7 BPMN construct | C8 support | Conversion |
|---|---|---|
| None/message/timer/signal start event | yes (signal start 8.2+) | keep; see §5 for attributes |
| Conditional start / intermediate / boundary event | 8.9+ | keep; add missing ids; `variableName` filter and `variableEvents="delete"` are not supported → finding |
| Error, escalation (8.2+), compensation (8.5+), terminate, link events | yes | keep; error/escalation codes must be static literals |
| Cancel event, transaction subprocess | **no** | `BLOCKER` – redesign |
| Multiple / parallel-multiple events | **no** | `BLOCKER` – redesign |
| Complex gateway | **no** | `BLOCKER` – redesign into exclusive/parallel structure |
| Exclusive, parallel, event-based gateway | yes | keep |
| Inclusive gateway | fork 8.1+, join 8.6+ | keep |
| Conditional sequence flow leaving an activity (not a gateway) | **no** | `TASK` – insert an exclusive gateway after the activity, keep flow ids |
| Service / send task | yes | job type per §3 |
| Business rule task | yes | `zeebe:calledDecision` (see §5.6) |
| Script task | FEEL only | see §5.4 |
| User task | yes (`zeebe:userTask`, 8.5+) | always convert to a Camunda user task on 8.5+, including form-free tasks |
| Manual task, undefined task | yes | keep |
| Receive task | yes (not as process instantiation) | needs `zeebe:subscription correlationKey` |
| Embedded / event subprocess | yes | keep |
| Ad-hoc subprocess | 8.7+ | keep |
| Call activity | yes | see §5.7 |
| Multi-instance (parallel/sequential) | yes | see §5.8 |
| `standardLoopCharacteristics` | **no** | `BLOCKER` – redesign as gateway loop or multi-instance |
| Compensation event subprocess | **no** | `BLOCKER` |
| CMMN | **no** | `BLOCKER` – manual redesign in BPMN |
| Data objects, data stores, associations, text annotations, groups, lanes, pools, message flows | yes (ignored by engine) | keep for documentation |

---

## 5. Attribute and extension mapping

### 5.1 Process and start event

| C7 | C8 |
|---|---|
| `camunda:versionTag` | `zeebe:versionTag value` (8.6+); below → removed + INFO |
| `camunda:historyTimeToLive`, `camunda:isStartableInTasklist`, `camunda:candidateStarterUsers/Groups`, `camunda:jobPriority`, `camunda:taskPriority` | removed (INFO); task priority → see §5.5 |
| `camunda:initiator="x"` on start event | removed; `TASK`: callers must pass the starter as a variable `x` |
| `camunda:asyncBefore`, `camunda:asyncAfter`, `camunda:exclusive` | removed (INFO); see §6 transactions |
| `camunda:failedJobRetryTimeCycle` on a job-based element | `zeebe:taskDefinition retries` = cycle count (REVIEW: backoff moves to the worker); elsewhere removed |

### 5.2 Expressions (JUEL → FEEL)

All C8 expressions are FEEL prefixed with `=`. Translation rules live in the `juel-to-feel` skill. Summary:

| JUEL | FEEL |
|---|---|
| `${amount > 1000}` | `=amount > 1000` |
| `${approved}` / `${!approved}` | `=approved` / `=not(approved)` |
| `${a == 'x' && b != null}` | `=a = "x" and b != null` |
| `${a ? b : c}` | `=if a then b else c` |
| `${empty list}` | `=list = null or count(list) = 0` |
| `${customer.name}` | `=customer.name` |
| `${list[0]}` | `=list[1]` (FEEL lists are 1-based) |
| `${"Hello " += name}` / string concat | `="Hello " + string(name)` |
| method call `${bean.method(x)}`, `${execution.getVariable("x")}`, `${task.assignee}` | not translatable → `TASK` finding `juel-method-call`; resolve by precomputing the value in a worker, an execution listener (8.6+), or a DMN decision |
| `${execution.processBusinessKey}` | no direct FEEL equivalent in model expressions → `TASK` (`business-key`): pass the value as a process variable. Call-activity business-key propagation is handled in §5.7 (8.10+) |

A static literal (no `${`) stays a literal. Timer ISO 8601 literals stay unprefixed.

### 5.3 Service tasks, send tasks, external tasks, connectors

`camunda:class | delegateExpression | expression | type="external"` → `<zeebe:taskDefinition type="<job type per §3>" retries="3"/>`. `camunda:topic` is consumed. `camunda:resultVariable` on an expression task → task header `resultVariable` and the worker returns that variable. `camunda:field` (field injection) → `zeebe:ioMapping` input (literal or FEEL) and the worker reads it as a variable; on 8.10+ static string fields of start/end execution listeners may become task headers.

### 5.4 Script tasks

| C7 | C8 |
|---|---|
| `scriptFormat="feel"` (or a trivially translatable JUEL/JS expression) | `<zeebe:script expression="=..." resultVariable="..."/>` |
| Groovy / JavaScript / Python / JRuby inline script | service task with job type `script-<processId>-<elementId>`; the script text is kept as task header `c7Script` for review; Stage 5 implements a Java worker that reproduces the behavior (`TASK`) |
| `camunda:resource` external script | same as above; the resource content is copied into the worker's comments (`TASK`) |

Element ids stay the same even when a script task becomes a service task. The DI shape is kept.

### 5.5 User tasks

| C7 | C8 (8.5+) |
|---|---|
| user task (any) | add `<zeebe:userTask/>` |
| `camunda:assignee` | `zeebe:assignmentDefinition assignee` (FEEL or literal) |
| `camunda:candidateUsers` / `candidateGroups` | `zeebe:assignmentDefinition candidateUsers` / `candidateGroups` (comma list literal or FEEL list) |
| `camunda:dueDate` / `followUpDate` | `zeebe:taskSchedule dueDate` / `followUpDate` (FEEL, ISO 8601 date-time) |
| `camunda:priority` | `zeebe:priorityDefinition priority` (8.6+, 0–100; REVIEW if C7 range differs) |
| `camunda:formKey`, `camunda:formRef`, `camunda:formData`, `camunda:formProperty` | see §5.9 |
| task listener `create/assignment/update/complete/delete` | `zeebe:taskListener eventType="creating/assigning/updating/completing/canceling"` (8.8+); `timeout` listener → `TASK` (use a non-interrupting boundary timer) |

### 5.6 Business rule tasks and DMN

| C7 | C8 |
|---|---|
| `camunda:decisionRef="d"` | `<zeebe:calledDecision decisionId="d" resultVariable="..."/>` |
| `camunda:resultVariable` | `resultVariable` (required in C8; if missing, use `<elementId>Result` and REVIEW) |
| `camunda:mapDecisionResult` | removed. Result shape in C8 depends on hit policy and output count: single output + single rule → value; multiple outputs → context; COLLECT/RULE ORDER → list. Gateways reading the result must be checked (REVIEW) |
| `camunda:decisionRefBinding/VersionTag` | `bindingType` / `versionTag` (8.6+) |
| DMN namespace 1.1/1.2 | upgrade to DMN 1.3 namespace |
| `expressionLanguage="juel|javascript|groovy"` on inputs/entries | translate to FEEL or `TASK` |
| `camunda:inputVariable` | not supported (TASK): rewrite entries to reference the input expression |
| `typeRef="long|double|integer"` | `number`; `typeRef="date"` stays `date` (REVIEW) |
| hit policy PRIORITY, OUTPUT ORDER | not supported → `TASK` (redesign: COLLECT + FEEL post-processing, or FIRST with reordered rules) |
| `camunda:historyTimeToLive`, `camunda:versionTag` on decisions | removed (INFO) |
| decision / output names | C8 output names are used as FEEL context keys; names with spaces or `-` → REVIEW |

### 5.7 Call activities

| C7 | C8 |
|---|---|
| `calledElement="p"` | `<zeebe:calledElement processId="p" propagateAllChildVariables="false"/>` |
| `camunda:in source="a" target="b"` / `sourceExpression` | `zeebe:input source="=a"` / `="..."` with `target="b"` |
| `camunda:out source="a" target="b"` | `zeebe:output source="=a" target="b"` |
| `camunda:in variables="all"` | `propagateAllParentVariables="true"` (8.3+); C7 passed nothing without it, so set `propagateAllParentVariables="false"` when absent |
| `camunda:out variables="all"` | `propagateAllChildVariables="true"`; otherwise `false` with explicit outputs |
| `camunda:in businessKey="#{execution.processBusinessKey}"` | 8.10+: business id is inherited; earlier: TASK (pass as variable) |
| `local="true"`, `variableMappingClass`, `variableMappingDelegateExpression`, numeric `calledElementVersion` | not supported → TASK |
| `calledElementBinding/VersionTag` | `bindingType` / `versionTag` (8.6+) |

### 5.8 Multi-instance

| C7 | C8 |
|---|---|
| `camunda:collection="${items}"` | `zeebe:loopCharacteristics inputCollection="=items"` |
| `camunda:elementVariable="item"` | `inputElement="item"` |
| `loopCardinality` only (no collection) | `inputCollection="=for i in 1..N return i"` (REVIEW) |
| `completionCondition` JUEL | FEEL `completionCondition` (C7 built-ins `nrOfInstances`, `nrOfCompletedInstances`, `nrOfActiveInstances` exist in C8 too) |
| C7 result aggregation code (listeners/delegates collecting outputs) | `outputCollection` + `outputElement` (REVIEW; worker code becomes a deletion candidate) |
| `camunda:asyncBefore` on MI body | removed (INFO) |

### 5.9 Forms

| C7 surface | Decision options | Default |
|---|---|---|
| Generated (`camunda:formData` / `formField`, legacy `formProperty`) | generate a `.form` (form-js, schemaVersion 18) reproducing fields, types, defaults, required/readonly; link via `zeebe:formDefinition formId bindingType="deployment"` | generate, review-gated |
| Camunda Form (`camunda:formRef`, or `formKey="camunda-forms:..."`) | copy the `.form`, set `executionPlatform: "Camunda Cloud"` + `executionPlatformVersion`, relink by form id; JUEL inside → TASK | relink |
| Embedded HTML (`formKey="embedded:app:..."` / `embedded:deployment:...`) | rebuild as `.form` (data contract only, never the UI) **or** keep as external form (`zeebe:formDefinition externalReference`) served by an app | **BLOCKER** until the user decides |
| External / custom app key (`app:...`, URLs) | `externalReference` | external |
| Expression form key (`${...}`) | decide per value | TASK |
| No form (generic task form) | Tasklist shows variables only; optionally generate a form | no-form + INFO |

A form is linked only after its `formBindings[].accepted` is `true`.

### 5.10 Messages, signals, timers, errors

- Message catch events and receive tasks need exactly one `<zeebe:subscription correlationKey="=..."/>` on the `bpmn:message`. The correlation key comes from the code that correlated the message in C7 (`correlateMessage(name, businessKey|processVariables)`); if it cannot be determined → TASK + open item. Message start events need none.
- Timers: `timeDate` everywhere; `timeDuration` on boundary/intermediate/event-subprocess; `timeCycle` on start and non-interrupting events. JUEL timer expressions → FEEL. Deploying a new version of a process with a timer start event cancels the previous version's timer – record an INFO.
- Error/escalation codes must be static. `camunda:errorCodeVariable` / `errorMessageVariable` on error catch events are not supported → TASK: the throwing worker must also set the code/message as variables (e.g. via `CamundaError.bpmnError(code, message, variables)`), and the TASK records which variables downstream elements read.
- Signal throw with `camunda:in variables="all"` → TASK.

### 5.11 Execution listeners

C7 execution listeners on `start`/`end` → `<zeebe:executionListener eventType="start|end" type="<job type>"/>` (8.6+). `take` listeners and listeners below 8.6 → TASK. A `start` listener on a process start event is not supported → move to the enclosing process/subprocess only with user approval (TASK). C8 listeners are jobs: they block the element, cannot throw BPMN errors, and run outside the C7 transaction.

---

## 6. Code semantics that change

| C7 | C8 | Consequence |
|---|---|---|
| `JavaDelegate.execute(DelegateExecution)` | `@JobWorker(type=...)` method with `@Variable` params, returning a `Map` | at-least-once delivery: every worker must be idempotent |
| Shared engine transaction (delegate + DB write roll back together) | each job completes independently | record per delegate whether C7 relied on rollback (TASK if yes) |
| `throw new BpmnError("CODE")` | `throw CamundaError.bpmnError("CODE", "message")` | |
| `RuntimeException` → incident after retries | same; retries/backoff via `CamundaError.jobError(...)` or `retries` | |
| `execution.setVariable` | return output map / `@VariablesAsType` | |
| `RuntimeService`, `TaskService`, `RepositoryService` | `CamundaClient` (`newCreateInstanceCommand`, `newCorrelateMessageCommand`/`newPublishMessageCommand`, `newUserTaskCompleteCommand`, `newDeployResourceCommand`, search requests) | queries are eventually consistent → open item per query |
| `HistoryService`, `ManagementService`, `IdentityService`, engine plugins, `IncidentHandler` | no 1:1 equivalent | TASK per call site |
| `businessKey` | 8.9+: business id; 8.8: tags or a variable | |
| `processDefinitionKey` (C7 string id) | `bpmnProcessId`/`processDefinitionId` | |
| `processInstanceId` (string) | `processInstanceKey` (long, serialized as string in REST) | app tables storing ids need a column change |
| Java-serialized / Spin / file variables | JSON only | TASK per variable type |
| `camunda.bpm.*` config | `camunda.client.*` | |
| `camunda-bpm-assert`, `ProcessEngineRule/Extension`, `@Deployment` | CPT: `@CamundaSpringProcessTest`/`@CamundaProcessTest`, `@TestDeployment`, `CamundaAssert` | 8.9+ only |

---

## 7. Finding categories

| Category | Default severity | Auto-fix |
|---|---|---|
| `attribute-removed` | INFO | yes |
| `namespace` | INFO | yes |
| `job-type-derived` | REVIEW | yes |
| `job-type-collision` | TASK | no (dispatcher) |
| `juel-simple` | REVIEW | yes |
| `juel-method-call` | TASK | no |
| `juel-execution-access` | TASK | no |
| `script-feel` | INFO | yes |
| `script-to-worker` | TASK | no |
| `execution-listener` | TASK | partial (model yes, worker no) |
| `execution-listener-unsupported` | TASK | no |
| `task-listener` | TASK | partial |
| `field-injection` | REVIEW | yes (ioMapping) |
| `input-output-complex` | WARNING | no |
| `user-task` | INFO | yes |
| `form-generated` | TASK | yes (generate, review-gated) |
| `form-camunda` | REVIEW | yes (relink) |
| `form-embedded` | BLOCKER | no (decision) |
| `form-external` | REVIEW | yes |
| `form-expression` | TASK | no |
| `call-activity-mapping` | REVIEW | yes |
| `call-activity-unsupported` | TASK | no |
| `multi-instance` | REVIEW | yes |
| `loop-cardinality` | REVIEW | yes |
| `message-correlation` | TASK | no (needs key) |
| `timer` | REVIEW | yes |
| `timer-unsupported` | WARNING | no |
| `conditional-flow` | TASK | yes (gateway insert, review) |
| `conditional-event` | REVIEW | yes |
| `error-code-variable` | TASK | no |
| `dmn-namespace` | INFO | yes |
| `dmn-expression-language` | TASK | partial |
| `dmn-hit-policy` | TASK | no |
| `dmn-input-variable` | TASK | no |
| `dmn-type` | REVIEW | yes |
| `decision-result-mapping` | REVIEW | yes |
| `unsupported-element` | BLOCKER | no |
| `cmmn` | BLOCKER | no |
| `initiator` | TASK | partial |
| `business-key` | TASK | no |
| `engine-api` | TASK | no |
| `transaction-boundary` | TASK | no |
| `java-serialized-variable` | TASK | no |
| `connector` | REVIEW | partial |
| `incident-handler` | TASK | no |
| `engine-plugin` | TASK | no |
| `test-migration` | REVIEW | partial |
| `eventual-consistency` | REVIEW | no (Stage 5 code: C8 search is eventually consistent; owner c7-api-to-camundaclient) |
| `http-topology` | INFO (REVIEW for `/engine-rest` callers) | no (Stage 1 decision; engine-rest callers handled by c7-api-to-camundaclient) |
| `timer-deployment` | INFO | n/a (Stage 2 awareness: a new version replaces the timer) |
| `docs-inventory` | INFO | n/a (Stage 1 evidence only) |
| `ci-inventory` | INFO | n/a (Stage 1 evidence only) |
| `converter-builtin` | WARNING | n/a (the builtin converter produced the models; a fallback from `auto` also opens `OI-converter`) |
| `data-migration-start-event` | WARNING | no (no process-level None Start Event: the runtime Data Migrator cannot migrate this process until a temporary one is added) |
| `official-<messageId>` | per official converter | n/a |

Severity meaning: `INFO` – nothing to do; `REVIEW` – auto-converted, confirm; `WARNING` – partially converted, behavior may differ; `TASK` – manual work required before runtime verification; `BLOCKER` – stop and ask the user.

---

## 8. Data migration

Running instances, history, and identity are out of scope for the model/code stages. The `c7-data-migration` skill (Part 1) produces a plan for the official Data Migrator; Part 2 runs it ONLY with the user's explicit, recorded approvals: preflight, rehearsal on a copy of the C7 database and a disposable cluster, reconciliation, then a second approval for production (`.claude/skills/c7-data-migration/scripts/data_migrate.py`). Runtime instances need a process-level None Start Event with an `end` execution listener of type `migrator`; that listener creates a job for every new instance, so it lives only in the migration-window copies `resources-data-migration/` (`convert_models.py --migrator-listener`). History needs Self-Managed with an RDBMS as C8 secondary storage and C7 history level FULL; SaaS cannot migrate history. The data migrator is never reimplemented and no credential is written to a file or log. The final reports (`MIGRATION_REPORT.md` and `MIGRATION_OUTCOME_REPORT.md`) always state the data-migration status.
