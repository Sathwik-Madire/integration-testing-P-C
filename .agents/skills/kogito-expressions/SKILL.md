---
name: kogito-expressions
license: Proprietary
description: |
  Writes the Java inside a Kogito (Apache KIE) BPMN: gateway conditions, script tasks with kcontext, data mappings, timer expressions such as PT30S. Use when writing or debugging a condition, script or timer. Not for BPMN structure (use kogito-bpmn) or FEEL (use kogito-decisions, camunda-feel).
---

# Kogito Expressions

## When to use this skill

Use this skill for a condition such as `return stored;`, a script that sets process variables with `kcontext`, a literal or expression in a data mapping, a timer duration or cycle such as `PT30S` or `R2/PT1S`, and for deciding when logic belongs in a static helper or a bean instead of XML.

Not for FEEL in DMN (kogito-decisions, kogito-docs), BPMN structure (kogito-bpmn) or Camunda FEEL (camunda-feel).

Kogito BPMN has no FEEL and no expression engine of its own. Conditions and scripts are Java code compiled into the generated process classes; timer values are ISO 8601 strings. A mistake therefore fails at build time (the generator names the node) or at run time (Java exception), never as a silent FEEL `null`.

## Prerequisites

- A Kogito project (`new-kogito-app`). Rules for where each expression sits: `.claude/standards/kogito-bpmn.md`.

## Cross-References

- `kogito-bpmn`: the elements that hold expressions. `kogito-service-tasks`: logic too big for a script belongs in a bean. `kogito-decisions`: business rules belong in DMN or a rule unit, not in conditions. `kogito-docs`: verify anything not covered here.

## Gateway conditions

A condition is a Java body that returns a `boolean`. Process variables are available by name. Verified: Workbench on Kogito 10.2.0, both runtimes.

```xml
<bpmn2:sequenceFlow id="_flow_yes" name="Yes" sourceRef="_reservedGateway" targetRef="_confirm">
  <bpmn2:conditionExpression xsi:type="bpmn2:tFormalExpression" language="http://www.java.com/java"><![CDATA[return reserved;]]></bpmn2:conditionExpression>
</bpmn2:sequenceFlow>
```

Rules:

- Always include `return` and the trailing `;`.
- Exclusive gateway: the first flow whose condition is true is taken; make the conditions mutually exclusive. If none is true the instance fails with a runtime exception, so cover the complement (`return !reserved;`) or mark a default flow.
- Inclusive gateway: every flow whose condition is true is taken.
- Do not rely on flow `priority`; the specification does not guarantee its order.
- Keep conditions to variable comparisons. A business rule (a threshold, a customer class) belongs in `kogito-decisions`.
- Complex objects work: `return order.getAmount() > 100;` calls the domain class's getter.

## Script tasks

```xml
<bpmn2:scriptTask id="_confirm" name="Confirm order" scriptFormat="http://www.java.com/java">
  <bpmn2:script><![CDATA[kcontext.setVariable("message", "Order " + order.getId() + " confirmed");]]></bpmn2:script>
</bpmn2:scriptTask>
```

| Need | Code |
|---|---|
| Read a variable | use its name directly (`order`, `name`) or `kcontext.getVariable("order")` |
| Write a variable | `kcontext.setVariable("message", value)` |
| All variables | `kcontext.getProcessInstance().getVariables()` |
| Call shared logic | a static method: `org.acme.Audit.log("audit " + order.getId());` |

`kcontext` is a `org.kie.kogito.internal.process.runtime.KogitoProcessContext`. Verified: Workbench (set a variable, called a static helper). `getVariable` and `getProcessInstance().getVariables()` follow the upstream `process-error-handling` script (builds and passes here).

Guidance:

- Keep scripts to a few lines. Anything with branching, I/O or reuse goes into a static helper class (the upstream pattern: `ErrorHandlingScript.init(kcontext)`) or a service task (`kogito-service-tasks`).
- No on-entry or on-exit actions: they are not supported on tasks or subprocesses.
- The documentation names JavaScript and MVEL as script languages, but every upstream example uses Java, so use Java.
- Use a logger in helpers, not `System.out`: console output from scripts did not appear in the packaged Quarkus application's log.

## Data mappings

- A process variable passed to or from a task uses `sourceRef` and `targetRef` (names of the variable and of the task's data input or output).
- A literal uses `assignment` with `from` and `to`: `<bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[managers]]></bpmn2:from>`.
- For user task assignment inputs the documentation allows expressions such as `#{actor}` (`kogito-user-tasks`).

## Timers

A timer value is an ISO 8601 string, written literally or read from a process variable with `#{variableName}`:

| Timer | Markup | Example value |
|---|---|---|
| Duration (boundary or intermediate) | `<bpmn2:timeDuration xsi:type="bpmn2:tFormalExpression">PT30S</bpmn2:timeDuration>` | `PT30S`, `PT1H` |
| Duration from a variable | same element with `#{delay}` | the variable `delay` (String) set at start, for example `{"delay": "PT30S"}` |
| Cycle | `<bpmn2:timeCycle xsi:type="bpmn2:tFormalExpression" language="none">#{delay}</bpmn2:timeCycle>` | `R2/PT1S` (repeat twice, one second apart) |

Verified: Workbench (a literal `PT5S` duration on a boundary timer fired and took the escalation path). The `#{delay}` and cycle forms follow the upstream `process-timer-quarkus` README and builds; they were not re-run in a workbench.

## Debugging

| Symptom | Cause |
|---|---|
| `Invalid process: '<file>'` with `Node '<name>' [<id>] uses unknown variable in the script: <var>` | The script or condition uses a name that is not a process variable. Verified on both runtimes; the error appears in `mvn package`, not `mvn compile` |
| `cannot find symbol` for a class | The class is not on the classpath or is not fully qualified |
| Runtime exception: no outgoing flow true | Gateway conditions do not cover the case |
| HTTP 500 `Exception when trying to evaluate constraint <flowId> in split <gateway name>` (body also has `failedNodeId` and the instance `id`) | The condition threw. Observed with `return flag;` on a `Boolean` variable nobody had set: the unboxing failed. Set boxed variables (`Boolean`, `Integer`) in the start request or an earlier task, or guard them (`return Boolean.TRUE.equals(flag);`) |

There is no standalone evaluator. Check an expression by building (`mvn -B clean package -DskipTests`) and starting an instance.
