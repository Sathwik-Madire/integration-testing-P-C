# Pega queue processors to Camunda 8.9: behaviour and designs

## Contents

- 2. How queue processing works in Pega (every way)
- 3. What "the same behaviour" means: the contract to reproduce
- 4. Camunda 8.9 designs
- 6. Field-by-field mapping
- 7. Conversion recipe for each Pega way
- 8. Things Pega does implicitly (where 100% needs a decision)
- 9. Verification (what proves 100% for the stated contract)
- 12. Open items to close before claiming 100%

## 2. How queue processing works in Pega (every way)

### 2.1 Rule types
- **Standard queue processor** [doc]: for simple queue management and real-time messages; "uses a general queue"; you give the activity, a locking option and an optional access group; immediate only. Predefined node and partition strategy; the Academy page says **six non-configurable partitions**, the 8.4 help says **20 partitions** (version difference, **[verify]** for your Pega version). Pega-supplied standard processors:
  - `pzStandardProcessor`: general async work and background bulk runs (the user is notified with success and failure counts).
  - `pyProcessNotification`: runs `pxNotify` to send e-mail, gadget or push notifications.
  - `pyFTSIncrementalIndexer`: posts changed Rule/Data/Work objects to the search subsystem.
- **Dedicated queue processor** [doc]: for high throughput, vertical and horizontal scaling, business-critical flows (example: inbound batch files). Own queue per rule. Supports **immediate** and **delayed** processing; delayed needs a Date time property of the queued object, and the item runs at that time.
- Rule key and class [rule]: Rule-Async-QueueProcessor, pyRuleName, pyBaseClass, pyActivityName.

### 2.2 Rule form fields [doc + rule]
| Field | Stored property [rule] | Meaning |
|---|---|---|
| Enable | pyIsEnabled | items queue while disabled and wait |
| Associated with node type | pyNodeTypes | the node types (for example Backgroundprocessing) whose nodes run it; Universal runs everything |
| When to process | pyProcessingMode | Immediate or Delayed |
| Class, Activity | pyBaseClass, pyActivityName | the activity runs on the queued item |
| Number of threads per node | pyMaxThreads | threads per node (3 threads on 3 nodes = 9) [doc] |
| Auto optimize for concurrency | stored flag | autoscaling of threads with real-time volume; thresholds **not stated** [doc] |
| Max attempts | pyMaxAttempts | tries per item. Form default 3 [rule form text]; one forum answer says 1 **[verify]** |
| Initial delay (minutes) | pyInitialInterval | wait before the second attempt |
| Delay factor | pyIntervalFactor | multiplier between attempts (1 min, factor 2: 1, 2, 4, 8) [doc] |
| Long-running threshold (ms) | pyLongRunningThreshold | alert PEGA0117 |
| Max time before interrupted (ms) | pyLongRunningInterruptThreshold | the activity is interrupted; alert PEGA0168 |
| Max messages in ready-to-process | pyMaxReadyToProcessStateMessages | backlog alert |
| Access group / context | optional | otherwise the System Runtime Context; the application must have "Include in background processing" [doc] |
| Locking option (standard) | not named in docs | **[verify]** on the rule form |

### 2.3 Ways an item gets queued
1. **Queue-For-Processing method** in an activity [doc]. Parameters differ between standard and dedicated; the exact parameter list was **not stated** on the pages read. **[verify]** on the method form: queue processor name (dedicated), the date-time property or time for delayed, and the item. The parser stores every parameter of each Queue-For-Processing step and the mapper finds the one that names a queue processor of the archive [impl].
2. **Run in Background smart shape** in a flow [doc]: same queue, no activity step written by hand.
3. **Standard queue processors called by the platform** (notifications, search indexing, bulk background runs) [doc]: no application call exists, the platform queues.
4. **Legacy Agents** [doc]: Queue-For-Agent method, Rule-Agent-Queue, Data-Agent-Queue (Broken-Process status, Broken Queue Items report, requeue and delete with privilege ReconcileBrokenQueueItems). Queue processors "replace standard agents"; the recommended replacement is a standard QP for real-time items and a dedicated QP for delayed items [doc]. Advanced agents (periodic) are Job Schedulers, not queues.
5. **Delayed items** [doc]: the queued object carries the date-time; Pega keeps the item until then.

