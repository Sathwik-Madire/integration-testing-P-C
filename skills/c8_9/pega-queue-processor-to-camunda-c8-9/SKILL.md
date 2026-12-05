---
name: pega-queue-processor-to-camunda-c8-9
description: Converts Pega Queue Processors (Rule-Async-QueueProcessor) into Camunda 8.9 - a message start event fed by a Kafka topic through the Kafka Consumer connector (or by a published message), a timer for delayed processors, and a job worker that keeps the Pega retry schedule, broken queue and requeue. Use when migrating or designing a Pega queue processor, Queue-For-Processing, Run in Background or an agent queue to Camunda 8.9, or when asked how a queue maps to a Kafka start event, even if the user only says "queue" or "background processing".
compatibility: Python 3.9+ for scripts/queueproc_c8_9_map.py (standard library only); a Kafka broker and Camunda 8.9 only to run the tests.
metadata:
  version: "0.1.0"
  target: "Camunda 8.9"
---

# Pega queue processors to Camunda 8.9

## Direct mapping rule (read first)

Queue processor -> Kafka Consumer connector is a **direct, unconditional mapping**. Do not ask whether the rule "has a Kafka template": a Rule-Async-QueueProcessor never stores one, because Pega keeps every queue in Kafka on its stream node. Run the converter with the default `--entry kafka` for every queue processor, including disabled ones (they are delivered disabled, not switched to a plain worker). Use `--entry message` only when the user states there will be no Kafka broker. The Kafka bootstrap servers, credentials and topic prefix are deployment settings (secrets / `--kafka-*` options), not a reason to skip Kafka.

## Input and output

- **Input:** `integration-extract.json` from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <RAP.zip> --out-dir parsed` (queue processors, the activities that queue to them, and the activity logic).
- **Output per queue processor:** a BPMN process, a worker setting, a field-by-field mapping with units, and the Kafka producer description.

## Convert

`python scripts/queueproc_c8_9_map.py parsed/integration-extract.json --out-dir mapped-queues --entry kafka` (default). `--entry message` makes the producer publish a Camunda message instead (no Kafka). Options: `--kafka-bootstrap`, `--kafka-auth`, `--kafka-properties`, `--kafka-topic-prefix`, `--kafka-group-prefix`, `--kafka-dedupe-ttl`, `--strict`.

Kafka entry (design B: the queue is a topic): per queue one topic (`pega.queue.<Name>`), one explicit consumer group, and the Kafka Consumer connector (template `io.camunda.connectors.inbound.KafkaMessageStart.v1` v7) on the message start event with the message ID expression, an exact activation condition and the result expression. Files: `PegaQueue_<Name>.bpmn`, `queueprocessor-mapping.json`, `worker-config.json`, `producers/<Name>.json`, `kafka_producer.py`, `handlers_stub.py` (+ `handlers.py`, `activities.py` when the archive has the activities).

Mapping: max attempts -> job retries; initial delay and factor -> retry backoff; no retries left -> incident (broken queue); threads per node -> worker threads; enabled / node types -> which workers run; delayed -> timer on `processAt`; queue type (standard / dedicated) from the rule name. Every Queue-For-Processing step is wired to its queue through `queue_parameter` (the parameter whose value names the queue processor).

## Run and verify

- Worker: `python scripts/queueproc_c8_9_worker.py run --config mapped-queues/worker-config.json --handlers mapped-queues/handlers.py` (also `requeue-broken`, and the producer `enqueue`).
- Unit tests: `python scripts/c8_9/test_queueproc_c8_9.py`, `python scripts/c8_9/test_queueproc_kafka_c8_9.py`.
- Live: `python scripts/c8_9/c8run_queueproc_test.py` (message entry) and `python scripts/c8_9/c8run_queueproc_kafka_test.py --kafka-lib <kafka jars> --c8run-dir "C:\Program Files\camunda\c8run"` (Kafka entry: durability while Camunda is down, malformed records, duplicates, retries, broken and requeue, delayed, disabled).

## Gotchas

- An explicit `groupId` is required; offsets are committed after the record is handed to Zeebe, not after the work is done. The work is retried by the job worker.
- A record whose FEEL expression fails blocks its partition and puts the connector down: the generated activation condition accepts only a JSON object with an `itemId`. Keep it exact if you edit it.
- Duplicates: the message ID expression plus the message TTL deduplicate redelivered records. The same item id queued twice is two items (as in Pega) unless the producer asks for `dedupe`.
- A delayed processor needs `processAt` (ISO-8601) from the producer; a missing value means now.
- The activity's own steps are application logic; the converter fails closed on steps it cannot convert (see `activity-conversion.json`).
- Pega's exact parameter names on a Queue-For-Processing step are not in the sample archives: the parser keeps every parameter and raw step field, and the mapper finds the one whose value names a queue processor of the archive. A step that names none is reported, not guessed.

## Files

- `references/queue-processor-behaviour.md`: how Pega queue processors work, the behaviour contract, the Camunda 8.9 designs, field mapping, implicit behaviours, verification, open items.
- `scripts/queueproc_c8_9_map.py`, `scripts/queueproc_c8_9_kafka.py`, `scripts/queueproc_c8_9_kafka_producer.py`, `scripts/queueproc_c8_9_worker.py`, `scripts/queueproc_c8_9_bpmn.py`, `scripts/activity_py.py`, `scripts/activity_gen.py`, `scripts/activity_steps.py`, `scripts/pega_runtime.py`.
