---
name: camunda-bpmn
license: Proprietary
compatibility: Requires Node.js (layout, audit and lint tools) and Python (quality gate); c8ctl for element templates.
description: |
  Creates, edits and validates Camunda 8 BPMN 2.0 (Zeebe extensions), draws the diagram and runs lint, layout audit and quality gate. Use when creating or modifying a BPMN process or validating BPMN XML. Not for FEEL expressions (use camunda-feel) or Camunda 7 conversions (use c7-bpmn-conversion).
---

# Camunda BPMN Modeling

Create and edit executable BPMN 2.0 processes for Camunda 8 with valid Zeebe extensions. A new model is built only through `/build-camunda-e2e` (this skill is its BPMN step); outside the pipeline, use this skill to verify or review an existing BPMN.

## Prerequisites

- Target version: the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. Use the **Camunda 8.10 modeling additions** only when the project's version row is 8.10 or later; older engines reject them.
- `modeler:executionPlatformVersion` equals the project's `templateEngineVersion` (same row), never another value: `c8ctl element-template apply` picks templates compatible with it, so a newer value can attach templates the runtime does not have. `bpmn_quality_gate.py` fails `PLATFORM_VERSION` on a mismatch and skips the check when the project's generation state has no version. A skeleton value written as a placeholder must be replaced ([references/canonical-style.md](references/canonical-style.md)).
- Node.js for the layout, audit and lint tools (`npm install` once in `scripts/lint`), Python for the quality gate, c8ctl (`camunda-c8ctl`) for element templates.

## Hand-offs

- **camunda-feel** (expressions in conditions, mappings, timers), **camunda-dmn** (the decision behind a business rule task), **camunda-forms** (form schemas for user tasks)
- **camunda-connectors** (apply a connector template), **camunda-development** (connector vs worker decision), **camunda-job-workers** (handler code for a `zeebe:taskDefinition type`), **camunda-connectors-development** (custom connector)
- **camunda-ai-agents** (ad-hoc sub-process hosting an AI agent), **camunda-agentic-ai-governance** (`GOV-` findings)
- **camunda-process-test** (embedded-engine tests), **camunda-process-mgmt** (deploy and run)
- [references/migration-mode.md](references/migration-mode.md): read when editing a model converted from Camunda 7 (`/migrate-c7-to-c8`); its rules replace the design-time rules of this skill

## Instructions

### Deliverable contract

- Write executable process models as raw XML files named `<processId>.bpmn` under `<project>/resources/`.
- Never return a Markdown file, Markdown code fence, `.txt` surrogate, or prose document as the BPMN deliverable.
- Keep review/history copies as `.bpmn`; explanatory notes may be Markdown but are separate artifacts and never replace the model.
- A BPMN file is not ready merely because it parses: it must pass every step of **Validate** below.

### Model business phases before XML

Build an overview model first. Map requirements to business outcomes, not to every implementation action.

- Merge technical micro-steps that share one business outcome. Field retrieval, validation, mapping, persistence, connector invocation, and UI entry are not automatically separate visible tasks.
- Use an embedded subprocess for a cohesive phase that belongs only to this parent and contains four or more activities. The internal flow remains in the same `.bpmn` file; the layout tool draws it collapsed (`--collapse`).
- Use a Call Activity only for a separately deployable process that is reused by another parent or is independently owned/versioned. It requires its own `.bpmn` file and explicit Zeebe input/output mappings.
- Keep a parent overview within eight activities and fourteen total flow nodes. If it exceeds those limits, remodel cohesive phases; never solve density by shrinking shapes, fonts, or spacing.
- Visible labels describe business intent. Do not append `(REST)`, `(API)`, `(Connector)`, `(Worker)`, `(Optional)`, or similar implementation annotations. Put those details in element configuration, documentation, and traceability bindings.

### XML Structure

When writing a BPMN file from scratch, follow the canonical bpmn-js style — single-line `<bpmn:definitions>`, two-space indent, no blank lines between siblings, `<el />` self-closing form. Otherwise any round-trip through Camunda Modeler, Web Modeler, or `c8ctl element-template apply` reformats the file, breaking `Edit` matches and adding diff noise. Rules and a worked skeleton: [references/canonical-style.md](references/canonical-style.md).

