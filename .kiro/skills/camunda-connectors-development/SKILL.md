---
name: camunda-connectors-development
license: Proprietary
compatibility: Path B needs a JDK (version from the project's row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json) and Maven.
description: |
  Builds custom Camunda 8 connectors: a JSON-only element template (Path A) or a Java connector on the Connectors SDK (Path B). Use when a reusable connector must be written. Not for applying a ready-made connector (use camunda-connectors) or worker code (use camunda-job-workers).
---

# Camunda Connectors Development

## When to use this skill

Use this skill when a reusable connector or connector template must be written, not just applied, and the out-of-the-box catalog does not cover the integration.

Not for applying an OOTB connector (camunda-connectors), routing (camunda-development), worker code (camunda-job-workers) or AI Agent configuration (camunda-ai-agents).

Build a custom Camunda 8 connector when the OOTB catalog doesn't cover the integration. Two distinct paths share the same element-template surface but differ in whether you write Java.

## Prerequisites

- Camunda 8.8+ cluster reachable for testing (local c8run, SaaS, or Self-Managed — see **camunda-c8ctl**)
- Path A: none beyond the cluster — the JSON template is hand-authored, using `c8ctl element-template get <id>` to fetch the base OOTB template as a starting point
- Path B: the JDK named by the project's row (`java` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; if null, the Connectors SDK requirement in the docs), Maven (or Gradle equivalent), and a JVM hosting option for the resulting connector JAR — see **camunda-development** for installing the JDK / Maven toolchain locally

## Cross-References

- **camunda-development**: Use first to decide whether building a connector is the right shape at all (vs. an OOTB connector or a job worker)
- **camunda-connectors**: Use for discovering and applying OOTB connectors — the catalog you're extending here
- **camunda-job-workers**: Use when the integration logic belongs in application code rather than a reusable connector ("Path C" in **camunda-development**; workers are outbound-only)
- **camunda-bpmn**: Use for authoring the BPMN element the connector attaches to (service task for outbound, start/intermediate/boundary event or receive task for inbound)
- **camunda-feel**: Use for the FEEL expressions that pre-fill template properties and bind input/output mappings
- **camunda-process-test**: Use for end-to-end tests that drive a process through a custom connector

## When to write a custom connector

Walk **camunda-development** first. The short version of the matrix as it applies here:

- **OOTB connector covers it** → use the OOTB template. Stop.
- **Single outbound API call over a common protocol** (REST, SOAP, GraphQL, Kafka, RabbitMQ, AWS SQS/SNS, …) → **Path A**: customise a JSON template on the existing protocol connector. No Java, no extra deployment.
- **Multi-step orchestration, proprietary protocol, non-HTTP I/O, or significant business logic** and you have a Java stack → **Path B**: custom Java connector via the Connectors SDK.
- **Non-Java SDK, or the logic belongs inside your existing application** → a job worker (**camunda-job-workers**; "Path C" in **camunda-development**). Workers cannot serve inbound triggers.

## Outbound vs. inbound

The two directions are not symmetric — an inbound connector is the only way an external event drives a process from outside the engine. Workers cannot replace inbound; the connector framework owns it.

- **Outbound**: process token reaches a service task, the connector calls the external system, the result flows back as variables. Path A and Path B both support outbound.
- **Inbound**: external system fires (HTTP request, message-queue delivery, scheduled poll). The connector correlates the event to a process — starting a new instance (start event) or continuing a waiting instance (intermediate catch, boundary event, message start, receive task). Path B for custom inbound logic. Path A's protocol templates layer on outbound protocol connectors, but the OOTB inbound webhook connector has its own template that you can customise as JSON only (Path A rules), for example as a vendor-specific webhook UI.

Three inbound flavours, each owned by a different SDK shape:

- **Webhook** — the runtime exposes an HTTP endpoint per deployed process; external systems POST to it.
- **Subscription** — the runtime opens a connection to a message broker and consumes messages (Kafka, RabbitMQ, AWS SQS, …).
- **Polling** — the runtime periodically calls an external system on the process's behalf.

See `references/connector-sdk-inbound.md` for the lifecycle (`activate` / `deactivate`) and the `correlateWithResult` contract that funnels events into the engine.

## Pick a path

| Path | When to pick |
|---|---|
| **Path A — JSON-only template on a protocol connector** ([ref](references/protocol-connector-templates.md)) | Outbound integration that is a single call over a supported protocol (REST/SOAP/GraphQL/Kafka/RabbitMQ/AWS messaging). Domain-friendly UI in Modeler without writing Java. Ships as a single JSON file in the repo. |
| **Path B — Custom Java connector via the SDK** ([refs: [outbound](references/connector-sdk-outbound.md), [inbound](references/connector-sdk-inbound.md)]) | Anything Path A can't reach: multi-step orchestration, proprietary protocols, non-HTTP I/O, inbound triggers (webhook/subscription/polling), or logic that needs reuse across processes as a versioned artefact. Requires a JDK and a hosting decision. |

A JSON template is also the natural way to give a job worker a polished Modeler UI when Path A's protocol overlap isn't there and Path B is too heavy — hand-author the template using `references/element-template-json.md` and bind it to the worker's `zeebe:taskDefinition type`. That's still a worker, not a connector.

## Workflow

```
- [ ] 1. Confirm a custom connector is right (camunda-development) and pick Path A or B
- [ ] 2. Path A: `c8ctl element-template get <id>` the base template, then customise it
      Path B: write the connector class and `@ElementTemplate`; generate the template with the Maven plugin
- [ ] 3. Check the template: JSON parses, `properties` obey the field-ordering rule, bindings match the data contract
- [ ] 4. Register and host it (SPI or Spring Bean; SaaS, standalone, embedded or Hybrid)
- [ ] 5. Apply the template to a BPMN element, run `c8ctl bpmn lint`, then run a process test against the connector
```

If step 3 or 5 fails, fix the template or code and repeat from step 3; a connector whose test never ran is not done.

## Element templates — the shared surface

Both paths produce an element template JSON file. The schema is the same; what differs is how the file gets written:

- **Path A**: fetch the protocol connector's published template with `c8ctl element-template get <id>` as the starting point, then customise — hide infrastructure properties (URL, method, auth) with `"type": "Hidden"`, pre-fill them with FEEL, and expose only the domain-specific inputs.
- **Path B**: annotate the connector class with `@ElementTemplate` and let the Maven plugin generate the JSON during build (`references/element-template-generator.md`), or hand-author it.

### Specialising any OOTB template, not just protocol connectors

The "hide infrastructure, expose only domain inputs" pattern works for *any* OOTB template, not just the generic protocol ones. As long as the customised template still writes the input mappings the underlying job worker expects (the `zeebe:taskDefinition type` and `zeebe:input` shape are the data contract), the worker sees the same payload — only the Modeler UI differs.

Use `c8ctl element-template get <id>` to pull the base template, then hide / hardcode / rename properties while preserving the bindings the worker reads.

`references/element-template-json.md` is the schema reference for both — property types, binding types, FEEL/constraints/condition/generatedValue features, and the template variants for each BPMN attachment.

> **Field-ordering rule:** any property used in another property's FEEL `value` must appear earlier in the `properties` array. Out-of-order references silently evaluate to `null`. The same rule applies to Path A customisation and to hand-authored Path B templates.

Several operations in one template (`steps` and `presets`) are an 8.10 feature; the secret-syntax and filter changes of 8.10 also differ. Read `references/version-notes-8-10.md` when the project's row is 8.10.

## Shared facilities (Path A and Path B)

- **Secrets** — element templates and Java code resolve `{{secrets.NAME}}` placeholders at execution time. Never store secrets in the BPMN, the template defaults, or hard-coded strings. The standalone runtime reads from `SECRET_*` environment variables by default (8.9+).
- **Intrinsic functions** — template defaults and FEEL inputs can call intrinsic functions like `getText`, `base64`, and `createLink` to transform values before the connector receives them.
- **Camunda Documents** — connectors that produce or consume binary content (PDFs, images) handle Camunda Documents natively; workers must wire that plumbing themselves.
- **Result variable / result expression / error expression** — both paths surface the standard *Output mapping* group (`resultVariable`, `resultExpression`) and the *Error handling* group (`errorExpression`) via element template headers. See `references/element-template-json.md` for the binding shapes.

## Registration and hosting

Path B has a hosting decision that Path A doesn't — the JAR has to run somewhere. Four hosting options, covered in `references/registration-and-hosting.md`:

- **SaaS managed runtime** — Camunda runs the standard connectors; custom JARs aren't supported on the managed runtime, so Path B on SaaS requires Hybrid mode (below).
- **Self-Managed standalone** — the `camunda/connectors:X.Y.Z` Docker image with custom connector JARs mounted into its app directory.
- **Self-Managed embedded** — Spring Boot application with the `spring-boot-starter-camunda-connectors` starter; your application hosts both connectors and your own business code.
- **Hybrid** — the standalone runtime runs in your environment but connects to a SaaS cluster. Required when SaaS is the engine but the connector needs to run inside your perimeter (private network access, on-prem dependencies, custom JARs).

**SPI vs. Spring Bean registration is independent of the hosting choice but constrains it.** SPI registration writes a `META-INF/services/...` file (default behaviour of the Maven plugin) and works in the standalone runtime. Spring Bean registration (`@Component` on the connector class) needs the embedded Spring Boot runtime and requires `<writeMetaInfFileGeneration>false</writeMetaInfFileGeneration>` on the Maven plugin to suppress the SPI file — both mechanisms registering the same class causes duplicate discovery.

## Hybrid templates

When Path B will run via the standalone runtime against a SaaS cluster (Hybrid hosting), the Maven plugin's `<generateHybridTemplates>true</generateHybridTemplates>` flag emits a parallel `*-hybrid.json` template per connector. The hybrid template flips the connector's task type to a job-worker style binding the SaaS engine can pick up and route to the standalone runtime. Without it, deploying the standard template to SaaS produces a runtime that can never receive jobs.

## Common pitfalls

- **Inventing template IDs or property names from training memory** — verify with `c8ctl element-template search "<keyword>"` and `c8ctl element-template get-properties <id>` against the live OOTB catalog before naming any ID, group, or property in code or docs.
- **Path A on a non-supported protocol** — Path A is only as broad as the protocol-connector catalog (REST, SOAP, GraphQL, Kafka, RabbitMQ, AWS messaging). A "custom binary protocol over TCP" template has nothing to layer on; go to Path B.
- **Treating the inbound webhook as a job worker** — inbound connectors are activated at process-definition deploy and deactivated when the deployment is removed; there is no per-instance job to poll for. The lifecycle is `activate(InboundConnectorContext)` / `deactivate()`, not handler-per-job.

## References

For detail, read from `references/`:

- [protocol-connector-templates.md](references/protocol-connector-templates.md) — read for Path A: fetching the base template via c8ctl, hiding URL/method/auth, FEEL pre-fill, custom groups, a REST Countries worked example, and a brief link to template-generator tools
- [connector-sdk-outbound.md](references/connector-sdk-outbound.md) — read for a Path B outbound connector: `OutboundConnectorProvider` + `@Operation` (modern), `OutboundConnectorFunction` (legacy), `@Variable` / `@Header`, `ConnectorException`, Jakarta Validation
- [connector-sdk-inbound.md](references/connector-sdk-inbound.md) — read for a Path B inbound connector: `InboundConnectorExecutable`, three flavours, lifecycle, `correlateWithResult` / `CorrelationResult`
- [element-template-json.md](references/element-template-json.md) — read when writing or checking template JSON: top-level fields, property types, binding types, property features, template variants per BPMN attachment
- [element-template-generator.md](references/element-template-generator.md) — read when generating templates from Java: Maven plugin configuration, `@ElementTemplate` annotation, `generateHybridTemplates`, `versionHistoryEnabled`, `writeMetaInfFileGeneration`
- [version-notes-8-10.md](references/version-notes-8-10.md) — read when the project's row is 8.10: `steps` / `presets` for several operations in one template, secret syntax and filter changes
- [registration-and-hosting.md](references/registration-and-hosting.md) — read when deciding where the connector runs: SPI vs Spring Bean registration; SaaS / SM standalone / SM embedded / Hybrid hosting models
