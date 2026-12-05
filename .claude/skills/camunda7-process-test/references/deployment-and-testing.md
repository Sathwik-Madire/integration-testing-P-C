# Deploying & testing a Camunda 7 process

## Contents

- Deploy via REST (`/engine-rest`)
- Spring Boot
- Camunda Modeler
- Tests (JUnit 5 + camunda-bpm-assert)
- Seeing a running instance (Modeler vs Cockpit vs your app)

## Deploy via REST (`/engine-rest`)

Deploy resources (one `-F` part per `.bpmn`/`.dmn`/`.form`/`.html`):
```bash
curl -w "\n" -H "Accept: application/json" \
  -F "deployment-name=my-deployment" \
  -F "enable-duplicate-filtering=true" \
  -F "deploy-changed-only=true" \
  -F "process.bpmn=@process.bpmn" \
  -F "discount.dmn=@discount.dmn" \
  http://localhost:8080/engine-rest/deployment/create
```

Start an instance by process key:
```bash
curl -H "Content-Type: application/json" \
  -d '{"variables":{"amount":{"value":1000,"type":"Integer"}},"businessKey":"ORDER-42"}' \
  http://localhost:8080/engine-rest/process-definition/key/myProcess/start
```

## Spring Boot

- Starter: `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter`
  (`-rest` adds REST, `-webapp` adds Cockpit/Tasklist/Admin,
  `-external-task-client` for workers).
- **Auto-deployment is on by default**: every `*.bpmn`/`*.dmn`/`*.form`/`*.cmmn`
  under `src/main/resources/**` deploys at startup.
- `application.yaml`:
```yaml
camunda.bpm:
  history-level: full            # none | activity | audit | full
  admin-user: { id: demo, password: demo }
  generic-properties:
    properties:
      historyTimeToLive: P30D            # engine-wide default HTTL (avoids 7.20 deploy error)
      enforceHistoryTimeToLive: true     # false = allow null HTTL (keep history forever)
```

## Camunda Modeler

The desktop **Camunda Modeler** is the authoring/inspection tool — set execution
platform **"Camunda Platform 7"** (so it offers `camunda:` props, not `zeebe:`),
and it can deploy `.bpmn`/`.dmn`/`.form` to a running engine over REST.

## Tests (JUnit 5 + camunda-bpm-assert)

Deps: `camunda-bpm-junit5`, `camunda-bpm-assert`, `junit-jupiter`, an in-memory
DB (H2). Optionally `camunda-process-test-coverage` for coverage reports.

```java
import org.camunda.bpm.engine.test.Deployment;
import org.camunda.bpm.engine.test.junit5.ProcessEngineExtension;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;

import static org.camunda.bpm.engine.test.assertions.bpmn.BpmnAwareTests.*;

@ExtendWith(ProcessEngineExtension.class)
class MyProcessTest {

  @Test
  @Deployment(resources = "myProcess.bpmn")
  void happyPath() {
    var pi = runtimeService().startProcessInstanceByKey(
        "myProcess", withVariables("amount", 1000));

    assertThat(pi).isWaitingAt("approve");   // a user task
    complete(task());                        // complete it
    assertThat(pi).isWaitingAt("registerLeave");
    complete(task());
    assertThat(pi).isEnded();
  }
}
```

Useful assertions/helpers: `assertThat(pi).isWaitingAt("id")`, `.hasPassed("id")`,
`.isEnded()`, `.hasVariables(...)`; `task()`, `complete(task())`,
`job()`, `execute(job())` (fire async/timer jobs), `runtimeService()`,
`taskService()`. `@Deployment` deploys before the test and cleans up after.

> Version note: `camunda-bpm-assert` (~12.x/15.x) and `camunda-bpm-junit5` (~1.x)
> drift — pin against current Maven Central. The API shape above is stable.

## Seeing a running instance (Modeler vs Cockpit vs your app)

- **Camunda Modeler is an editor, not a monitor.** For Camunda 7 it can only *deploy* a
  diagram and *start* an instance. It never shows running instances, tokens or incidents.
  Use **Cockpit** (`/camunda/app/cockpit/`) for that.
- **Each engine has its own database.** An app with an embedded engine (Spring Boot
  starter) and a standalone Camunda Run are two separate engines. Instances started in
  one are invisible in the other's Cockpit. Run one engine per port (both default to
  8080) and point Modeler's *Deploy* at the engine you actually want
  (`http://localhost:8080/engine-rest`).
- **Don't deploy an app's BPMN to a bare Camunda Run to "run" it.** The delegate beans
  live in the app, so the process deploys but fails at the first service task.
- **Don't start domain-backed processes by hand** (Modeler/Cockpit/REST) if a delegate
  loads a domain row by a variable like `requestId`: the row doesn't exist. Start through
  the app's service/API, which creates the row first, then calls
  `startProcessInstanceByKey(key, businessKey, {ids...})`.

### Start-instance syntax to give the user
```java
ProcessInstance pi = runtimeService.startProcessInstanceByKey("<key>", "<businessKey>", Map.of("requestId", id, "employeeId", emp));
Task t = taskService.createTaskQuery().processInstanceId(pi.getId()).taskDefinitionKey("<FirstUserTask>").singleResult();
taskService.complete(t.getId(), Map.of(/* form variables */));
```
```bash
curl -X POST <engine-rest>/process-definition/key/<key>/start -H 'Content-Type: application/json' \
  -d '{"businessKey":"k-1","variables":{"requestId":{"value":1,"type":"Long"}}}'
```
List the variables the process needs *at start* separately from those a user task
supplies and those the process sets itself.

### Optional: a dev "sample instance" starter
For a host app, offer an `ApplicationRunner` guarded by a property
(`<app>.start-sample-instance`) that submits one sample request through the normal
service, so a live instance exists in Cockpit on boot. Order it after any data seeder
(`@Order`), catch the business-rule refusal so restarts don't fail, and **turn it off in
tests** (it collides with test dates and shared data).

### Test hygiene for Spring tests
Tests sharing one in-memory DB leak state: assert balances/counters **relatively**
(`before`, `before - n`), give each test its own date window, and set test properties to
disable seeders/starters you don't want.