Not found in any source I could read: an REST/Java API to queue from outside Pega **[verify]**. If your archive has an external system that queues (a service whose activity calls Queue-For-Processing) the producer is that service's activity, covered by the Queue-For-Processing step.

### 2.4 Runtime behaviour [doc unless marked]
- Messages go through a **Kafka server on a stream node**: without a stream node nothing can be queued or read [doc]. A QP is therefore already a Kafka-style queue in Pega.
- Each item runs in its own transaction; a failed item is rolled back and kept, other items continue independently [forum answers, not Pega docs, **[verify]**].
- Retries use Max attempts, Initial delay and Delay factor; after the last failure the item is **broken** and stays visible in Admin Studio (queue processor landing page; requeue from the Broken tab; names differ between versions) [doc + forum].
- Privileges: create/manage pzQueueProcessorAdministrator or pzClusterAdministrator; view pzQueueProcessorObserver [doc].
- Ordering: not guaranteed across partitions; same-key ordering is **not stated** **[verify]**.

---

## 3. What "the same behaviour" means: the contract to reproduce

Every converted QP must satisfy these 14 points. Each is tested in section 9.

| # | Pega behaviour | Must hold in Camunda |
|---|---|---|
| 1 | an item is durable once queued | the entry message/job survives restarts (Kafka topic or Zeebe/engine DB) |
| 2 | each item processed by the QP's activity | exactly the converted activity is run for the item |
| 3 | immediate: no wait | no timer on immediate rules |
| 4 | delayed: runs at the item's date-time, never before | timer to `processAt`, never early; past date runs now |
| 5 | max attempts N | total tries = N, not N+1 |
| 6 | wait before try 2 = initial delay (min), then x factor | same schedule (section 6.3 and 7.3) |
| 7 | after the last try the item is broken and visible | incident (never silent loss), with the error text |
| 8 | broken item can be requeued | resolve incident / set retries |
| 9 | threads per node x nodes | worker concurrency per instance, scaled by instance count |
| 10 | enabled flag | disabled = items wait, nothing processed, nothing lost |
| 11 | node type | only workers started with that node type serve the queue |
| 12 | long-running alert and interrupt | alert at threshold; job timeout at interrupt threshold, attempt counted as failed |
| 13 | backlog alert | metric/alert on ready items above the max |
| 14 | context (access group) | the worker runs with the identity of the access group |

---

## 4. Camunda 8.9 designs

### 4.1 Design A: producer publishes a message, job worker runs the activity [impl] (opt-in: `--entry message`, no Kafka)
- Producer (the converted Queue-For-Processing step) publishes message `pega.queue.<Name>` (or creates an instance by API). BPMN: message start event, optional timer catch event on `processAt`, service task type `pega.queue.<Name>`, task retries = Max attempts, worker computes `retryBackOff`.
- Already generated by `queueproc_c8_9_map.py`; live-tested on c8run 8.9.29.

### 4.2 Design B: Kafka topic as the queue, Kafka Consumer connector on a **message start event** (the default; direct mapping)
Use for every queue processor, whether or not the rule shows Kafka (a Pega QP is itself backed by Kafka, so a topic per queue processor is the direct counterpart; the rule form stores no Kafka setting). Design A is only for the case where the user says no Kafka broker will exist.

