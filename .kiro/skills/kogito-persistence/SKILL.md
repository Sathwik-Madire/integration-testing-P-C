---
name: kogito-persistence
license: Proprietary
description: |
  Configures what a Kogito (Apache KIE) app keeps across a restart: nothing, files, or a database (filesystem or JDBC add-on). Use when choosing or changing a persistence store. Not for modeling (use kogito-bpmn), user tasks (kogito-user-tasks) or Infinispan, MongoDB, Data Index (kogito-docs).
---

# Kogito Persistence

By default a Kogito application keeps process instances in memory. Persistence is opt-in, one add-on per store, and it needs no service beyond the application itself unless you choose a database.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`); load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md).
- Self-contained rule from `.claude/standards/kogito-implementation.md`: no Docker, database or broker unless the requirement asks for one.

## Cross-References

- `kogito-user-tasks`: user task instances behave differently from process instances. `kogito-testing`: restart test. `kogito-process-mgmt`: operating a running app. `kogito-docs`: other stores.

## What is persisted, and when

Kogito snapshots a process instance when it reaches a **wait state** (a user task, a catching event, a timer) and then marshals its variables and active nodes. A straight-through instance that never waits stores nothing. Variables are marshalled through protobuf schemas that Kogito generates at build time, so domain classes need no `Serializable` (observed: a plain `Order` class was restored after a restart). Java serialization is an alternative that requires `Serializable` classes and `kogito.persistence.proto.marshaller=false`.

## Choose the store

| Store | Needs | State | Use when |
|---|---|---|---|
| None (default) | nothing | In memory, **lost on restart** (verified: `GET /<processId>/{id}` returned 404 after a restart) | Development, stateless request/response processes |
| Filesystem | nothing but a writable folder | Process instances survive a restart (verified on Quarkus and Spring Boot) | Local development, demos, single node |
| JDBC (PostgreSQL) | A database you already run | Process instances survive a restart (verified on Quarkus and Spring Boot against PostgreSQL 17) | Anything that must outlive the machine |
| Infinispan, MongoDB, Kafka Streams, RocksDB | An external service or store | Not run here | Only on an explicit requirement; see `kogito-docs`. The 10.1.0 release notes call Infinispan usage deprecated, although the 10.2 persistence chapter still lists it. |

## Filesystem

One add-on and one property. The folder is created if it does not exist.

| | Quarkus | Spring Boot |
|---|---|---|
| Dependency | `org.kie:kie-addons-quarkus-persistence-filesystem` | `org.kie:kie-addons-springboot-persistence-filesystem` |
| Property | `kogito.persistence.filesystem.path=<folder>` | same |

The property defaults to `/tmp`, which is shared and temporary: always set it to a project folder (for example `target/kogito-instances` for development, never delivered). Verified: a `waiter` instance created before a restart was still there afterwards and completed on its signal, on both runtimes.

## JDBC (PostgreSQL)

Add the runtime's JDBC add-on, the PostgreSQL driver and the datasource, set `kogito.persistence.type=jdbc`, and let Kogito's own Flyway scripts create the schema with `kie.flyway.enabled=true`. Exact dependencies and keys are in the runtime references. Verified: against a throwaway database on PostgreSQL 17 the schema (`process_instances`, `correlation_instances`, `business_key_mapping`, `event_types` and a Flyway history table) was created at startup, and a waiting instance survived a restart on both runtimes.

**Credentials never go in files.** Keep `application.properties` free of host, user and password, and supply them as environment variables when the app starts (the runtime references show the variable names). Use a database created for this application; never point a test at a database that holds other data.

## Timers and user tasks need their own add-ons

A persistence add-on stores **process instances**. Two other things live elsewhere and are lost on restart unless you add storage for them (verified with a real wait past the fire time, on a restarted app, against PostgreSQL 17):

| Item | Filesystem or JDBC persistence alone | With the durable add-ons below |
|---|---|---|
| The process instance and its variables | Restored | Restored |
| A pending timer (boundary or intermediate) | **Does not fire**: the restored instance was still active about 15 seconds after a 30-second timer should have fired, on both stores | Fires. A timer that expires while the app is running after a restart fires; a timer that expired while the app was down fires at the next start, and the instance completes. |
| `GET /usertasks/instance` task list | **Empty** (the process-level `GET /<processId>/{id}/tasks` still lists the task) | Restored (a task created before a restart was listed, claimed and completed afterwards, and the process continued) |

The durable add-ons need a database, so they belong to the JDBC setup (PostgreSQL), not to the filesystem store. They run inside the application; no separate Jobs Service is needed.

| Need | Quarkus | Spring Boot |
|---|---|---|
| Durable timers | `org.kie:kogito-addons-quarkus-embedded-jobs` and `org.kie:kogito-addons-quarkus-embedded-jobs-jpa` | `org.kie:kogito-addons-springboot-embedded-jobs` and `org.kie:kogito-addons-springboot-embedded-jobs-jpa` |
| Durable user tasks | `org.jbpm:jbpm-addons-quarkus-usertask-storage-jpa` | `org.jbpm:jbpm-addons-springboot-usertask-storage-jpa` |

The add-ons create their own tables through Flyway at startup (`job_details` and `jbpm_user_tasks*`). Runtime-specific settings are in the references; Spring Boot needs extra scanning and a JDBC URL parameter.

## Variable types and persistence

A **top-level process variable of type `java.math.BigDecimal` fails the build** when a persistence add-on is present (`BigDecimalMessageMarshaller ... constructor java.math.BigDecimal.BigDecimal(...) is not applicable`); the same process built fine without the add-on. `java.lang.Double` worked, including as a DMN input and output. Use `Double` for top-level numeric variables, or put the `BigDecimal` inside a domain class as the upstream decision examples do (those examples run without persistence).

Design for restarts:

- Without the durable add-ons, treat timers as best effort and keep an explicit external trigger (a signal) for anything that must happen.
- With them, test the timer path across a restart (below).

## Verify

1. Start the app, create an instance that waits (a signal catch or a user task), note its id.
2. Stop the app and start it again.
3. `GET /<processId>/{id}` returns the instance (200), then drive it to completion (for a signal: `POST /<processId>/{id}/<signal>`).
4. For JDBC also confirm the tables exist in the schema you configured.
5. For timers: create an instance with a short timer (30 seconds is enough), restart the app, then wait past the fire time and confirm the instance moved on. Wait with a real timer; a short HTTP timeout is not a wait.
6. For user tasks: list the tasks after the restart and complete one.

Report what did and did not survive, using the tables above as the checklist.

## References

- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): dependencies, properties and environment variables per runtime.
