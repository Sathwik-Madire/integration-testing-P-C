---
name: kogito-eventing
license: Proprietary
description: |
  Makes a Kogito (Apache KIE) process wait for or raise signals and messages (CloudEvents). Use when a process must react to or emit a signal or message event. Not for timers (use kogito-bpmn), user input (use kogito-user-tasks) or a production broker (use kogito-docs). Broker setup: references/.
---

# Kogito Eventing

Kogito offers two event mechanisms. **Signals** work inside the application with nothing else installed. **Messages** move data in and out of the application through a messaging connector, which means an external broker, so they are outside the default scope of these skills.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`). The opt-in broker references: [references/quarkus.md](references/quarkus.md), [references/spring-boot.md](references/spring-boot.md).
- Process rules in `.claude/standards/kogito-bpmn.md`; markup in the `kogito-bpmn` element catalog.

## Cross-References

- `kogito-bpmn`: signal and message markup. `kogito-persistence`: waiting instances survive a restart only with a persistence add-on. `kogito-development`: choosing signal, message or timer. `kogito-testing`: testing a resume.

## Signals

Declare the signal at the top level and catch it with an intermediate catch event (markup in the `kogito-bpmn` catalog). Kogito generates one endpoint per signal catch event:

```
POST /<processId>/{processInstanceId}/<signalName>
```

Verified on both runtimes: a `waiter` instance sat at its catch event, `POST /waiter/{id}/go` with `{}` resumed it and the response carried the final variables.

### How far a thrown signal travels

A signal thrown by a throw event or a signal end event is generated as a `SignalProcessInstanceAction`. Observed on Kogito 10.2.0 (Quarkus):

| Throw event setup | Result |
|---|---|
| No scope (default) | Delivered to **the throwing instance only**. Two waiting instances of another process were not woken. |
| `drools:metaData customScope = project` | Accepted by the generator, but the waiting instances of another process still did not resume in the test. Do not rely on it. |
| `drools:metaData customScope = external` | The instance failed with `Could not find work item handler for External Send Task`: external scope hands the signal to an outbound work item handler you must provide. |

So a signal is a way to wake an instance **from outside it**. To make one process wake another inside the application, have the other process's owner call its signal endpoint, or model the dependency with a call activity instead (`kogito-bpmn`). A Java API for signalling another instance exists in the engine but is not shown in the 10.2 documentation or the upstream examples, so it was not verified here.

A signal start event (a process that begins on a signal) is listed as supported in the documentation and appears in upstream `flexible-process-quarkus`; it was not run in a workbench.

## Messages

A message start, catch, throw or end event refers to a named message (`drools:msgref`, `messageRef`) and carries typed data (markup in the `kogito-bpmn` catalog; full model: upstream `process-kafka-quickstart-quarkus/handle-travellers.bpmn`). Delivery goes through a messaging connector. In production that is a broker such as Kafka, which is an external service, so decide it explicitly:

1. Ask whether a signal, a REST call into the application, or a call activity meets the requirement.
2. If messaging is required, use the add-on and settings in the runtime reference.

Messages are **CloudEvents** in JSON: the `type` of the event is the message name from the BPMN, and `data` carries the payload. Verified on 10.2.0 by running the upstream Kafka quickstart on both runtimes **without a broker**:

| Runtime | How the broker was replaced | Result |
|---|---|---|
| Quarkus | SmallRye in-memory connector inside a `@QuarkusTest` (`kogito-testing`) | A CloudEvent of type `travellers` sent to the incoming channel started the process, a rule marked the traveller processed, and the end message arrived on the outgoing channel with the processed data |
| Spring Boot | `@EmbeddedKafka` from `spring-kafka-test`, a broker running inside the test JVM | The same flow, through real Kafka topics `travellers` and `processedtravellers` |

So message flows can be tested without Docker or an installed broker. A deployed application still needs a real broker.

## Verify

1. Start the app and create an instance that waits at the signal catch event (`POST /<processId>`).
2. `POST /<processId>/{id}/<signalName>` with `{}` and confirm the process continued (the response carries its variables).
3. For a thrown signal, assert who received it (the throwing instance only, by default).
4. For messages, run the in-memory (Quarkus) or embedded-Kafka (Spring Boot) test from `kogito-testing`.
5. Cover the resume path in `kogito-testing`.

## References

- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): the messaging dependencies and keys per runtime.
