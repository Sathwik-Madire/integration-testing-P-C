# BPMN Modeling Standard

Authoritative rules for all BPMN modeling in this project. Skills cite this standard; they do not restate it.

For edge-case detail beyond what is covered here, refer to the existing deep-reference files under `.claude/skills/camunda-bpmn/references/`.

---

## Namespace Declarations and Mandatory Attributes

Every `.bpmn` file must declare:
- The `zeebe` namespace: `xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"`
- `isExecutable="true"` on the `bpmn:process` element
- `modeler:executionPlatform="Camunda Cloud"` and `modeler:executionPlatformVersion` on `bpmn:definitions`

Without these, Camunda will not recognize the process as executable. See [canonical-style.md](../skills/camunda-bpmn/references/canonical-style.md) for the full canonical XML style and attribute ordering.

The deliverable itself must be raw BPMN XML saved as `<project>/resources/<processId>.bpmn`. Markdown, fenced XML, and `.md` files are documentation only and can never satisfy the BPMN stage.

---

## Element ID Format

BPMN IDs must be valid XML NCNames: no spaces, no special characters other than letters, digits, `-`, `_`, and `.`. IDs must start with a letter or `_`.

A space in an ID is encoded as `%20` everywhere Camunda uses it — Operate incident URLs, REST API paths, log output — making IDs unreadable and breaking direct linking.

### Prefix Table

| Element | Prefix | Example |
|---|---|---|
| Process | (none, kebab-case) | `claims-management` |
| Start event | `StartEvent_` | `StartEvent_ClaimSubmitted` |
| End event | `EndEvent_` | `EndEvent_ClaimProcessed` |
| User task | `Task_` | `Task_ReviewClaim` |
| Service task | `Task_` | `Task_ValidateClaim` |
| Business rule task | `Task_` | `Task_CheckEligibility` |
| Script task | `Task_` | `Task_CalculateTotal` |
| Exclusive gateway | `Gateway_` | `Gateway_ClaimValid` |
| Parallel gateway | `Gateway_` | `Gateway_ParallelSplit` |
| Inclusive gateway | `Gateway_` | `Gateway_ConditionalFork` |
| Boundary event | `BoundaryEvent_` | `BoundaryEvent_ValidationError` |
| Intermediate catch event | `IntermediateEvent_` | `IntermediateEvent_PaymentReceived` |
| Sequence flow | `Flow_` | `Flow_Validate_Gateway` |
| Error declaration | `Error_` | `Error_ValidationFailed` |
| Error event definition | `ErrorDef_` | `ErrorDef_Validation` |
| Timer event definition | `TimerDef_` | `TimerDef_EscalationSLA` |
| Message declaration | `Message_` | `Message_PaymentReceived` |
| Subprocess | `Sub_` | `Sub_OrderFulfillment` |
| Call activity | `Call_` | `Call_PaymentProcess` |
| DMN decision ID | kebab-case | `eligibility-check` |

Align the BPMN filename with the process ID: `claims-management.bpmn` → `process id="claims-management"`.

---

## Label Naming Conventions

| Element | Convention | Example |
|---|---|---|
| Tasks | Verb + object (infinitive) | "Review application", "Send notification" |
| Subprocesses / call activities | Object + nominalized verb | "Order fulfillment", "Payment processing" |
| Events | Object + state (past participle) | "Invoice paid", "Order received" |
| Exclusive/inclusive gateways | Question form | "Approved?", "Credit-worthy?" |
| Sequence flows from gateways | Answer form | "Yes", "No", "> $1000" |

Labels on parallel gateway forks and joins are not required and should be omitted.

### Label Length and Placement

Keep task, event, and gateway labels concise—prefer 20 characters or fewer when meaning remains clear.

Do not expose implementation annotations such as `(REST)`, `(API)`, `(Connector)`, `(Worker)`, `(Optional)`, or `(Required)` in visible labels. Encode protocol and execution details in Zeebe configuration and traceability bindings; model optionality with a gateway.

---

## Diagram

The `bpmndi:BPMNDiagram` part is mandatory (Zeebe deploys without it; lint and Modeler do not accept it). Write the process semantics only: `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs <file>` draws the diagram, collapsed sub-processes included (`--collapse`), and `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file>` checks it. Never write coordinates by hand; no pools, lanes, text annotations, groups or data objects ([layout-rules.md](../skills/camunda-bpmn/references/layout-rules.md)).

