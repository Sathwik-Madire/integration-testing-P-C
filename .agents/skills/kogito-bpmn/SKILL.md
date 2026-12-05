---
name: kogito-bpmn
license: Proprietary
description: |
  Creates, edits and validates BPMN 2.0 models for Kogito (Apache KIE) on Quarkus or Spring Boot: tasks, gateways, events, timers, subprocesses. Use when authoring or changing a Kogito process. Not for handler code (use kogito-service-tasks) or Camunda 8 models (use camunda-bpmn).
---

# Kogito BPMN Modeling

## When to use this skill

Use this skill when authoring or changing a Kogito process, or checking a `.bpmn` before it is built (signals, error handling, call activities and process variables included).

Not for bean or work item handler code (kogito-service-tasks), user tasks (kogito-user-tasks), DMN or rule units (kogito-decisions), conditions and scripts (kogito-expressions), persistence (kogito-persistence) or Camunda 8 models (camunda-bpmn).

Kogito compiles BPMN into Java classes and REST endpoints at build time. It has no `zeebe:*` extensions, no job workers and no FEEL: variables are typed Java objects, expressions are Java, and the extension namespace is `drools:`.

## Prerequisites

- A Kogito project (`new-kogito-app`) and its runtime (Quarkus or Spring Boot) per `.claude/standards/kogito-implementation.md`.
- `.claude/standards/kogito-bpmn.md` loaded: it is the authority for namespaces, process attributes, variables, supported elements, flow rules and the diagram rules. This skill does not restate it.
- Python 3 for the checker: `python .claude/skills/kogito-bpmn/scripts/check-bpmn.py <file> [...]`.

## Cross-References

- `kogito-development`: choose between bean service task, work item handler, REST call, event or decision before modeling a step.
- `kogito-service-tasks`, `kogito-user-tasks`, `kogito-decisions`: the implementation behind service, user and business rule tasks.
- `kogito-expressions`: gateway conditions, scripts, timer expressions.
- `kogito-eventing`: signals and messages. `kogito-testing`: covering every sequence flow. `kogito-docs`: verify any attribute you are unsure about.

## Instructions

### 1. Trace requirements before XML

Write a requirement-to-element table first. Never invent a requirement: record a gap as an open question or an explicit assumption.

| Requirement | Element | Name | Implemented by |
|---|---|---|---|
| Stock must be reserved | serviceTask | Reserve stock | `kogito-service-tasks` |
| Over-limit orders are rejected | exclusiveGateway + 2 flows | Stock reserved? / Yes / No | `kogito-expressions` |

### 2. Choose elements

Use only elements in the supported list of the standard. [references/element-catalog.md](references/element-catalog.md) gives verified markup for each one and marks which elements were built and run here and which come only from upstream examples. If an element is not in the catalog, check `kogito-docs` and build before relying on it.

### 3. Model the data

One `itemDefinition` and one `property` per process variable, typed with a Java class that exists in `src/main/java`. A variable is part of the generated REST payload, so name it as the API should read.

### 4. Write the XML

Create `src/main/resources/<package path>/<processId>.bpmn` as raw XML (never Markdown). Take the skeleton from the catalog. Keep these facts in mind while writing:

- The process `id` is the REST path and the injection name of the `Process` bean; the `drools:packageName` is the generated package. Neither can change later without breaking callers.
- Task names become endpoint path segments (`Reserve stock` gives `/orders/{id}/Reserve_stock/{taskId}`), so choose stable names.
- `incoming` and `outgoing` child elements are optional; the engine builds the graph from `sequenceFlow`.
- The editor's `drools:metaData` entries are optional.
- Add complete diagram data in the same pass: a `BPMNShape` per node and a `BPMNEdge` per flow, using the sizes and layout in the standard.

### 5. Validate (all steps, in order)

1. `python .claude/skills/kogito-bpmn/scripts/check-bpmn.py <every .bpmn and .bpmn2 file under src/main/resources, listed by your file search>`: 0 errors. Pass every BPMN file of the project in one run. It checks well-formed XML, process attributes, unique ids, flow and boundary references, gateway conditions, Java service-task wiring, complete diagram data, and that process ids and user task node ids are unique across files.
2. `mvn -B clean package -DskipTests`: the Kogito generator validates every process and generates its classes here. **`mvn compile` does not run it** (verified on both runtimes: a script using an unknown variable passed `compile` and failed `package`). A model problem fails with `Invalid process: '<file>'` and a reason such as `Node 'Confirm order' [_confirm] uses unknown variable in the script: unknownVar`; fix the named node.
3. Start the app and call `POST /<processId>` with realistic input. On Spring Boot the app cannot start until at least one process exists.
4. Hand the process to `kogito-testing` so every sequence flow is exercised.

Report a failed step with its output. A passing build alone does not show the process behaves as required.

### Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `has no BPMNShape` or `has no BPMNEdge` | Diagram data missing for a node or flow | Add the shape or edge (flows with a `name` are easy to miss) |
| Gateway: no outgoing flow evaluates to true | Conditions do not cover all cases | Add a default flow or cover the complement |
| Endpoint path differs from expectation | Process `id` or task `name` changed | Keep ids and names stable; update callers |
| Class not found at build | `structureRef` or script refers to a missing class | Create the class or fix the fully qualified name |
| Process id collision | Two files declare the same `id` | Make every process id unique in the project |
| A user task has the wrong owner or group | Another process uses the same user task node id, so they share one definition | Give each user task a project-unique id; run the checker on all BPMN files at once |

## References

- [references/element-catalog.md](references/element-catalog.md): verified markup per element, with the file or workbench it came from.
- [scripts/check-bpmn.py](scripts/check-bpmn.py): the structural checker.
- `.claude/standards/kogito-bpmn.md`: the authoritative rules.
