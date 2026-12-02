# Pega Queue Processor to Camunda 7.24 and Camunda 8.9

Written for: the migration team that must reproduce Pega queue processors (QP) in Camunda and prove the behaviour is the same.

Status of the evidence. Every statement is tagged:
- **[doc]** read in a Pega or Camunda page (links in section 11).
- **[rule]** decoded from a Pega RAP by `tools/parser_integration.py` (field names are stored properties of Rule-Async-QueueProcessor).
- **[impl]** implemented and tested in this repository.
- **[verify]** not found in a source I could read, or sources disagree. Check it before relying on it.

About "100% accuracy": a conversion can be 100% exact for everything the rule form and the queuing call state (mode, retries, delay, threads, thresholds, node type, which activity, who queues). It cannot be 100% for properties the Pega platform provides implicitly (exactly how a transaction is rolled back, which partition an item lands on, the order of items). Section 8 lists each such property, what Camunda does instead, and the test that shows the difference is harmless for your application. Anything not in that list is a defect.

---

## 1. Is there a skill for "queue processor to Kafka start event"?

No. What exists today:

| Piece | Camunda 8.9 | Camunda 7.24 |
|---|---|---|
| Converter for Rule-Async-QueueProcessor | `tools/c8_9_tools/queueproc_c8_9_map.py` [impl]: one process per rule, **message start event** (immediate) or message start + timer catch on `processAt` (delayed), job worker `pega.queue.<Name>`, retries, backoff, thresholds, node types | none |
| Kafka as the entry path | only mentioned as an option in the scheduler skill; **no generator** for the Kafka Consumer connector start event | none (Camunda 7 has no Kafka connector) |
| Activity body | `tools/activity_py.py` and `tools/activity_java.py` [impl] convert activity steps; unconvertible steps fail closed | wired: Java `ActivityWorkers` in the generated C7 consumer app |
| Producers (Queue-For-Processing steps) | wired to the queue by `queueproc_c8_9_map.py` [impl] | none |

So this document is the design for the missing pieces, and section 10 lists the skills to build from it.

---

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

### 4.1 Design A: producer publishes a message, job worker runs the activity [impl]
- Producer (the converted Queue-For-Processing step) publishes message `pega.queue.<Name>` (or creates an instance by API). BPMN: message start event, optional timer catch event on `processAt`, service task type `pega.queue.<Name>`, task retries = Max attempts, worker computes `retryBackOff`.
- Already generated by `queueproc_c8_9_map.py`; live-tested on c8run 8.9.29.

### 4.2 Design B: Kafka topic as the queue, Kafka Consumer connector on a **message start event** (the requested design)
Use when the producers should write to Kafka (a Pega QP is itself backed by Kafka, so a topic per queue processor is the natural counterpart) or when volume needs partitions.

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

## 5. Camunda 7.24 designs

Camunda 7 has no Kafka connector and no inbound connectors [doc]; the Kafka consumer is always your code.

### 5.1 Design A: external task worker + message start (closest to C8 design A)
- Producer calls `runtimeService.startProcessInstanceByMessage(name, businessKey, variables)` or REST `POST /engine-rest/message` with `messageName`, `businessKey`, `processVariables`.
- BPMN: message start event, optional timer intermediate catch event, external service task with topic `pega.queue.<Name>`.
- Worker: `fetchAndLock` (maxTasks = threads, lockDuration longer than the interrupt threshold, topic per queue), on error `handleFailure(errorMessage, errorDetails, retries - 1, retryTimeout)`. **The engine does not decrement retries; the worker must** [doc]. With retries 0 an incident is created and the task is not fetchable until `setRetries` [doc]. Use `extendLock` for long items.
- Message start event rules [doc]: names are unique across all deployed definitions (deployment error otherwise); a new version cancels the previous version's subscriptions; top-level processes only.

### 5.2 Design B: Kafka topic as the queue (your own consumer)
A Spring Kafka `@KafkaListener` (manual ack, `enable.auto.commit=false`, `AckMode.MANUAL`) calls `startProcessInstanceByMessage` and acknowledges the offset only after the call returns. If the engine rejects or is down the record is redelivered (use `DefaultErrorHandler` with backoff and a dead-letter topic). Dedup: Camunda 7 does not enforce a unique business key **[verify, "not stated"]**, so make the consumer idempotent (a table of processed item keys, checked before starting) or use correlation with the item key as business key and query first.