---

## XSD Child Element Order in Boundary and Catch Events

For `bpmn:boundaryEvent` and all catch events, child elements must appear in this order or deployment fails:

1. `extensionElements` (if any)
2. `incoming` (zero or more)
3. `outgoing` (zero or more)
4. Event definition element (`errorEventDefinition`, `timerEventDefinition`, `messageEventDefinition`, etc.)

Placing `outgoing` after the event definition produces: `"Invalid content was found starting with element 'outgoing'"`.

---

## Error Boundary Events — Non-Interrupting Prohibition

Never set `cancelActivity="false"` on error boundary events. Zeebe rejects them with `"Non-Interrupting event of this type is not allowed"`. Only timer and message boundary events support `cancelActivity="false"`. Omit the attribute (or set `"true"`) on all error and escalation boundary events.

---

## Error End Events — errorRef Requirement

Error end events and error throw events must reference a `bpmn:error` element declared in `bpmn:definitions`. An error event definition with no `errorRef` causes a deployment failure with "Must reference an error."

If the process only needs to terminate after catching an error (no re-throw to a parent), use a plain end event — no `errorRef` needed.

---

## Timer Expression Format

Timer durations must be ISO 8601 strings.

| Prefix | Components | Examples |
|---|---|---|
| `P` | Date components: years (Y), months (M), weeks (W), days (D) | `P14D`, `P1M`, `P1Y` |
| `PT` | Time components: hours (H), minutes (M), seconds (S) | `PT120H`, `PT30M` |

**`PT14D` is invalid** — days cannot follow the `T` separator.

For static durations, use the ISO 8601 literal directly without a FEEL `=` prefix:

```xml
<bpmn:timeDuration xsi:type="bpmn:tFormalExpression">P14D</bpmn:timeDuration>
<bpmn:timeDuration xsi:type="bpmn:tFormalExpression">PT120H</bpmn:timeDuration>
```

For variable-driven durations, use a FEEL expression returning a duration value:

```xml
<bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=duration("P14D")</bpmn:timeDuration>
```

---

## FEEL Expression Prefix in BPMN

All FEEL expressions in BPMN — gateway conditions, input/output mappings, timer expressions, script expressions — must be prefixed with `=`. A FEEL expression without this prefix is treated as a literal string, not evaluated.

Exception: static ISO 8601 timer literals (see Timer Expression Format above) do not use the `=` prefix.

---

## Message Event Subscription

Every `bpmn:intermediateCatchEvent` or `bpmn:boundaryEvent` with a `bpmn:messageEventDefinition` must have exactly one `zeebe:subscription correlationKey="..."` inside that definition's extension elements.

- Zero subscriptions: the process gets stuck — messages are never matched.
- Two or more subscriptions: deployment fails — "Too many subscription configurations."

Message start events do not need a `zeebe:subscription` — they start new instances, not correlate to existing ones.

---

## DMN Result Variable Dot-Notation in Gateway Conditions

When a business rule task writes its result to a `resultVariable`, the DMN output is stored as a FEEL context object (a map). Gateway conditions must use dot notation to access fields within it.

The field name after the dot must exactly match the **output column name** in the DMN table, not the `resultVariable` name. Comparing the context object directly to a scalar value (`=resultVar = "VALUE"`) never matches at runtime — it is a silent logic failure.

```
Correct:   =eligibilityResult.eligibilityStatus = "ELIGIBLE"
Wrong:     =eligibilityResult = "ELIGIBLE"
Wrong:     eligibilityResult.eligibilityStatus = "ELIGIBLE"  (missing = prefix)
```

---

## Subprocess Taxonomy

Camunda 8 supports six distinct subprocess types. Each has specific identifying attributes, DI requirements, and configuration rules.

**Classification is applied in this order** (first match wins):

### 1. AI-Agent Ad-Hoc Subprocess (`ai-agent-adhoc`)

- Element: `bpmn:adHocSubProcess`
- Identifying attribute: `modeler:template` referencing the AI Agent connector template, OR `zeebe:taskDefinition type` matching the AI Agent connector type pattern applied to the ad-hoc subprocess itself
- Configuration: AI Agent connector template applied via `c8ctl element-template apply`; tool activities have no incoming sequence flows; `toolCallResult` must be set in each tool's scope; `data.limits.maxModelCalls` is required
- An agentic process holds one such sub-process per model provider (see "Exception: provider failover chain" below)
- See the `camunda-ai-agents` skill for full authoring guidance

