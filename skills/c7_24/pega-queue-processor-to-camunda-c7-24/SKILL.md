---
name: pega-queue-processor-to-camunda-c7-24
description: Converts Pega Queue Processors (Rule-Async-QueueProcessor) into Camunda 7.24 - a message start event, a timer for delayed processors, an external task handler (worker; Python, or Java with the official external task client Spring Boot starter in the generated app) that keeps the Pega retry schedule, broken queue and requeue, and a generated Spring Boot Kafka consumer when the queue is a Kafka topic. Use when migrating or designing a Pega queue processor, Queue-For-Processing, Run in Background or an agent queue to Camunda 7.24, or when asked what replaces a queue processor or a Kafka start event in Camunda 7, even if the user only says "queue" or "background processing".
compatibility: Python 3.9+ for scripts/queueproc_c7_24_map.py (standard library only); JDK 17+ and Maven only to build the generated consumer; a Kafka broker and Camunda 7.24 only to run the tests.
metadata:
  version: "0.1.0"
  target: "Camunda 7.24"
---

# Pega queue processors to Camunda 7.24

## Direct mapping rule (read first)

Queue processor -> generated Spring Boot Kafka consumer service is a **direct, unconditional mapping** (Camunda 7.24 has no Kafka connector, so the consumer is code, not a connector). Do not ask whether the rule "has a Kafka template": a Rule-Async-QueueProcessor never stores one, because Pega keeps every queue in Kafka. Use the default `--entry kafka` for every queue processor, including disabled ones. `--entry message` only when the user states there will be no Kafka broker. Camunda 8.9 differs: there the Kafka Consumer connector does the same job (see `pega-queue-processor-to-camunda-c8-9`).

## Input and output

- **Input:** `integration-extract.json` from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <RAP.zip> --out-dir parsed`.
- **Output per queue processor:** a BPMN process, a worker setting, a field-by-field mapping with units, and the Kafka producer description; with the Kafka entry also a Spring Boot consumer project.

## Convert

`python scripts/queueproc_c7_24_map.py parsed/integration-extract.json --out-dir mapped-queues --entry kafka` (default). `--entry message` makes the producer post `/engine-rest/message` itself (no Kafka). Options: `--engine-rest`, `--java-package`, `--history-ttl`, `--kafka-bootstrap`, `--kafka-properties`, `--kafka-topic-prefix`, `--kafka-group-prefix`, `--kafka-dedupe-ttl`, `--strict`.

Camunda 7 has no Kafka connector, so design B is a generated Spring Boot consumer (`kafka-consumer/`, Spring Kafka, manual acknowledgement): one container per queue topic; a record becomes one process instance through `POST /message` (business key = message id); the offset is committed only after the engine accepted the item; the engine being down means retry (backoff up to 30 s, forever); a record that is not a valid item goes to `<topic>.DLT`; duplicates are found by an in-memory window plus an engine runtime and history query.

Process: message start event -> (delayed: timer on `processAt`) -> external service task on topic `pega.queue.<Name>` -> end. `camunda:historyTimeToLive` is set (required since 7.20). Mapping: the engine never decrements external task retries, so the worker reports retries-1 and the `retryTimeout` (initial delay x factor^(attempt-1)); no retries left -> incident `failedExternalTask` (broken queue), `PUT /external-task/{id}/retries` requeues it.

External task handlers (workers): Python `scripts/queueproc_c7_24_worker.py run --config mapped-queues/worker-config.json --handlers mapped-queues/handlers.py` (also `requeue-broken`, `enqueue`), or, when the extract holds the activities, the generated Java `ActivityHandlers` in the consumer app. It uses the official Camunda 7.24 pattern: dependency `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client:7.24.0` (Java 17; Spring Boot 3.5.5, the version camunda-parent 7.24.0 itself is built for), one `@ExternalTaskSubscription("pega.queue.<Name>")` bean returning an `ExternalTaskHandler` (`execute(ExternalTask, ExternalTaskService)`) per queue, and `camunda.bpm.client.*` in `application.yml` (`base-url`, `lock-duration` also per subscription, `max-tasks`, `async-response-timeout`, `basic-auth`). The handler runs the converted activity (`scripts/activity_java.py`) and calls `externalTaskService.handleFailure(task, message, details, retries-1, retryTimeout)` itself, because the engine never decrements retries. `QueueHook` turns Queue-For-Processing into a Kafka record. Switch the handlers off with `pega.worker.enabled=false`. Note: the starter's one client fetches for all topics with one `max-tasks` (the largest thread setting of the queues), so threads per queue are not separate pools.

## Run and verify

- Unit tests: `python scripts/c7_24/test_queueproc_c7_24.py`.
- Live (Camunda Run 7.24 + Kafka): `python scripts/c7_24/c7_24_queueproc_test.py --kafka-lib <kafka jars> --c7run-dir "C:\Program Files\camunda\camunda-bpm-run-7.24.0" --api http://localhost:8091/engine-rest` (durability, malformed records to the DLT, duplicates, retry delays, broken and requeue, delayed, disabled, engine down, the Java external task handler, the message entry).

## Gotchas

- The job executor must run for timers. It can notice a due timer late (its idle wait is up to 60 s by default): lower `camunda.bpm.job-execution.max-wait` when a delayed queue must start on time.
- Message start event names are unique across deployments: one message name per queue.
- Json variables need Camunda Spin on the engine (Camunda Run has it); set `pega.nested-as: string` otherwise.
- Pega's exact parameter names on a Queue-For-Processing step are not in the sample archives: the parser keeps every parameter and raw step field, and the mapper finds the one whose value names a queue processor of the archive.
- The activity's own steps are application logic; the converter fails closed on steps it cannot convert (see `activity-conversion.json`).

## Files

- `references/queue-processor-behaviour.md`: how Pega queue processors work, the behaviour contract, the Camunda 7.24 designs, field mapping, implicit behaviours, verification, open items.
- `scripts/queueproc_c7_24_map.py`, `scripts/queueproc_c7_24_app.py`, `scripts/queueproc_c7_24_kafka.py`, `scripts/queueproc_c7_24_kafka_producer.py`, `scripts/queueproc_c7_24_worker.py`, `scripts/queueproc_c7_24_bpmn.py`, `scripts/activity_py.py`, `scripts/activity_java.py`, `scripts/activity_gen.py`, `scripts/activity_steps.py`, `scripts/pega_runtime.py`, `scripts/java_runtime/`.
