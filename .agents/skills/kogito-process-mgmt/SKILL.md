---
name: kogito-process-mgmt
license: Proprietary
compatibility: Requires a running Kogito application started locally.
description: |
  Runs a Kogito (Apache KIE) app locally and operates instances through its REST endpoints: start, inspect, abort, health, debug. Use when starting the app, calling an endpoint with curl, or debugging an instance. Not for authoring models (use kogito-bpmn) or Data Index (use kogito-docs).
---

# Kogito Process Management

The Kogito application is its own runtime: starting it starts the engine, and every process becomes a set of REST endpoints. Nothing else needs to run. This skill is the operator's view, the counterpart of `camunda-process-mgmt`, with no CLI because the application itself is the interface.

## Prerequisites

- A Kogito project that builds (`new-kogito-app`). Load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md).
- App port is `8090` in the scaffold. Replace it if the project uses another.

## Cross-References

- `kogito-user-tasks`: task endpoints. `kogito-eventing`: signal endpoints. `kogito-persistence`: what a restart keeps. `kogito-testing`: the same calls as automated tests. `.claude/docs/env-kogito-local.md`: ports and URLs.

## Run and stop

Use the run command from the runtime reference, wait until the health URL answers `UP`, and stop the app by the process listening on its port (not by killing every `java` process). Spring Boot cannot start until at least one BPMN exists (`new-kogito-app`).

## Generated endpoints

For a process with id `<p>`, verified on both runtimes (`<p>` was `orders`, `waiter` and others in a workbench):

| Purpose | Call | Notes |
|---|---|---|
| Start an instance | `POST /<p>` with the input variables as JSON | `201`; the body carries the instance `id` and the variables. If the process finishes immediately the body has the final variables. |
| List instances | `GET /<p>` | Instances currently stored |
| Read one | `GET /<p>/{id}` | `404` once it has completed, been aborted, or was lost in a restart without persistence |
| Replace or update variables | `PUT` or `PATCH /<p>/{id}` with JSON | `PATCH {"message":"patched"}` changed the variable and the next `GET` showed it |
| Abort | `DELETE /<p>/{id}` | `200` with the instance; a later `GET` is `404` |
| Resume at a signal | `POST /<p>/{id}/<signalName>` | `kogito-eventing` |
| Task list of an instance | `GET /<p>/{id}/tasks?user=<u>&group=<g>` | `kogito-user-tasks` |
| Input schema | `GET /<p>/schema` | JSON Schema of the start payload; use it to build client forms |

Task names add endpoints of their own (`Reserve stock` gives `/<p>/{id}/Reserve_stock/{taskId}`), so a renamed task changes the API.

### Instance and node information

The `kie-addons-*-process-management` add-on (in the scaffold) adds read and repair endpoints:

| Call | Result |
|---|---|
| `GET /management/processes` | The process ids in the application (Spring Boot needs the trailing slash: `/management/processes/`) |
| `GET /management/processes/<p>/nodes` | The process definition's nodes with name, type and position (verified: `StartNode`, `EventNode`, `ActionNode`, `EndNode`) |
| `GET /management/processes/<p>/instances/{id}/error` | Error details when the instance is in error state; otherwise `400` `... is not in error state` (verified) |

The same add-on documents more operations in its OpenAPI document (retrigger, skip, node instances, timers, SLA); they were not exercised here, so read the OpenAPI document and try them on a throwaway instance before relying on them.

## Debugging an instance

| Symptom | Check |
|---|---|
| `POST /<p>` returns `500` with `message`, `failedNodeId`, `id` | The failing node is named in the body (a bean threw, or a gateway condition threw). Fix the cause; the instance id is in the body. See `kogito-service-tasks` and `kogito-expressions`. |
| Instance is `404` right after a restart | No persistence add-on (`kogito-persistence`) |
| Instance never moves | It is waiting: list its tasks, or check for a signal or timer (after a restart a timer only fires if the durable-timer add-ons are installed, `kogito-persistence`) |
| Endpoint missing | The process is not under `src/main/resources`, or its `isExecutable` is not `true`; run the checker (`kogito-bpmn`) and the build |

## API documents

Each runtime serves an OpenAPI document and Swagger UI (URLs in the runtime reference). Use them to see exactly which endpoints a model generated, since that list depends on the elements in the process.

## References

- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): run commands, health, OpenAPI and UI URLs.
