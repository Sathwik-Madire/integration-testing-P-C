# C7 -> C8 mapping table (delegates, handlers, listeners)

## Contents
- 1. JavaDelegate
- 2. Expression (bean call)
- 3. Variables, business key, process instance
- 4. External task
- 5. Execution listener
- 6. Task listener `completing`
- 7. Errors, failure, retry
- 8. Field injection
- 9. Script task worker

Imports used below (`io.camunda.client.*`): `annotation.JobWorker`, `annotation.Variable`, `annotation.ProcessInstanceKey`, `annotation.JobKey`, `api.response.ActivatedJob`, `api.worker.JobClient`, `exception.CamundaError`. Snippets are patterns: confirm signatures against the target version's client before copying (a row marked Unconfirmed was not checked).

## 1. JavaDelegate (`camunda:class` or `camunda:delegateExpression`)

C7 (`delegate/RiskScoreDelegate`, shortened):
```java
public class RiskScoreDelegate implements JavaDelegate {
  public void execute(DelegateExecution execution) {
    String name = (String) execution.getVariable("customerName");
    int score = calculate(name);
    execution.setVariable("riskScore", score);
    if (score < 500) throw new BpmnError("ORDER_REJECTED");
  }
}
```
C8 (`worker/RiskScoreWorker`): business logic moved to `service/RiskScoreService`.
```java
@Component
public class RiskScoreWorker {
  public interface RiskScoreService { int calculateScore(String name, String employmentType); }
  private final RiskScoreService service;
  public RiskScoreWorker(RiskScoreService service) { this.service = service; }

  @JobWorker(type = "riskScoreDelegate")
  public Map<String, Object> handle(
      ActivatedJob job,
      @Variable(name = "customerName") String customerName,
      @Variable(name = "employmentType", optional = true) String employmentType) {
    int score = service.calculateScore(customerName, employmentType);
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("riskScore", score);
    if (score < 500) {
      throw CamundaError.bpmnError("ORDER_REJECTED", "Score " + score + " too low", out); // see section 7
    }
    return out;
  }
}
```
Notes: `delegateExpression="${bean}"` is the same: the job type is already fixed by the model, the bean class is the source. Do NOT keep `JavaDelegate`/`DelegateExecution` in the new class. Always `@Variable(name = "x")` (unnamed relies on `-parameters`).

## 2. `camunda:expression="${orderService.reserve(orderId)}"` (bean call)

One expression for the job type: dedicated worker calling the bean method (the job type is `c7Expression`-based by the converter; see migration standard 3). Several different expressions on one type: SKILL.md case D (dispatcher).
```java
@JobWorker(type = "orderService-reserve")
public Map<String, Object> reserve(@Variable(name = "orderId") String orderId) {
  return Map.of("reservationId", orderService.reserve(orderId));   // resultVariable header -> key
}
```
Notes: the result variable name comes from the header `resultVariable` (C7 `camunda:resultVariable`). Copy the job type from the model; never rename it.

## 3. Variables, business key, process instance

| C7 | C8 | Note |
|---|---|---|
| `execution.getVariable("x")` | `@Variable(name = "x") T x` | absence tolerated in C7 -> `optional = true` |
| `getVariableTyped`, Spin `S(...)`, `ObjectValue` | plain Java type / JSON `Map` | Java-serialized / `FileValue`: TASK `java-serialized-variable` |
| `execution.setVariable("y", v)` | `out.put("y", v)` in the returned map | process scope |
| `setVariableLocal` | return it; add a `zeebe:output` only if the user approves | TASK `input-output-complex` |
| `removeVariable` | return the name with value `null` | REVIEW; C8 cannot delete |
| `getProcessInstanceId()` | `@ProcessInstanceKey long key` or `job.getProcessInstanceKey()` | String id -> long key |
| `getProcessBusinessKey()` | not on the job: read a variable, e.g. `(String) job.getVariablesAsMap().get("businessKey")` | the process must set it (TASK `business-key`) |
| `getCurrentActivityId()` / `getProcessDefinitionId()` | `job.getElementId()` / `job.getBpmnProcessId()` (`getProcessDefinitionKey()` is the numeric key) | |
| `getTenantId()` | `job.getTenantId()` | |
| job id | `@JobKey long jobKey` or `job.getKey()` | idempotency key |