### 5.3 Design C: in-engine job (no external worker)
A JavaDelegate or expression with `camunda:asyncBefore="true"` and the job executor [doc]:
- Retries: `camunda:failedJobRetryTimeCycle` as `R<count>/<duration>` or an incrementing list `PT1M,PT2M,PT4M,PT8M` [doc summary]. Default is 2 retries (3 tries). The page says the interval is "at least 5 minutes" yet shows `R3/PT5S`: **[verify]** by test before using intervals under 5 minutes. A list of intervals gives exactly the Pega schedule 1, 2, 4, 8 minutes; the count of entries gives the tries.
- 0 retries raises an incident = broken item; resolve with `setJobRetries`.
- Embedded engine: the job executor is **not active by default** (`jobExecutorActivate=true` needed) [doc]; timers (delay) never fire without it.
- Concurrency: job executor thread pool (sizes not stated in the pages read), exclusive jobs by default (`camunda:exclusive="false"` for parallel); threads per node map to pool size **[verify]**.
- Weaker than design A for the interrupt threshold: a running delegate cannot be interrupted by the engine; implement timeouts inside the delegate.

### 5.4 Delay in 7.24
Intermediate timer catch event with `timeDate` = `${processAt}` (ISO 8601 with offset; no offset means JVM time zone, so always send Z or an offset) [doc]. A past date fires at once **[verify]**. Timers need the job executor.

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

## 10. Skills to build (recommended order)

1. `pega-queue-processor-to-camunda-c8-9` (extend `queueproc_c8_9_map.py`): option `--entry kafka|message`, generates the Kafka Consumer message start event with explicit group id, topic, message ID expression, activation condition, result expression; producer snippets for Kafka and API; Kafka test.
2. `pega-queue-processor-to-camunda-c7-24`: new converter (message start, timer, external task or async delegate, retry cycle or worker retry computation) and worker template; 7.24 test harness.
3. DONE: the generated Spring Boot app runs converted activities (`ActivityWorkers`, `QueueHook`; `activity_java.py`).
4. Extend the parser to capture the **Queue-For-Processing parameter names** and the standard/dedicated type exactly (open **[verify]** in section 2.3), then add them to the mapping report.

## 11. Sources
- Pega 8.4 help, Queue Processor rules: https://community.pega.com/sites/pdn.pega.com/files/help_v84/rule-/rule-async-/rule-async-queueprocessor/main.htm
- Pega Academy, Background processing (v8): https://academy.pega.com/topic/background-processing/v8
- Pega 8.4 help, Queue-For-Agent: https://community.pega.com/sites/pdn.pega.com/files/help_v84/methods/queue-for-agent/queue-for-agent.htm
- Pega forum, retries and requeue: https://forums.pega.com/t/how-does-a-queue-processor-re-queue-s-items-after-a-failure-happens/11351 and https://forums.pega.com/t/how-to-requeue-a-broken-item-in-prod-in-a-queue-processor/11875 (community answers, not documentation)
- Camunda 8 Kafka connector (page shows 8.10; 8.9 selectable, not read): https://docs.camunda.io/docs/components/connectors/out-of-the-box-connectors/kafka/?kafka=inbound
- Camunda 8 inbound connectors: https://docs.camunda.io/docs/components/connectors/use-connectors/inbound/
- Camunda 7.24 external tasks: https://docs.camunda.org/manual/7.24/user-guide/process-engine/external-tasks/
- Camunda 7.24 job executor: https://docs.camunda.org/manual/7.24/user-guide/process-engine/the-job-executor/
- Camunda 7.24 message events: https://docs.camunda.org/manual/7.24/reference/bpmn20/events/message-events/
- Camunda 7.24 timer events: https://docs.camunda.org/manual/7.24/reference/bpmn20/events/timer-events/
- Not readable: myknowtech.com QP guides (HTTP 403).

## 12. Open items to close before claiming 100%
1. Queue-For-Processing parameter names and the locking option (read the method form in your Pega version or ask for an exported activity).
2. Pega partition count and ordering for your version.
3. Camunda 8.9 Kafka connector pages (this document used the 8.10 pages).
4. Camunda 7.24 retry-interval minimum and the REST `/message` details (REST reference not read).
5. Whether Camunda 7 business keys are unique for your use (not stated).