### 2. Ad-Hoc Subprocess (`adhoc`)

- Element: `bpmn:adHocSubProcess`
- Does not satisfy the AI-agent rule above
- Configuration: may use `zeebe:adHoc activeElementsCollection` and `bpmn:completionCondition`; no start or end events inside; inner activities have no incoming sequence flows

### 3. Multi-Instance Subprocess (`multi-instance`)

- Element: `bpmn:subProcess` with a child `zeebe:loopCharacteristics` element (or `bpmn:multiInstanceLoopCharacteristics` containing `zeebe:loopCharacteristics`)
- Configuration: `inputCollection`, `inputElement`, optionally `outputCollection` and `outputElement`

### 4. Event Subprocess (`event`)

- Element: `bpmn:subProcess` with `triggeredByEvent="true"`
- Configuration: must contain exactly one start event with an event definition (`error`, `message`, `timer`, `escalation`, `signal`, `compensation`, or `conditional`); `isInterrupting` on the start event controls whether it cancels the parent scope

### 5. Call Activity (`call-activity`)

- Element: `bpmn:callActivity`
- Configuration: `zeebe:calledElement processId="..."` references the separately deployed child process; set `propagateAllChildVariables="false"` and use explicit output mappings

#### Decision rule — when a Call Activity is warranted (vs. every other subprocess type)

A Call Activity models the invocation of a genuinely separate, independently-deployable, independently-versioned BPMN process — one that has its own `bpmn:process id`, its own lifecycle, and, critically, is either:

- **reusable/invokable across more than one parent process**, or
- an **explicit organizational/architectural boundary** (e.g., a shared process a platform or another team owns and versions independently, invoked by many callers).

A Call Activity is **never** used merely to:
- visually group a cluster of steps to make a diagram look tidier,
- hide complexity or shrink an overly-large diagram, or
- express steps that only ever run inline as part of one parent process's lifecycle.

Any of those three is a modeling smell — the fix is to simplify the process or use an **Embedded Subprocess** (or Multi-Instance/Event/Ad-Hoc, whichever fits the actual mechanics), not to wrap steps in a Call Activity. If the "child" steps are never independently invoked, never reused by a different parent, and never independently versioned, it is **not** a Call Activity — regardless of how large or nested that part of the diagram looks.

#### `calledElement` naming rule

`zeebe:calledElement processId="..."` must reference the child process's actual `bpmn:process id` — derived from the child process's own kebab-case name, describing what the child process does independently of the parent (e.g. a shared `payment-processing` process invoked by several parents). Never hardcode a project-specific process ID into generic guidance; the value is always resolved from the child process being modeled.

#### Process ID / file naming for the child