Example: `handle(ActivatedJob job, @ProcessInstanceKey long pik, @JobKey long jobKey, @Variable(name = "customerName") String name)`.

## 4. External task (Java client or Spring `@ExternalTaskSubscription`)

C7 (`external/BlocklistCheckHandler`, shortened):
```java
@ExternalTaskSubscription(topicName = "blocklist-check", lockDuration = 30_000L,
    variableNames = {"customerEmail", "orderAmount"})
public class BlocklistCheckHandler implements ExternalTaskHandler {
  public void execute(ExternalTask task, ExternalTaskService service) {
    try {
      if (blocked(domain)) { service.handleBpmnError(task, "ORDER_REJECTED", "blocked"); return; }
      service.complete(task, Map.of("flagged", suspected));
    } catch (RuntimeException e) {
      service.handleFailure(task, "failed: " + e.getMessage(), e.toString(), remaining, 10_000L);
    }
  }
}
```
C8 (`worker/BlocklistCheckWorker`): pure rules in `service/BlocklistCheckService`.
```java
@JobWorker(type = "blocklist-check", timeout = 30_000L, fetchVariables = {"customerEmail", "orderAmount"})
public Map<String, Object> handle(ActivatedJob job,
    @Variable(name = "customerEmail") String email, @Variable(name = "orderAmount") Number amount) {
  try {
    if (service.isBlockedDomain(service.domainOf(email))) {
      throw CamundaError.bpmnError("ORDER_REJECTED", "blocked: " + service.domainOf(email));
    }
    return Map.of("flagged", service.isFlagged(amount, email));
  } catch (CamundaError e) {
    throw e;                       // do not wrap the BPMN error below
  } catch (RuntimeException e) {
    throw CamundaError.jobError("failed: " + e.getMessage(), null,
        Math.max(job.getRetries() - 1, 0), Duration.ofSeconds(10), e);
  }
}
```
| C7 external task API | C8 |
|---|---|
| topic | job type (same string) |
| `lockDuration` (ms) | `@JobWorker(timeout = ms)` |
| `variableNames` / `variables(...)` | `fetchVariables = {...}` (or `@Variable` params) |
| `complete(task, vars)` | return the map |
| `handleBpmnError(task, code, msg[, vars])` | `throw CamundaError.bpmnError(code, msg[, vars])` |
| `handleFailure(task, msg, details, retries, backoffMs)` | `throw CamundaError.jobError(msg, vars, retries, Duration.ofMillis(backoffMs))` |
| `extendLock(task, ms)` | inject `CamundaClient`: `client.newUpdateTimeoutCommand(job.getKey()).timeout(ms).send().join()` |
| `complete(id, processVars, localVars)` | two scopes: inspect each branch; ask for a model-side `zeebe:output` (never drop silently) |
| `externalTask.getBusinessKey()` | section 3 |

Also remove the C7 external-task client dependency and `camunda.bpm.client.*` keys (skill `c7-api-to-camundaclient`).

## 5. Execution listener (F)

C7: `class AuditExecutionListener implements ExecutionListener { notify(DelegateExecution e) { e.getEventName(); e.getCurrentActivityId(); ... e.setVariable(...) } }`.
C8: one job type serves start and end; execution listeners CAN return variables. No BPMN errors from a listener.
```java
@JobWorker(type = "auditExecutionListener")
public Map<String, Object> audit(ActivatedJob job) {
  String event = job.getListenerEventType() == null
      ? "unknown" : job.getListenerEventType().name().toLowerCase();   // START / END
  return Map.of("lastAuditEvent", event + ":" + job.getElementId());
}
```
Notes: `getEventName()` -> `job.getListenerEventType()`; `getCurrentActivityId()` -> `job.getElementId()`. A listener on a multi-instance body that computes the collection must become a preceding service task (model change, needs user approval).

## 6. Task listener `completing` (G)

