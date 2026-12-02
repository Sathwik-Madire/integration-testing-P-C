# Pega scheduling and background-processing types

Confidence tags: [doc] confirmed in Pega documentation during research; [memory] from general knowledge, confirm on the
rule form. Most sources are Pega 7.x to 8.7 help; little Infinity 24/25 content was found.

## Contents
1. Job Scheduler
2. Queue Processor
3. Legacy Agents
4. Service Levels and triggers
5. What to read off each rule form

## 1. Job Scheduler (`Rule-Async-JobScheduler`)
- Runs an activity on a schedule as a background server process. [doc]
- Schedule options: multiple times a day, daily, weekly, monthly, yearly. Jobs on all nodes can also run at startup. [doc]
- Node selection: choose node types, then **All associated nodes** or **Any one associated node**. [doc]
- Needs a class and an activity in that class. Context is an access group or the ASYNCPROCESSOR requestor type. [doc]
- Built-ins: Node Cleaner (`Code-.pzNodeCleaner`, all nodes) and Cluster And DB Cleaner (one node, every 24h): platform housekeeping, do not migrate. [doc]
- Property names (`pyActivityName`, `pyJobSchedulerType`, ...) are unconfirmed. [memory]

## 2. Queue Processor (`Rule-Async-QueueProcessor`)
- Replaces standard agents. Standard processors suit simple queue management; new ones are "dedicated" and run immediately or delayed. [doc]
- Items are queued by `Queue-For-Processing` or the *Run in Background* smart shape. For delayed processors the caller supplies the date/time. [doc]
- `pzDelayedQueueProcessorSchedule` (a job scheduler) and `DelayedItemsDataFlowService` (a data flow) process delayed items and retries. [doc]
- Needs a stream node (Kafka-based); without one, items wait in the database. [doc]
- Max attempts / retry policy: read from the rule form. [memory]

## 3. Legacy Agents
- Real class names are `Rule-Agent-Queue` (agent rule) and `Data-Agent-Queue` (schedule instance, generated from the agent at first node startup). There is no `Rule-Agent-Schedule`. [doc]
- New agents cannot be created; Pega directs users to job schedulers and queue processors. [doc]

## 4. Service Levels and triggers
- `Rule-Obj-ServiceLevel`: goal, deadline, passed-deadline escalation on an assignment. [memory]
- `Declare-Trigger` and SLA timers: no source found; treat as [memory].

## 5. What to read off each rule form
| Rule | Collect |
|---|---|
| Job Scheduler | schedule kind and times, time zone, node association and types, class + activity, context |
| Queue Processor | activity, standard/dedicated, delayed?, max attempts, who queues items |
| Agent | interval, activity, node/type |
| SLA | goal and deadline durations, escalation, business calendar |

Sources: docs.pega.com help_v82/v83 `rule-async-jobscheduler`, help_v84 `rule-async-queueprocessor`,
Pega Academy "Queue processors and job schedulers", docs-previous.pega.com node/636221 (agents).
