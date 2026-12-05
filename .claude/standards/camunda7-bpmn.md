# Camunda 7 BPMN Modeling Standard

Authoritative rules for BPMN, DMN and forms built by `/build-camunda7-e2e` and `/build-pega-camunda7-e2e` (engine `camunda7` or `pega-camunda7`). The Camunda 8 standard `.claude/standards/bpmn.md` still governs what is engine-neutral: element id prefixes, label naming, label length and placement, DI completeness, boundary-event child order, the subprocess taxonomy and the parent-overview size limit. This file replaces only what is Camunda 8 specific. Skills cite it; they do not restate it.

## Namespaces and mandatory attributes

- `xmlns:camunda="http://camunda.org/schema/1.0/bpmn"` (never the legacy `http://activiti.org/bpmn` URI, never `xmlns:zeebe`).
- `isExecutable="true"` and `camunda:historyTimeToLive` (for example `P30D`) on every executable `bpmn:process` and on every DMN `decision`. Since Camunda 7.20 the engine refuses a deployment without it.
- `modeler:executionPlatform="Camunda Platform"` and `modeler:executionPlatformVersion="7.24.0"` on `bpmn:definitions` and on forms. Never `Camunda Cloud`. The version is the project's `engineVersion` from `engine.js status --json`.
- Never write `bpmndi:` by hand: `camunda-tool.mjs layout` owns the diagram. Never round-trip a file through a tool that does not know `camunda:`; it deletes the extensions silently.

## Placement

The deployable files live inside the backend, because the embedded engine auto-deploys everything under `src/main/resources`:

| Artifact | Path |
|---|---|
| BPMN | `projects/<slug>/backend/src/main/resources/processes/<processId>.bpmn` |
| DMN | `projects/<slug>/backend/src/main/resources/dmn/<decisionId>.dmn` |
| Form | `projects/<slug>/backend/src/main/resources/forms/<formId>.form` |

The file name equals the process id. Raw XML only; Markdown or fenced XML never satisfies the BPMN stage.

## Expressions

JUEL (`${...}`) in BPMN attributes and conditions; FEEL only inside DMN cells. A Groovy or JavaScript script task is allowed only when the plan decides it (it needs the script engine on the classpath); the default is a delegate. A condition on a parallel gateway flow is an error (the engine ignores it).

## Implementation of a service task

| Choice | XML | Use when |
|---|---|---|
| Delegate | `camunda:delegateExpression="${beanName}"` | in-process logic that must share the engine transaction |
| External task | `camunda:type="external"` and `camunda:topic="kebab-topic"` | slow, remote or independently deployed work; needs a worker and `asyncBefore` |
| Expression | `camunda:expression="${bean.method(x)}"` | one trivial bean call |

Never `camunda:class` with a name built from a variable. Each bean name and topic in the BPMN equals the approved backend plan exactly. A step with no implementation is a marked stub (`camunda:property` `stub` = `true`) until Stage 4 builds it; no stub reaches Stage 8.

Connector steps follow `camunda7-bpmn` SKILL.md step 6a; `graph_check` [3c] enforces it. The viewers draw a small badge under each connector, delegate or external-task step (words from `connector-options.json`, first free slot of `layout-config.json` `badge.slots`, never on a line, shape or label).

Label and arrow rules (checked by `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs FILE`, every one an ERROR; numbers in `.claude/skills/camunda-bpmn/scripts/layout-config.json`): a label never touches a line, a shape or another label; a flow label sits beside its own line; parallel lines never overlap or run closer than the minimum; a line never crosses an unrelated shape; each outgoing flow of a gateway leaves from its own exit; a loop back runs above the main row in its own lane; a boundary-event flow runs below and enters from underneath; event sub-processes sit in their own band below the main flow. `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs FILE` lays this out deterministically and rewrites only `bpmndi`. The agent runs this, then the audit, before registering the BPMN.

## Execution safety

- A diverging exclusive or inclusive gateway has a `default` flow; split and join gateways are of the same family.
- `camunda:asyncBefore="true"`, `camunda:exclusive="true"` and `camunda:failedJobRetryTimeCycle` (for example `R3/PT5M`) on external and long steps, loops and before waits.
- Every message, signal, error and escalation is a declared root element; an error has an `errorCode`; correlation is by name, never id.
- Timers are ISO 8601 (`PT5M`, `P1D`, `R3/PT10H`, a bounded cycle); a `timeDate` carries a zone.
- Every user task has an assignment (`camunda:candidateGroups`, `candidateUsers` or `assignee`) and a form (`camunda:formRef` with `formRefBinding="latest"`, or the mechanism the plan chose).
- A multi-instance has a cardinality or a collection.

## Gate

`node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs layout`, then `validate`, then `lint` (exit 0, no ERROR; each WARN reported with an owner and a disposition), then rendered inspection.