C7: `TaskListener` `event="complete"`: validates, throws to roll back, and calls `delegateTask.setVariable(...)`.
C8: a `completing` listener job CANNOT return variables (camunda/camunda#23702). Keep only validation; deny on failure. Denial makes the completion call return 409 INVALID_STATE, the task stays `CREATED`, no incident (do not use `jobError` for this: it raises an incident).
```java
@JobWorker(type = "reviewCompleteListener", autoComplete = false)
public void review(JobClient client, ActivatedJob job) {     // JobClient = io.camunda.client.api.worker.JobClient
  Object approved = job.getVariablesAsMap().get("approved");  // completion payload is visible here
  String assignee = job.getUserTask() == null ? null : job.getUserTask().getAssignee();
  if (!(approved instanceof Boolean)) {                       // read the type yourself: deny, not a binding failure
    client.newCompleteCommand(job)
        .withResult(r -> r.forUserTask().deny(true).deniedReason("'approved' must be true or false"))
        .send().join();
    return;
  }
  client.newCompleteCommand(job).send().join();
}
```
Variables the C7 listener set (`reviewOutcome`, `reviewedBy`): they go in the user-task completion payload (`POST /v2/user-tasks/{key}/completion` or the form). Add one `openItems[]` entry per variable for the caller. `timeout` task listeners: TASK (boundary timer in the model). Unconfirmed: `getAssignee()` with a non-empty assignee.

## 7. Errors, failure, retry

| C7 | C8 |
|---|---|
| `throw new BpmnError("CODE", msg)` | `throw CamundaError.bpmnError("CODE", msg)` (same code as the model) |
| `setVariable(...)` then `throw BpmnError` | `throw CamundaError.bpmnError("CODE", msg, varsMap)` AND a boundary output mapping (below) |
| exception -> job retry, `failedJobRetryTimeCycle` `R3/PT10S` | `throw CamundaError.jobError(msg, vars, Math.max(job.getRetries() - 1, 0), Duration.ofSeconds(10), e)`; initial retries come from the model's `zeebe:taskDefinition retries` (or `@JobWorker(maxRetries)`; Unconfirmed semantics: check with `camunda-docs`) |
| `execution.createIncident(...)` | `throw CamundaError.jobError(msg, null, 0)` |
| `camunda:errorCodeVariable` consumer | also pass code/message as variables (migration standard 5.10) |
| other `RuntimeException` | by default the starter fails the job (retries - 1, incident at 0). Do not use it for modelled outcomes |

BPMN error with variables: they are set in the scope of the CATCHING event and vanish when it completes. To keep C7 behaviour list EVERY variable the delegate set before the throw:
`python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> map-error-variables --error <CODE> --vars riskScore,scoredAt,reviewDeadline`
(adds `zeebe:ioMapping` outputs on the catching boundary event; afterwards the process scope holds them). Then rerun `python .claude/skills/c8-worker-app/scripts/generate_app.py` (copies models into the app; see SKILL.md step 3).

Unconfirmed: the `jobError` retry and back-off path was not run against a cluster.

## 8. Field injection (`camunda:field`)

C7: `private Expression notificationType; ... (String) notificationType.getValue(execution)`; the BPMN has `<camunda:field name="notificationType"><camunda:string>APPROVED</camunda:string></camunda:field>`.
C8 (two tasks share one job type, values APPROVED and DECLINED): the converter wrote `zeebe:input target="notificationType"`; read it as an ordinary variable and delete the `Expression` field.
```java
@JobWorker(type = "notifyCustomerDelegate")
public Map<String, Object> handle(@Variable(name = "notificationType") String notificationType,
    @Variable(name = "customerEmail") String email) {
  return Map.of("lastNotification", notificationType);
}
```
An untranslatable JUEL field expression: finding `juel-method-call` (skill `juel-to-feel`).

## 9. Script task worker (H)

The service task keeps the script in header `c7Script`; job type `script-<processId>-<elementId>`. Re-implement the effect in Java (Groovy/JS number types, null handling), keep the script text in the Javadoc, unit-test every branch.
```java
/* c7Script (Groovy): total = price * qty */
@JobWorker(type = "script-orderProcess-calcTotal")
public Map<String, Object> calcTotal(@Variable(name = "price") Number price, @Variable(name = "qty") Number qty) {
  return Map.of("total", price.doubleValue() * qty.longValue());
}
```

