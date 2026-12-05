# Kogito BPMN Standard

Authoritative rules for BPMN files executed by Kogito (Apache KIE 10.x). Skills cite this standard; they do not restate it. Everything here was taken from the 10.2 documentation or from upstream example files that build and pass their tests. Rules marked **House** are this repository's own conventions, not engine requirements.

## Deliverable

- Raw BPMN 2.0 XML at `src/main/resources/<package path>/<processId>.bpmn`, never Markdown or fenced XML. DMN and DRL files live beside it.
- `.bpmn` and `.bpmn2` are both picked up. Use `.bpmn`.
- No `zeebe:*` or other Camunda extensions, no FEEL expressions. Kogito uses the `drools:` extension namespace and Java expressions.

## Namespaces and process header

Declare on `bpmn2:definitions`: `xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL"`, `xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"`, `xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"`, `xmlns:di="http://www.omg.org/spec/DD/20100524/DI"`, `xmlns:drools="http://www.jboss.org/drools"`, `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`, default `xmlns="http://www.omg.org/bpmn20"`, and `targetNamespace="http://www.omg.org/bpmn20"`.

The process element carries `id`, `name`, `isExecutable="true"`, `drools:packageName`, `drools:version="1.0"` and `drools:adHoc="false"`.

| Attribute | Rule |
|---|---|
| `id` | Becomes the REST base path (`id="orders"` gives `POST /orders`) and the injection name of the generated `Process` bean. Unique in the project; changing it changes the API. Use lower camelCase letters and digits. |
| `drools:packageName` | Java package of the generated code. Set it on every process; keep it identical to the application package or add it to Spring Boot `scanBasePackages`. |
| `drools:adHoc` | `true` only for a flexible (ad hoc) process. |

## Variables

- Declare each process variable twice: `<bpmn2:itemDefinition id="_orderItem" structureRef="com.acme.Order"/>` and `<bpmn2:property id="order" itemSubjectRef="_orderItem" name="order"/>`.
- `structureRef` is a fully qualified Java class (`java.lang.String`, `java.lang.Boolean`, a domain class) or the short names `String`, `Boolean`, `Object`. Domain classes exist under `src/main/java` with a no-argument constructor and getters and setters.
- Variable names are valid Java identifiers because scripts and conditions use them directly.
- **Do not use `java.math.BigDecimal` as a top-level variable type when a persistence add-on is present**: the build fails while generating its marshaller. `java.lang.Double` worked (including as a DMN number). Put `BigDecimal` inside a domain class if you need it.
- Subprocess-local variables repeat property ids inside the subprocess; that is accepted.
- Tag variables for the generated API with `drools:metaData name="customTags"` (`input`, `output`) only when a requirement asks for it.

## Element ids and names

- Ids are unique in the document and contain no spaces. The editor writes `_<UUID>`; readable ids (`CallActivity_1`) also work. **House:** use readable ids that state the element (`_checkStock`, `_flow_checkStock_to_end`) when authoring XML by hand.
- **User task node ids must be unique across the whole project, not just inside one file.** The task API reports a user task by its node id (`userTaskId`), and the task definition is registered under it. Two processes that both use `id="_review"` share one definition: the second process's task silently received the first one's owner and group (observed on 10.2.0). Prefix user task ids with the process (`_approvals_review`). Process ids are likewise unique project-wide.
- Give every task, gateway and intermediate event a business `name`. Name gateway questions as questions and their outgoing flows as answers (`Stored traveler?`, `Yes`, `No`).
- The editor's `drools:metaData` entries `elementname` and `isAutoConnection.*` are optional and may be omitted.

## Supported elements (10.2 documentation)

| Group | Supported |
|---|---|
| Start events | None, message, timer, signal |
| Intermediate events | Message, timer, signal, link, compensation (catching, boundary and throwing as listed in the docs) |
| End events | None, message, error, terminate, compensation |
| Tasks | Business rule (DMN or DRL rule unit), script, user, service, plus custom tasks declared in a `.wid` file |
| Subprocesses | Embedded, ad hoc, reusable (call activity), event subprocess (`triggeredByEvent="true"`) |
| Gateways | Exclusive (XOR), inclusive (OR), parallel (AND), event-based |
| Connectors | Sequence flow only. Message flow, association (except compensation), lanes and pools are not executed. |

Not supported, so never model them: on-entry and on-exit actions on tasks and subprocesses, and multi-instance behavior on embedded subprocesses (the documentation states both). The documentation also names JavaScript and MVEL as script task languages, but every upstream example uses Java, so these skills use Java only. Elements that the upstream examples never use (receive, send and manual task, link, conditional and escalation events, data objects) are not covered by these skills; confirm with `kogito-docs` and a build before using one.

## Flow rules

- Every flow node is connected by `sequenceFlow` elements whose `sourceRef` and `targetRef` resolve. Start events have no incoming flow and end events no outgoing flow. Boundary events have no incoming flow and set `attachedToRef`.
- Diverging exclusive and inclusive gateways: give every outgoing flow a `conditionExpression`, or mark one as the gateway's `default`. At runtime at least one condition must be true, otherwise the instance fails with a runtime exception. Do not depend on flow `priority`; the BPMN specification does not guarantee its order.
- Converging gateways mirror the diverging one: parallel joins with parallel, inclusive with inclusive.
- Compensation tasks (`isForCompensation="true"`) are reached through a compensation boundary event and an association, not a sequence flow.

## Expressions

- Gateway conditions and scripts are Java: `<bpmn2:conditionExpression xsi:type="bpmn2:tFormalExpression" language="http://www.java.com/java"><![CDATA[return stored;]]></bpmn2:conditionExpression>` and `<bpmn2:scriptTask scriptFormat="http://www.java.com/java">` with `<bpmn2:script>` using `kcontext` (`kcontext.setVariable("message", "Hello " + name);`).
- Timers accept an ISO 8601 literal (`PT40S`) or a variable reference `#{delay}`. Cycle timers use `timeCycle`.
- Details and patterns: `kogito-expressions`.

## Diagram interchange (DI)

Complete DI is required: the Kogito modeler cannot open a file without it.

- One `bpmndi:BPMNDiagram` with one `BPMNPlane` whose `bpmnElement` is the process id.
- A `BPMNShape` with `dc:Bounds` for every flow node, and a `BPMNEdge` with at least two `di:waypoint` points for every sequence flow.
- Sizes used by the modeler: events, gateways and boundary events 56x56; tasks 154x102; call activity 153x101; subprocesses larger.
- **House layout:** left to right, one row per main path, shapes centered on the same y, 80 units between shapes, waypoints from shape edge to shape edge.

## Decomposition

**House:** keep one process readable on one screen. Group a cohesive phase into an embedded subprocess. Use a call activity only for an independent process that other processes also call, and give it its own file and `id`.

## Verification gate

A process is review-ready only after all of these pass:

1. `python .claude/skills/kogito-bpmn/scripts/check-bpmn.py <file>` reports 0 errors.
2. `mvn -B clean package -DskipTests` succeeds. The Kogito generator validates and generates the processes in this phase; `mvn compile` skips it.
3. The application starts (Spring Boot cannot start with no process at all) and `POST /<processId>` behaves as the requirement says.
4. Tests cover every sequence flow (`kogito-testing`).
