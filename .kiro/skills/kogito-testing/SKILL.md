---
name: kogito-testing
license: Proprietary
compatibility: Requires Java 17+ and Maven.
description: |
  Tests a Kogito (Apache KIE) process: Java API tests, REST tests, sequence-flow coverage. Use when writing the first process test, covering gateway branches, resuming a waiting instance or checking the HTTP contract. Not for Camunda tests (use camunda-process-test) or the model (kogito-bpmn).
---

# Kogito Testing

A Kogito process is compiled Java, so it is tested like Java: start the application context, run an instance, assert the variables and the final state. No external service is needed.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`); load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md).
- `python` for the flow lister: `python .claude/skills/kogito-testing/scripts/list-flows.py <file.bpmn> [...]`.

## Cross-References

- `kogito-bpmn`: the process under test. `kogito-user-tasks`: task flows and the `UserTasks` API. `kogito-persistence`: restart tests. `kogito-eventing`: signal resume.

## Coverage rule

**Every sequence flow of every process must be exercised by at least one test**, including both outcomes of every gateway, boundary-event paths and event-subprocess paths.

1. Run the lister on each BPMN file (all of them at once for a project):

   ```
   python .claude/skills/kogito-testing/scripts/list-flows.py <every .bpmn and .bpmn2 file under src/main/resources>
   ```

   It prints one Markdown table per process: flow, source, target, gateway condition, and an empty `Test` column. Verified on the workbench `orders` process (six flows listed with their `return reserved;` conditions).

2. Fill the `Test` column with the test method that takes each flow. A flow with an empty cell is a gap.
3. Add a test for each gap, run, and keep the table with the tests' report.

## Process API test

Runs the instance in memory and asserts the result. The same code works on both runtimes apart from the injection and the test annotation (see the runtime reference). Verified: two tests passed on Quarkus and on Spring Boot.

```java
Order order = new Order();
order.setId("T-50");
order.setAmount(50);
Map<String, Object> input = new HashMap<>();
input.put("order", order);

Model model = orders.createModel();              // orders: the injected Process<? extends Model>
model.fromMap(input);
ProcessInstance<?> instance = orders.createInstance(model);
instance.start();

assertEquals(org.kie.api.runtime.process.ProcessInstance.STATE_COMPLETED, instance.status());
Map<String, Object> result = ((Model) instance.variables()).toMap();
assertEquals("Order T-50 confirmed", result.get("message"));
```

- Use one test per gateway outcome (an amount that is reserved, one that is not).
- A process that waits (user task, signal, timer) is `STATE_ACTIVE` after `start()`; assert that, then drive it (below).

## REST test

Checks the contract a client sees: status codes and JSON. Uses RestAssured (already in the scaffold). Verified on both runtimes.

```java
String id = given().contentType(ContentType.JSON).body("{}")
        .when().post("/waiter")
        .then().statusCode(201).body("message", nullValue())
        .extract().path("id");

given().contentType(ContentType.JSON).body("{}")
        .when().post("/waiter/{id}/go", id)
        .then().statusCode(200).body("message", is("signal received"));
```

`POST /<processId>` returned `201`; the signal endpoint returned `200` with the final variables. For a failing step the response is `500` with a JSON body holding `message`, `failedNodeId` and `id` (observed; `kogito-service-tasks`).

## Message flows without a broker

Message events are CloudEvents over a messaging connector. Test them with a stand-in for the broker, not a container:

- **Quarkus**: switch the Kogito channels to SmallRye's in-memory connector in a test resource, send a CloudEvent to the incoming channel and read the outgoing channel (verified).
- **Spring Boot**: `@EmbeddedKafka` from `spring-kafka-test` starts a broker inside the test JVM; produce to the incoming topic and consume the outgoing one (verified).

The code is in the runtime references. Both tests drove the upstream Kafka quickstart process (`handle-travellers.bpmn`): a CloudEvent whose `type` is the start message name started the instance and the end message came back with the processed data.

## User tasks, timers

- **User tasks**: drive them either through REST (`/usertasks/instance`, `kogito-user-tasks`) or through the Java `UserTasks` API with `IdentityProviders.of("<user>", singletonList("<group>"))` and `SecurityPolicy.of(identity)`. The upstream tests `ApprovalsProcessTest` in `process-usertasks-quarkus` and `process-usertasks-springboot` (both pass here) show claim and complete through the Java API.
- **Timers**: a literal duration in the model makes the test wait that long. Prefer a duration taken from a variable (`#{delay}`) so a test can pass `PT1S`; that is the pattern of the upstream `process-timer-quarkus` example (not run in a workbench). Timers do not survive a restart with the filesystem add-on (`kogito-persistence`), so test timers without restarting.

## Test hygiene

- Name test classes `*Test`. The scaffold configures only the surefire plugin, which runs `*Test`, `Test*` and `*Tests`; a class named `*IT` is skipped unless failsafe is configured, as it is in the upstream examples' parent pom (those run under `mvn verify`).
- Do not enable persistence for the test run unless the test is about persistence. If it is, point it at a temporary folder or a throwaway database, never at shared data.
- Keep tests free of external services: no brokers, no remote HTTP.

## Verify

1. `mvn -B clean test` ends in `BUILD SUCCESS`; report the `Tests run` line.
2. The coverage table has no empty `Test` cell.
3. Deliberately break one expected behavior (for example flip a gateway condition) and confirm a test fails, then restore it. A test suite that cannot fail proves nothing.

## References

- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): annotations, injection and RestAssured setup per runtime.
- [scripts/list-flows.py](scripts/list-flows.py): the flow lister.