Model [doc, Camunda 8.10 docs; 8.9 pages **[verify]**, the 8.9 version selector exists]:
- Start event (or **message start event**) with the template changed to *Kafka Consumer*. Use the **message start event** template when duplicates must not create two instances: it supports **Message ID expression**; the plain start event does not [doc].
- Properties: Bootstrap servers, Authentication (Credentials = SASL_SSL/PLAIN, others through Additional properties), **Consumer Group ID (set explicitly**: if empty the id is generated from an internal key that can change on upgrade, including 8.8 to 8.9, causing replay) [doc], Schema strategy (none, inline Avro, Confluent registry), Topic (one per QP, for example `pega.queue.<Name>`), Offsets (one per partition, count = partitions), Auto offset reset, Additional properties (consumer overrides).
- Activation condition (FEEL, for example `=(value.itemId != null)`), Consume unmatched events (see below), Message ID expression (for example `= value.pzInsKey`) and Message TTL (ISO 8601) for dedup/buffering [doc].
- Result variable / expression: `value`, `key`, `rawValue`. Map the queued item fields into process variables (`itemId`, `payload`, `processAt`).
- Deduplication section is about connector subscriptions, **not** messages [doc].

Behaviour you must design around [doc]:
- Offsets are committed manually after the connector hands the message to Zeebe (success), **not when the job finishes**. So Kafka retries do not equal Pega retries. All Pega retry logic lives in the job (Zeebe retries + backoff); Kafka only guarantees delivery of the item to the process.
- If Zeebe is unavailable the offset is not committed and the message is redelivered (the page does not use the words "at-least-once", **[verify]**). Redelivery can create a second instance unless the message start event has a Message ID expression. Always set it to the item key.
- Activation condition not met and *Consume unmatched events* **off** stops the subscription; turn it **on** to skip and commit non-matching messages [doc].
- Retry count, backoff and dead-letter behaviour of the connector itself are **not stated** [doc]: do not rely on them.

Delayed items on Kafka: keep the message on the topic, start the instance immediately, and let the BPMN timer catch event wait until `processAt` (a Kafka message has no delay). Instances waiting on timers are held in Zeebe, not in Kafka.