The `zeebe` namespace, `isExecutable="true"`, and `modeler:executionPlatform="Camunda Cloud"` are mandatory — without them, Camunda won't recognize the process correctly.

**Write semantics only**: no `<bpmndi:BPMNDiagram>`, no coordinates. The layout tool draws the mandatory diagram ([references/layout-rules.md](references/layout-rules.md)). It does not draw pools, lanes, text annotations, groups or data objects, so do not model them. Zeebe deploys a DI-less BPMN happily, so a successful deploy proves nothing.

### Camunda 8.10 modeling additions

Only use these when the target cluster runs 8.10 or later; older engines reject the deployment. The full XML for each is in [references/zeebe-extensions.md](references/zeebe-extensions.md).

| Feature | XML | Where |
|---|---|---|
| Job priority | `<zeebe:jobPriorityDefinition priority="50" />` (int32 or FEEL) | Process (default for all jobs) or a job-based task (overrides) |
| Business ID propagation | `<zeebe:calledElement … businessId="=…" />` | Call activity. If absent, the child inherits the parent's ID |
| DMN version via FEEL | `bindingType="versionTag" versionTag="=decisionVersion"` | `zeebe:calledDecision` |
| Cancel listener | `<zeebe:executionListener eventType="cancel" type="…" />` | **Process element only** |
| beforeAll listener | `<zeebe:executionListener eventType="beforeAll" type="…" />` | Multi-instance activities only |
| Centralized secrets | `source="=camunda.secrets.API_TOKEN"` | Input mappings on job-creating elements |
| AI Agent v2 templates | `<zeebe:agentDefinition agentType="…" />` (written by the template) | See **camunda-ai-agents** |
| MCP start event | Template `io.camunda.mcp.start-message` | Message start event (see **camunda-ai-agents**) |

Process instance suspension/resumption, Business ID assignment and job priority updates are runtime operations, not modeling. See **camunda-process-mgmt**.

### Symbol Encoding

Always encode special characters in XML attribute values:
- `<` → `&lt;`, `>` → `&gt;`, `&` → `&amp;`, `"` → `&quot;`, `'` → `&apos;`

### Core Modeling Rules

**Start/End Events:**
- Every path starts with a Start Event (no incoming flows) and reaches an End Event (no outgoing flows)
- Use None start event for most processes; Message for external triggers; Timer for scheduled execution

**Tasks** — one atomic action per task:
- **User Task**: Human interaction. Include `<zeebe:userTask />` and an assignment. Add `<zeebe:formDefinition formId="X" />` only when a matching Camunda Form will be deployed. When React or another external UI renders the task, omit `formDefinition`. Do not use the deprecated job-worker variant.
- **Service Task**: Automated work. Requires `<zeebe:taskDefinition type="..." retries="3" />`. The type must exactly match worker registration (case-sensitive). When backed by an out-of-the-box connector, apply the template via **camunda-connectors** — don't hand-write the connector input mappings.
- **Script Task**: Inline FEEL expression. Uses `<zeebe:script expression="=..." resultVariable="..." />`.
- **Business Rule Task**: DMN evaluation. Uses `<zeebe:calledDecision decisionId="X" resultVariable="..." />`. `decisionId="X"` makes the corresponding `X.dmn` a required deliverable — author it via **camunda-dmn**.
- Name tasks with **verb + object** pattern: "Review invoice", "Send notification"

**Gateways:**
- **Exclusive (XOR)**: Exactly one path taken. Set `default` attribute for the fallback flow. Label condition flows.
- **Parallel (AND)**: All paths taken concurrently. Always use a matching join gateway to synchronize.
- **Inclusive (OR)**: One or more paths. Also requires a matching join.
- A parallel join closes only branches that all run; alternative branches merge through an exclusive gateway (lint `fake-join`, `orkest/join-deadlock`).

**Sequence Flows:**
- Conditions use FEEL expressions with `=` prefix:
  ```xml
  <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=amount &gt; 1000</bpmn:conditionExpression>
  ```

