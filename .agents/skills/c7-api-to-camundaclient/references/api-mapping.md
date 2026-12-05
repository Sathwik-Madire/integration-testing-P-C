# C7 engine API to CamundaClient

Method names and chains are those of the `io.camunda.client.CamundaClient` of the project's target version. A row marked "Unconfirmed" was not compiled: compile it or check it with the `camunda-docs` skill before use; a row without a mark is confirmed. If the build rejects a chain, do not adapt it from memory: record an open item.

`client` = the injected `CamundaClient`. Every command ends in `.send().join()` (blocking; `.execute()` is the shorter equivalent). `vars` = `Map<String,Object>`.

## Contents
- Commands (write side)
- Queries (read side, eventually consistent)
- No C8 equivalent
- Semantics that change

## Commands (write side, immediately consistent)

| C7 | C8 chain | Note |
|---|---|---|
| `startProcessInstanceByKey(key, vars)` | `client.newCreateInstanceCommand().bpmnProcessId(key).latestVersion().variables(vars).send().join()`; `.getProcessInstanceKey()` is `long` | |
| `startProcessInstanceByKey(key, businessKey, vars)` | `...latestVersion().businessId(bk).variables(vars).send().join()` | target above 8.8 only |
| `startProcessInstanceById(defId, vars)` | `client.newCreateInstanceCommand().processDefinitionKey(long).variables(vars).send().join()` | the key is a long, not the C7 string id; look it up with `newProcessDefinitionSearchRequest()` |
| fixed version | `.bpmnProcessId(key).version(2)` | |
| start and wait for completion | `...variables(vars).withResult().send().join()` | |
| `startProcessInstanceByMessage(name, vars)` | `client.newPublishMessageCommand().messageName(name).withoutCorrelationKey().variables(vars).send().join()` | message start event |
| `createMessageCorrelation(name)...correlate()` | buffered: `client.newPublishMessageCommand().messageName(name).correlationKey(k).timeToLive(Duration.ofMinutes(5)).messageId(id).variables(vars).send().join()` | fire and forget |
| same, caller needs the result, no buffering | `client.newCorrelateMessageCommand().messageName(name).correlationKey(k).variables(vars).send().join()` returns `CorrelateMessageResponse` | no `timeToLive`, no `messageId` on this builder |
| `runtimeService.signalEventReceived(name, vars)` | `client.newBroadcastSignalCommand().signalName(name).variables(vars).send().join()` | |
| `deleteProcessInstance(id, reason)` | `client.newCancelInstanceCommand(processInstanceKey).send().join()` | no reason parameter |
| delete a finished instance's data | `client.newDeleteProcessInstanceCommand(processInstanceKey)` | Unconfirmed: semantics |
| `runtimeService.setVariable(executionId, n, v)` | `client.newSetVariablesCommand(elementInstanceKey).variables(vars).local(false).send().join()` | scope = element instance key (process instance key for process scope); Unconfirmed: `.local(boolean)` |
| `taskService.claim` / `setAssignee` | `client.newAssignUserTaskCommand(userTaskKey).assignee(u).allowOverride(true).send().join()` | set `allowOverride` explicitly; Unconfirmed: its default |
| `taskService.unclaim` | `client.newUnassignUserTaskCommand(userTaskKey).send().join()` | |
| `taskService.complete(id, vars)` | `client.newCompleteUserTaskCommand(userTaskKey).variables(vars).send().join()` | |
| `taskService.saveTask` (due date, follow-up) | `client.newUpdateUserTaskCommand(userTaskKey)` | Unconfirmed: not compiled |
| `managementService.setJobRetries` | `client.newUpdateRetriesCommand(jobKey).retries(3).send().join()` | |
| incident resolve (`setJobRetries` on a failed job) | `client.newResolveIncidentCommand(incidentKey).send().join()` | |
| `runtimeService.createProcessInstanceModification(id)` | `client.newModifyProcessInstanceCommand(pik).activateElement("Task_1").send().join()` | also `terminateElement(long)`, `moveElements(from,to)` |
| `evaluateDecisionTableByKey` | `client.newEvaluateDecisionCommand().decisionId(id).variables(vars).send().join()` | |
| `repositoryService.createDeployment()...deploy()` | `client.newDeployResourceCommand().addResourceFromClasspath("p.bpmn").send().join()` returns `DeploymentEvent` | normally `@Deployment` on the app class instead |