Producer side: Queue-For-Processing becomes either a Kafka producer (Kafka connector outbound, or the application's producer) writing JSON `{itemId, payload, processAt}` to the topic, or Design A's message publish. Pick one per QP and use it for every producer of that queue.

Partitions and ordering: key the Kafka record by the Pega item key (or business key) to keep per-key order inside a partition; parallelism comes from partitions plus connector runtime instances, then worker threads.

### 4.3 Design C: process instances via API from a custom consumer
Use when the activity must be started with variables the connector cannot compute. A Spring Kafka consumer calls the Zeebe create-instance or publish-message API after validating the record. Same dedup rule: publish a message with `messageId` = item key.

### 4.4 Retries, backoff, incidents (C8 job worker)
- Zeebe task retries = Max attempts (set on the job type or via the worker). The worker fails the job with `retries - 1` and a `retryBackOff` = Initial delay x Factor^(n-1) minutes; at 0 retries Zeebe raises an incident = broken queue [impl, tested].
- Interrupt threshold: job timeout = threshold + 5 s; the worker stops waiting, fails the attempt, raises the PEGA0168 equivalent [impl].
- Requeue a broken item: resolve the incident with retries set above 0 (Operate/API).
- Threads per node: worker threads; one worker process per node; node types: header `pegaNodeTypes` and the worker flag `--node-type` [impl].
- Disabled QP: worker not started for the queue; jobs wait on the broker [impl].

---

## 6. Field-by-field mapping

| Pega | Camunda 8.9 | Camunda 7.24 |
|---|---|---|
| Queue processor rule | process `PegaQueue_<Name>`, job type `pega.queue.<Name>`, optional topic `pega.queue.<Name>` | process `PegaQueue_<Name>`, topic `pega.queue.<Name>` (or async delegate) |
| Enable | worker runs only when enabled | worker not started / `jobExecutorActivate` or suspend the definition |
| Node type | worker flag + header `pegaNodeTypes` | worker flag per topic set |
| Immediate | no wait | no wait |
| Delayed (date-time) | timer catch event, `timeDate` FEEL `=processAt` | timer catch event `${processAt}` |
| Activity | worker handler from `activity_py` / `activity_java` | same handler logic (Java) |
| Max attempts | job retries | external task retries, or `R<N-1>` retry cycle |
| Initial delay x factor | worker `retryBackOff` | worker `retryTimeout`, or interval list |
| Broken queue | incident | incident |
| Requeue | resolve incident with retries | `setRetries` / `setJobRetries` |
| Threads | worker threads x instances | worker threads / job pool |
| Interrupt threshold | job timeout + worker abort | lock duration + worker abort |
| Long running / backlog alerts | metrics: running age, ready job count | metrics: running age, ready external task count |
| Access group | worker identity / tenant | worker identity / tenant (Camunda 7 authorizations) |
| Queue-For-Processing step | publish message or Kafka produce | `startProcessInstanceByMessage` or Kafka produce |
| Run in Background shape | the same publish step inside the flow | same |

## 7. Conversion recipe for each Pega way

1. **Dedicated, immediate** -> C8 Design A or B; C7 Design A or B.
2. **Dedicated, delayed** -> same plus the timer catch event; the producer must send `processAt`.
3. **Standard QP via your own Queue-For-Processing** -> treated as dedicated-immediate (the standard type has no delay).
4. **Standard QP used by the platform** (`pyProcessNotification`, indexing) -> do not convert the queue; map the *function*: notifications to the notification skill (`notify_c8_9_map.py`), indexing to the target search product.
5. **Run in Background** -> the same publish/produce step placed at that spot of the flow.
6. **Legacy agent queue (Queue-For-Agent)** -> treat as immediate QP; attempts from the agent's setting; broken status = incident.
7. **Bulk (`pzStandardProcessor` bulk run)** -> one process per item or a multi-instance sub-process over the list; the completion notification with success/failure counts is a join step you add.

## 8. Things Pega does implicitly (where 100% needs a decision)

| Property | Camunda behaviour | Decision and test |
|---|---|---|
| Per-item transaction and rollback of Obj-Save/Commit | worker has no transaction around the application's DB | wrap the activity in a transaction in the worker; test: fail after a save, the save is rolled back |
| Item ordering | none guaranteed by Pega across partitions; Kafka orders per partition | key by item key if the application needs per-object order; test with two items of one key |
| Partition count (6 or 20) | topic partitions you choose | set partitions >= total threads |
| Exactly-once vs duplicates | both Pega and the Kafka connector can redeliver | idempotency key (message ID / item key); test: deliver twice, one instance |
| Autoscaling thresholds | not stated | use consumer lag or backlog; document the chosen numbers |
| Retry minimum interval in C7 job executor | docs conflict | measure with `R3/PT1M` before choosing design C |
| Interrupt of a running activity | C8 worker can abandon; C7 delegate cannot | design A with an abortable handler |
| Access group context | identity of the worker | map each QP access group to a service identity |
| Unconverted activity steps | fail closed (`NotConverted`) | the item breaks instead of silently passing [impl] |

## 9. Verification (what proves 100% for the stated contract)

Offline: a table-driven test per contract point 1-14 on the generated artifacts (BPMN XML checks plus the worker config), like `scripts/c8_9/test_queueproc_c8_9.py` [impl].
Live, Camunda 8.9: `scripts/c8_9/c8run_queueproc_test.py` [impl] covers immediate, delayed, retries to incident, requeue. To add for design B: Kafka (Redpanda or Kafka container), the connector runtime, send 2 records with the same item key, expect one instance; kill the connector before commit, expect redelivery and still one instance; delayed record, expect start before and work after `processAt`.
Live, Camunda 7.24: new harness, same cases: external task retry count equals N, interval list timing, incident on exhaustion, `setRetries` requeue, message start with and without Kafka redelivery.
Parity run against Pega: replay the same 20 items on both systems (including 3 failing and 2 delayed) and compare outcome per item (processed, broken, time of run within the stated tolerance).

## 12. Open items to close before claiming 100%
1. Queue-For-Processing parameter names and the locking option (read the method form in your Pega version or ask for an exported activity).
2. Pega partition count and ordering for your version.
3. Camunda 8.9 Kafka connector pages (this document used the 8.10 pages).
4. Camunda 7.24 retry-interval minimum and the REST `/message` details (REST reference not read).
5. Whether Camunda 7 business keys are unique for your use (not stated).