The child process gets its own process ID (kebab-case, describing its own responsibility, independent of the parent's ID) and its own file, saved as `resources/<childProcessId>.bpmn`, per the file naming/placement convention in [camunda-artifacts.md](camunda-artifacts.md) — see that file for the canonical rule; it is not restated here.

#### Variable input/output mapping determinism

Call Activities must use explicit `<zeebe:ioMapping>` with named `<zeebe:input>` / `<zeebe:output>` entries — never bare/implicit variable propagation. The parent-to-child variable contract must be fully enumerable by reading the Call Activity's `ioMapping` alone, without opening the child process file.

#### Propagation behavior

`propagateAllChildVariables="false"` is the default/required setting — explicit mapping only. Deviating from this (propagating all child variables) is permitted only for a documented reason, recorded inline via `bpmn:documentation` on the call activity explaining why full propagation is required.

#### Naming convention

ID prefix `Call_` (see Element ID Format table above). Label per the existing subprocess/call-activity convention: **object + nominalized verb** (e.g., "Payment processing").

The child process's flow nodes never appear inside the parent's `<bpmn:process>`: they exist only in the child's own `.bpmn` file. A call activity is always drawn collapsed.

#### Decision matrix — Call Activity vs. every other subprocess type

| | Call Activity | Embedded Subprocess | Multi-Instance Subprocess | Event Subprocess | Ad-Hoc Subprocess |
|---|---|---|---|---|---|
| Contains its own start/end events | Yes (in its own separate file) | Yes (internal) | Yes (internal) | Yes (exactly one start event with an event definition) | No (engine-enforced: no start/end events) |
| Reusable/invokable by other processes | Yes — this is the defining property | No | No | No | No |
| Separate deployable artifact | Yes — its own `.bpmn` file and process ID | No — part of the parent file | No — part of the parent file | No — part of the parent file | No — part of the parent file |
| Typical use | Invoking a shared, independently-versioned process | Grouping steps inline within one parent's lifecycle | Iterating the same steps over a collection, inline | Handling an event (error/message/timer/signal/etc.) within the parent's scope | Hosting dynamically-activated activities (e.g., AI Agent tools) |

### 6. Embedded Subprocess (`embedded`)

- Element: `bpmn:subProcess` that does not satisfy the multi-instance or event subprocess rules above
- Use a collapsed embedded subprocess for a cohesive, single-parent phase containing roughly four or more steps. This is the preferred visual-complexity control. Use a Call Activity only for a truly separate reusable process.
- Configuration: must contain an internal start event and end event; internal flows follow normal BPMN sequencing

---

## Process Structure Principles

- Define the happy path as a straight left-to-right sequence; exceptions branch off.
- Model business outcomes, not every technical action. Combine lookup, mapping, validation, persistence, connector invocation, and UI entry steps when they implement one atomic business outcome.
- Keep the parent overview to at most 8 activities and 14 total flow nodes. A cohesive phase of four or more activities that belongs only to the parent becomes an embedded subprocess.
- Use Call Activities only for reusable or independently owned/versioned child processes, never as cosmetic containers. Every call target must exist as a separate `<project>/resources/<childProcessId>.bpmn` file with explicit input/output mappings.
- Always show explicit start and end events.
- Use gateway symbols for all splits; do not put conditions directly on task outgoing flows.
- Pair every split gateway with a matching join gateway of the same type; alternative (exclusive) branches never end in a parallel join.
- For error handling: use a gateway after a task when the task can produce the result but the result is undesired; use a boundary error event when the task cannot produce any result.
- Do not model retry loops in the BPMN; use the `retries` attribute on `zeebe:taskDefinition`. One exception: the model-provider failover chain of an agentic process (below), a wait-and-retry loop that exists so that a quota error never stops the workflow.

### Exception: provider failover chain (agentic processes)

Only when the generation state has `agentic.enabled`. The loop is not a technical retry (that stays on `retries`/`retryBackoff`); it moves to the next model provider and, when none is left, waits and starts again:

- One `ai-agent-adhoc` sub-process per provider in `llm.providers` order (`Agent_0` .. `Agent_n`, at most 4), each with its own `{{secrets.<NAME>}}` key, model and tools (tool ids suffixed per copy), and an error boundary for `FAILED_MODEL_CALL` with an error expression that maps that code to a BPMN error. Host `retries` 1 to 2 with `retryBackoff` (e.g. `PT30S`) cover failures the expression does not map.
- The boundary flows to a script task that increments `providerIdx`, then to the join before the exclusive gateway that picks the agent by `providerIdx`. The gateway's default flow (no provider left) goes to an alert step, then an intermediate timer catch event (`=exhaustedWait`, default `PT15M`, set once at the start of the process), then a script task that sets `providerIdx` to 0 and counts `waitCycles`, then back to the join. When `llm.maxWaitCycles` is above 0, a user task (operator action) follows the wait once that many cycles passed.
- The alert step has its own error boundary to the wait, so an unreachable alert target cannot stop the instance.
- This loop never ends in an error end event, a terminate end event or any end event: a model failure is not a business outcome. `graph_check.py` check [9b] and governance rules Provider Fallback Declared and Exhausted State Non-Terminal enforce it. Authoring guide: `camunda-ai-agents` (references/provider-fallback.md).

---

## Structural Exit Gate

A BPMN file is not structurally done until it is drawn (`bpmn-relayout.mjs`) and `python .claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py --project <project>` passes: it runs lint (`run-lint.mjs`) and the layout audit, and every error is fixed. Report the warnings that remain.

For governance correctness, the `camunda-agentic-ai-governance` skill runs the 50-rule audit after structural lint. Every Critical and High priority violation must be resolved.
