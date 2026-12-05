---
name: kogito-development
license: Proprietary
description: |
  Picks the Kogito (Apache KIE) mechanism for a process step that does work: code call, external system, decision, human wait, event or timer, subprocess. Use when classifying a step, before building. Not for the build (use kogito-service-tasks) or Camunda 8 steps (use camunda-development).
---

# Kogito Development: choosing the mechanism

Kogito runs inside your application, so most "integration" is a Java call or a decision evaluated in process. This skill picks the mechanism for each step so the model and the code agree before either is written.

## Cross-References

- `kogito-service-tasks`, `kogito-user-tasks`, `kogito-decisions`, `kogito-expressions`, `kogito-eventing`: the focused skills.
- `kogito-bpmn`: the process model. `kogito-persistence`: state across restarts. `kogito-docs`: verify anything uncertain.
- `.claude/standards/kogito-implementation.md`: the self-contained runtime rule (no Docker, database or broker as a default).

## Decision matrix

For each step ask what it must do, then take the first row that fits.

| The step must... | Mechanism | Hand off to |
|---|---|---|
| Run application logic with typed Java data | Service task calling a bean | `kogito-service-tasks` |
| Be a reusable named task type, or control the work item lifecycle (complete, abort, retry strategy) | Custom task with a work item handler | `kogito-service-tasks` |
| Make a small data change or log | Script task, with a static helper if it grows | `kogito-expressions` |
| Choose a path on process data | Exclusive or inclusive gateway with Java conditions | `kogito-expressions` |
| Apply business rules owned by analysts (tables, several inputs) | Business rule task with DMN | `kogito-decisions` |
| Match patterns over facts and update them | Business rule task with a DRL rule unit | `kogito-decisions` |
| Wait for a person to decide or complete data | User task | `kogito-user-tasks` |
| Wait for a time | Timer (intermediate catch or boundary) | `kogito-bpmn`, `kogito-expressions` |
| Wait for something happening elsewhere in the same application | Signal catch event | `kogito-bpmn`, `kogito-eventing` |
| Wait for a message from another system | Message event (needs a messaging connector) | `kogito-eventing` |
| Call an HTTP service | Service task with a REST client bean, or the REST work item | below |
| Reuse a whole independent process | Call activity | `kogito-bpmn` |
| Handle a failure in a path | Error end event with an event subprocess; or return a status and branch | `kogito-bpmn` |

### Calling an HTTP service

Two upstream patterns exist, and both need a reachable target service at run time:

- **Service task with a REST client bean**: a bean that wraps a REST client (`quarkus-resteasy-client` on Quarkus, upstream `process-rest-service-call-quarkus`), called like any bean. Typed, testable, and the only option when you need custom headers, retries or mapping.
- **REST work item**: a custom task named `Rest` from the `org.kie.kogito:kogito-rest-workitem` dependency, configured in the model with `Url` and parameters (upstream `process-rest-workitem-quarkus`). Less code, less control.

Prefer the bean for anything beyond a plain call. Neither is a default dependency of these skills, and neither may be a verification gate, because the target is outside the application.

## Comparison of the core options

| | Service task (bean) | Work item handler | Script task | Business rule task |
|---|---|---|---|---|
| Logic lives in | Java class | Java class | XML (keep tiny) | DMN or DRL file |
| Testable alone | Yes (plain unit test) | Yes | Not alone | Through the process |
| Owner | Developers | Developers | Developers | Analysts or developers |
| Add when | Default for application logic | Task type reuse or lifecycle control | Trivial assignments | Rules change more often than code |

## Worked example

Requirement: "An order over the stock limit is rejected; otherwise a manager approves it, escalating after an hour."

| Step | Mechanism |
|---|---|
| Check stock | Service task (`StockService.reserve`) |
| Stock available? | Exclusive gateway, `return reserved;` / `return !reserved;` |
| Manager approval | User task for group `managers` |
| Escalate after an hour | Interrupting timer boundary `PT1H` on the user task |
| Record the decision | Script task calling a static `Audit` helper |
| Rejected | Terminate end event |

Each row names the skill that owns the detail; build the process through `kogito-bpmn` and hand every row to its skill.

## Mixing

A project normally uses several mechanisms. Keep beans and handlers in `src/main/java`, models in `src/main/resources`, and let the process refer to both by name. When requirements are unclear, record the question or the explicit assumption and continue; never invent a requirement.

## Not covered here

Kafka and other brokers, Data Index, Jobs Service, Management Console and Kubernetes are external services. They are outside the default scope of these skills; use `kogito-docs` if a requirement demands one, and record it as an explicit decision.