## Queries (read side, eventually consistent: one open item per query)

| C7 | C8 chain | Note |
|---|---|---|
| `createTaskQuery().processInstanceId(i).list()` | `client.newUserTaskSearchRequest().filter(f -> f.processInstanceKey(pik).state(UserTaskState.CREATED)).page(p -> p.limit(50)).send().join().items()` returns `List<UserTask>` | |
| `taskCandidateGroup(g)`, `taskAssignee(u)` | `.filter(f -> f.candidateGroup(g))`, `.filter(f -> f.assignee(u))` | also `candidateUser`, `elementId`, `bpmnProcessId`, `processInstanceVariables(Map)` |
| `createTaskQuery().taskId(id).singleResult()` | `client.newUserTaskGetRequest(userTaskKey).send().join()` | |
| `taskService.getVariables(taskId)` | `client.newUserTaskVariableSearchRequest(userTaskKey).send().join().items()` | |
| `runtimeService.getVariables(id)` / `createVariableInstanceQuery()` | `client.newVariableSearchRequest().filter(f -> f.processInstanceKey(pik).name("amount")).withFullValues().send().join().items()` returns `List<Variable>` | `getValue()` is a JSON string; `isTruncated()` flags long values, so use `withFullValues()` |
| `createProcessInstanceQuery()` | `client.newProcessInstanceSearchRequest().filter(f -> f.processDefinitionId(key).state(ProcessInstanceState.ACTIVE).businessId(bk)).send().join().items()` | |
| `getProcessInstance(id)` | `client.newProcessInstanceGetRequest(pik).send().join()` | |
| `historyService.createHistoricTaskInstanceQuery()` | the user task search with `state(UserTaskState.COMPLETED)` | history depends on secondary-storage retention |
| `historyService.createHistoricProcessInstanceQuery()` | process instance search with `state(COMPLETED)` or `state(TERMINATED)` | Unconfirmed: states other than `ACTIVE` |
| `createIncidentQuery()` | `client.newIncidentSearchRequest().filter(f -> f.processInstanceKey(pik)).send().join().items()` | |
| decision history | `client.newDecisionInstanceSearchRequest()` | Unconfirmed: not compiled |

Search responses: `.items()` is the list; paging with `.page(p -> p.from(0).limit(n))` or `.after(cursor)`.

## No C8 equivalent in the client (TASK finding plus open item, never invent)

| C7 | Reason |
|---|---|
| `suspendProcessInstanceById` / `activateProcessInstanceById` / suspend definition | no such command on `CamundaClient` (only `newSuspendBatchOperationCommand`, for batch operations) |
| `messageEventReceived(name, executionId)` | no execution-id targeting; correlate by message name and correlation key |
| `identityService` (users, groups) | identity is managed in the Orchestration Cluster identity API or admin, not by this migration |
| `historyService` delete and cleanup, history time to live | retention is secondary-storage configuration |
| `managementService` job executor admin (`executeJob`, `getJobDefinition`) | no job executor; workers activate jobs |
| `/engine-rest/...` callers | use the Orchestration Cluster REST API `/v2/...` or this client; never proxy `/engine-rest` |

## Semantics that change

- **Ids**: `processInstanceId` (String) becomes `processInstanceKey` (`long`, JSON string in REST); user task id becomes `userTaskKey` (`long`); job and incident ids are `long` keys. Columns that store C7 ids need a type change.
- **Business key**: `businessId(String)` on create and in the process instance filter replaces it. Message correlation does not use it: the message `correlationKey` must equal the value the BPMN `zeebe:subscription` expression evaluates to.
- **Variables**: `variables(Object)` serialises with the client's JSON mapper; Java-serialised objects and `byte[]` do not work; values read back are JSON strings.
- **Transactions**: a C7 `startProcessInstance` inside the caller's DB transaction was atomic with it; the C8 call is a separate remote call. Record an idempotency open item.
