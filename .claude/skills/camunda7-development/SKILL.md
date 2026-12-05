---
name: camunda7-development
description: Decides how each Camunda 7 service step runs (JavaDelegate, external-task worker, expression, Camunda Connect) and writes workerBindings. Use when a Camunda 7 service step must be implemented. Not for Camunda 8 (use camunda-development) or the BPMN (use camunda7-bpmn).
license: Proprietary
compatibility: Requires Node.js 18 or newer with `npm install` once in tools/camunda7 for scan; Java 21 and Maven for the backend.
---

# Camunda 7 development: delegate, external task or expression

## When to use this skill

Use this skill first when a Camunda 7 service step must be implemented, workerBindings must be written for a camunda7 or pega-camunda7 project, a delegateExpression or topic does not resolve, or the backend plan must name delegates and workers.

Not for Camunda 8 workers, connectors or templates (camunda-development), authoring the BPMN itself (camunda7-bpmn) or tests (camunda7-process-test).

Route every Camunda 7 service step to one implementation and record it before any BPMN XML or class. Only Camunda 7's own connectors exist; never a Hub, Marketplace, element template or `io.camunda` id. This skill decides and wires; Stage 4 builds. Rules: `.claude/standards/camunda7-implementation.md`, `camunda7-bpmn.md`.

## Inputs and outputs

- Reads: `graph_query.py ... steps` and `capabilities` slices, the approved plan, an existing catalog.
- Writes: `workerBindings[]` and `stepBindings[]` in the design bindings (`workerType` = bean, topic or `connectorId`; `connectorBindings[]` stays empty: Camunda 8 templates), the `PROCESSID-activities-spec.md` for stubs, and the backend plan's class list.

## Decision table

Walk top-down, stop at the first yes.

| # | Question | Choice |
|---|---|---|
| 1 | A bean already exists for it (catalog or repo scan) and the plan says reuse | wire that bean's exact reference; do not convert a delegate to an external task or back |
| 2 | Must it share the engine's transaction and roll back with the process? | delegate: `camunda:delegateExpression="${beanName}"` |
| 3 | Is it slow, remote, in another language, or independently scaled or deployed? | external task: `camunda:type="external"`, `camunda:topic`, `asyncBefore` |
| 4 | One trivial bean call with no logic? | `camunda:expression="${bean.method(x)}"` |
| 5 | The repo convention differs from the above | keep the convention, say so in one line, let the person decide |
| 6 | The sources do not say how it integrates | ask in the planning interview, with a recommendation (delegate for in-process, external task for remote); never choose silently |

Never `camunda:class`, a script task or a variable topic unless the plan decided it.

## Options

`delegate` (default), `external-task`, `c7-http-connect`, `c7-soap-connect`, `c7-mail` (community, only if the person allowed it), `c7-custom-connect`: see [references/connect-and-mail.md](references/connect-and-mail.md). The person's recorded choice wins; on `agent` pick only among these and record why ([3b] enforces it).

## Steps

1. Establish conventions in order: the plan's decisions, `application.yaml` and README, an existing `.bpmn` (`summarize`). A convention that changes the output and cannot be found goes to the person.
2. Get the catalog, in this order: the one the person or project provides (JSON, YAML or a table; normalize to the schema in [references/wiring-and-stubs.md](references/wiring-and-stubs.md)); else infer it: `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs scan projects/SLUG/backend` (regex evidence; it cannot see `@Bean` registrations and has no types: confirm it with the person). A catalog entry is a project fact; prompt entries are used and flagged, a conflict is surfaced and the catalog wins.
3. For each step: wire an existing activity exactly, or make it a stub (a real deployable node, marked `stub`, with a `camunda:inputOutput` contract) and add it to the activities spec. A stub deploys but an external-task stub waits forever and a form stub shows "form not found": say so in the stage summary.
4. Write each decision to `workerBindings[]` with the contract (inputs, outputs, `BpmnError` codes) so the backend plan and the tests read one list. `workerBindings[].decision` is exactly `delegate`, `external-task`, `expression`, `connect` or `mail` and must match how the BPMN element is implemented (`camunda:class` is refused); `connectorBindings[]` must be an empty array (`graph_check.py` fails any entry). The checker resolves an external-task topic only from a string literal in the backend source in one of these forms: `@ExternalTaskSubscription("topic")` (or `value=`/`topicName=`), `.subscribe("topic"`, `.topic("topic"`, `.put("topic"`, `.register("topic"` or `topicName = "topic"`. A topic held in a constant, read from configuration or registered any other way is not found and fails check [3], so write the topic as a literal. The backend plan has one class per binding: name or topic, variables, error codes, idempotency, retries.
5. At Stage 4 build each stub from its spec entry only, with the skeletons in [references/wiring-and-stubs.md](references/wiring-and-stubs.md) (`.claude/skills/camunda7-development/assets/JavaDelegate.template.java`, `ExternalWorker.template.java`): `@Component("exact bean name")`, exact topic, `BpmnError` with the spec's codes, then remove the stub marker and re-run `layout`, `validate`, `lint`. Never change the BPMN contract to suit the code; change the spec first.
6. With a UI or API, add observability ([references/observability.md](references/observability.md), `.claude/skills/camunda7-development/assets/BpmnDiagnostics.template.java`) and, for another origin, CORS ([references/cors.md](references/cors.md), `.claude/skills/camunda7-development/assets/CorsConfig.template.java`). Backend skeleton and run commands: [references/spring-boot-setup.md](references/spring-boot-setup.md).

## Done when

- Every service step is a delegate, external task, expression, Camunda Connect or mail step in `workerBindings[]`, or an explicit open question; none is a Camunda 8 connector.
- Each bean name and topic in the BPMN equals its binding exactly; `lint` reports no ERROR and lists only stubs Stage 4 builds.
- The activities spec holds one entry per stub (inputs, outputs, errors, implementation type).
- After Stage 4, no stub marker remains and every class has a test.