**FEEL Expressions in BPMN** — all FEEL must be prefixed with `=`:
- Gateway conditions: `=riskLevel = "HIGH"`
- Timer durations: static ISO 8601 values use `PT7H` or `P7D` without `=`; variable/computed durations use a FEEL expression such as `=duration("P7D")`
- Input/output mappings: `=customer.name`

Anything beyond a simple variable reference (function calls, operators, context literals, `for` / `every` / `some`) — validate via **camunda-feel** before committing.

**IDs**: Follow `.claude/standards/bpmn.md` prefixes and valid NCName rules, for example `Task_ReviewInvoice`, `Gateway_AmountExceedsLimit`, and `Flow_ToApproval`.

### Input/Output Mappings

Create local variables and control variable propagation:

```xml
<zeebe:ioMapping>
  <!-- Input: create local variable from parent scope -->
  <zeebe:input source="=customer.name" target="customerName" />
  <!-- Output: propagate local result to parent scope -->
  <zeebe:output source="=result.status" target="paymentStatus" />
</zeebe:ioMapping>
```

See [references/zeebe-extensions.md](references/zeebe-extensions.md) for detailed variable scoping, propagation rules, and examples.

### Working with Existing BPMN Files

BPMN files can be large. Follow these rules:
1. **Use Grep to find elements** — never read entire files unnecessarily
2. **Use Edit for modifications** — locate the exact section with Grep first, then make precise edits
3. **Read specific sections only** — use offset/limit when needed

### Hygiene

- Canonical bpmn-js style: [references/canonical-style.md](references/canonical-style.md).
- Unique, descriptive IDs; `<bpmn:incoming>` and `<bpmn:outgoing>` references on elements (the lint reads them).
- The filename equals the executable process ID; every called process sits beside its parent under `<project>/resources/`.

### Validate

A BPMN edit is not done until all of these pass. Run them in order after every generation, modification, refactor, or merge.

1. **Draw**: `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs <file>` (options and refusals: [references/layout-rules.md](references/layout-rules.md)).
2. **Lint**: `node .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs <file>` (JSON per finding: rule, category, elementId, message). It applies the repo `.bpmnlintrc` (bpmnlint recommended, camunda-compat of the project's recorded version, structural and governance rules of `bpmnlint-plugin-orkest`); exit 2 means it could not run, never read that as clean. Zero errors; fix each warning or name it in your final message ([references/bpmn-lint.md](references/bpmn-lint.md); before a deploy also [references/runtime-compatibility.md](references/runtime-compatibility.md)). A message starting `GOV-` is explained by **camunda-agentic-ai-governance**. A genuine false positive is suppressed explicitly in a project-level `.bpmnlintrc` and named, never silently ignored.
3. **Layout audit**: `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file>` exits 1 on any error and ends with `Result: N error(s), M warning(s)`. Zero errors.
4. **Quality gate**: `python .claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>` checks readability, decomposition (the overview limits are its `--max-overview-activities` and `--max-overview-elements` defaults) and the platform version, and runs lint and the layout audit. Fix every error; never override a limit to preserve a flattened model.
5. **Behaviour**: lint catches structure, not runtime behaviour (FEEL errors, missing workers). Prefer **camunda-process-test** (embedded engine); fall back to **camunda-process-mgmt** (deploy and run an instance).

## References

For detailed reference material, read from `references/`:
- [element-catalog.md](references/element-catalog.md) — complete BPMN element types with Camunda/Zeebe attributes (events, tasks, gateways, subprocesses)
- [zeebe-extensions.md](references/zeebe-extensions.md) — input/output mappings, variable scoping, task definitions, form definitions, secrets
- [layout-rules.md](references/layout-rules.md) — the layout tool and audit: commands, collapsed subprocesses, what to change when a finding remains
- [canonical-style.md](references/canonical-style.md) — canonical bpmn-js XML style: tag layout, attribute order, self-closing form, why hand-formatting drifts
- [bpmn-lint.md](references/bpmn-lint.md) — single-file vs directory lint workflow, output parsing, and recommended-rule fix mapping
- [runtime-compatibility.md](references/runtime-compatibility.md) — deployment-readiness compatibility linting workflow and fix categories
