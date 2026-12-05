# Stage 2 detail: BPMN/DMN (two-phase connector resolution)

Apply `.claude/standards/intake-and-prefill.md` in this stage: the start event follows the channel the sources name (email: the email inbound connector, found with `camunda-connectors`, not a manual start form) and every user-task form field is classified prefilled or person-entered.

## Contents

- [Phase 1 — Connector Matrix Resolution (when has.integrationCandidates == true)](#phase-1--connector-matrix-resolution-when-hasintegrationcandidates--true)
- [Phase 2 — Skill Re-Resolution + BPMN Authoring](#phase-2--skill-re-resolution--bpmn-authoring)

Check the `bpmn` gate. Print separate Phase 1 and Phase 2 resolution receipts.

## Phase 1 — Connector Matrix Resolution (when `has.integrationCandidates == true`)

Skills loaded in Phase 1: `camunda-bpmn`, `camunda-development`.  
(`camunda-connectors`, `camunda-connectors-development` NOT yet loaded.)

Before binding anything run `phase1-pending`:
```
python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json phase1-pending
```
`AWAITING-CHOICE`, `CHOICES-INVALID` or `CHOICE-NOT-FOR-THIS-VERSION`: bind nothing, ask the person to choose under Connectors in Studio and end the turn. The recorded choice wins; `skip` gets no binding (no `alternativeTo`: a manual task, said in the review).

For each connector node in the req-graph:
  - Run the `camunda-development` decision matrix (Q1 → Q1-AI → Q2 → Q3 → Q4 → Q5).
  - Write external connector decisions to `connectorBindings[]` (ootb, custom-template, custom-java paths).
  - Write worker decisions to `workerBindings[]` (app-local-worker, job-worker paths).
  - Update `capabilityOverrides`:
    - ootb path → `has.ootbConnectors = true`
    - custom-template or custom-java → `has.customConnectors = true`
    - app-local-worker or job-worker → `has.serviceWorkers = true`

Run `phase1-pending` again: it must exit 0 before Phase 2.

## Phase 2 — Skill Re-Resolution + BPMN Authoring

Compute effective capability flags:
```
python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json effective-capability-flags
```

Re-resolve skills from effective (post-matrix) flags:
- `has.ootbConnectors=true`   → load `camunda-connectors`
- `has.customConnectors=true` → load `camunda-connectors-development`
- `has.serviceWorkers=true`   → load `camunda-job-workers` (plan only; implementation in Stage 4)
- `has.dmn=true`              → load `camunda-dmn` (a Pega build loads the Pega converter skills instead; see `pega-camunda8-e2e-pipeline`)
- `has.feelAuthoring=true`    → load `camunda-feel`
- `has.camundaForms=true`     → load `camunda-forms` (every editable field gets a validation rule or a recorded reason; `form_field_check.py` must be clean before review)
- `has.aiAgentSubprocess=true`→ load `camunda-ai-agents` + `camunda-agentic-ai-governance`

Before XML, create a traceability table: requirement ID → source → BPMN element → lane/participant → data/variable → status. OPEN items remain open.

Create the deployable BPMN directly as raw XML at `projects/<slug>/resources/<processId>.bpmn`: process semantics only (no diagram, no coordinates, no lanes or annotations; the lane/participant column above is traceability). Never put BPMN XML in a Markdown file or fenced code block, never use `.md` for a BPMN deliverable, and never place a process artifact outside the project directory.

Perform a decomposition pass before writing the XML:
- Combine technical micro-steps that implement one business outcome; do not create one task for every field lookup, UI action, API call, or validation statement.
- Keep the parent process as an overview. A cohesive single-parent phase with four or more activities becomes an embedded subprocess; internal elements remain in the same `.bpmn` semantic model.
- Use a Call Activity only when the child is genuinely reusable or independently owned/versioned. Create its separate `projects/<slug>/resources/<childProcessId>.bpmn` file and explicit input/output mappings.
- Keep the parent overview within the size limit of `.claude/standards/bpmn.md`; if exceeded, remodel phases, never shrink shapes or stretch.
- Use concise business labels: tasks verb + object, gateways questions, outcome flows answers. Keep protocol, connector, worker, optionality and implementation notes out of visible labels.

OOTB connector application:
  - Search the element-template catalog for the project's version before choosing a connector: `<cluster-version>` below is `templateEngineVersion` from the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`.
  - Use only a template version whose `engines.camunda` includes it (none declared: not used). A pinned `@version` skips c8ctl's check; [3e] fails it.
  - For each `connectorBindings[]` entry where `decision == "ootb"`:
    - `templateVersion`: the person's, else the one `c8ctl element-template info <templateId> --engine-version <cluster-version>` shows. Absent locally: `c8ctl element-template sync`.
    - Apply, always pinned: `c8ctl element-template apply -i <templateId>@<templateVersion> <bpmnElementId> <bpmn-file>`. For `source` `orkest`, `hub` or `marketplace` (any `decision`) pass the file `BRD/<slug>/organization/connectors/<templateId>.json` instead of the id.
    - After apply: `zeebe:modelerTemplateVersion` must equal `templateVersion` (ERROR if not); keep the icon `apply` writes, never hand-type an `io.camunda:` type ([3c]); record `modelerTemplateVersion` in `connectorBindings[]`.

Custom template application (when `has.customConnectors=true`):
  - For each `connectorBindings[]` entry where `decision == "custom-template"`:
    - Verify template is registered in Camunda environment.
    - Apply template; record `templateVersion`, `modelerTemplateVersion`, `sdkVersion`.

Worker-backed service tasks:
  - For each `workerBindings[]` entry:
    - Author `bpmn:serviceTask` with `zeebe:taskDefinition type == workerType`.
    - Add `stepBindings[]` entry with `status="bound"`.
    - No connector template applied — worker implemented in Stage 4.

DMN decisions:
  - `required`           → `bpmn:businessRuleTask` + `.dmn` file + the pinned dmnlint of .claude/skills/camunda-bpmn/scripts/lint (zero issues required).
  - `candidate/blocking` → NO BPMN element; `stepBindings[status="pending-user-input"]`.
  - `candidate/info`     → NO BPMN element; `stepBindings[status="pending-user-input"]` + WARNING.
  - `not-required`       → XOR gateway + FEEL expression.
  - `blocked`            → `bpmn:userTask`.

AI governance (when the effective `has.aiAgentSubprocess=true`, which is the person's agentic choice from generation state):
  - Load `camunda-ai-agents` and `camunda-agentic-ai-governance`. Two or more tools: AI Agent sub-process; one or none: AI Agent task ([9d]). Apply the AI Agent template whose `templateId` and `jobType` are the project's `agentTemplate` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (graph_check [9c] enforces it). Configure the AI Agent connector with the provider, model, secret name and base URL from `agentic` in generation state, as `camunda-ai-agents` says (secret `{{secrets.<secretName>}}`, never a key).
  - Build the provider failover chain from `agentic.providers[]` (bindings `llm`: providers, `exhaustedWait`, `maxWaitCycles`) as `camunda-ai-agents` references/provider-fallback.md says: one agent sub-process per provider, the alert and timed wait when all are spent, never an end event for a model failure. The alert target comes from the requirements; if none is named, record an open question and an assumption. `graph_check.py` Check [9b] verifies it.
  - When the choice is `no`, model no AI agent subprocess even if a requirement mentions an LLM: record it as an assumption.
  - Set the connector fields and headers of `camunda-ai-agents` references/governance-fields.md on every agent host.

Governance (every Camunda process, agentic or not): the governance rules are checked by script, not by hand.
  - Set the process properties the rules read (`zeebe:properties`: `process_version`, `sla_duration`, `incident_notification_target`, `primary_region`, `failover_region`, `tenantId`, `productLine`, `region`, `owner_team`); take values from the requirements, and record an explicit assumption and an open question for any the requirements do not give. Give every service task an error boundary, a timer boundary and the retry, owner and idempotency headers the rules name.
  - Run `python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project projects/<slug>`. It writes `projects/<slug>/<slug>-governance-report.json` (never write that file yourself). Resolve each finding with the `camunda-agentic-ai-governance` skill (it explains every rule and fix) and run the script again until no Critical or High finding remains.
  - The rules are the bpmnlint plugin `bpmnlint-plugin-orkest` (`.claude/skills/camunda-bpmn/scripts/lint`; `npm install` there once). `graph_check.py` Check [9] runs the same plugin again and refuses a missing, hand-written, stale or differing report — NOT re-executed by the skill in Stage 8. Project values: `.claude/skills/camunda-agentic-ai-governance/scripts/governance-config.json`; the rule table and the Desktop Modeler steps: `docs/bpmn-linting.md`.

BPMN submission gate:
```
python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json unbound-steps
```
→ All steps must be `"bound"` or `"pending-user-input"`, AND no open-question node may have `severity=blocking` with `resolutionStatus=unresolved` — `unbound-steps` exits 1 in that case regardless of step-binding status. An unresolved blocking question always stops Stage 2 approval; resolve it in `openQuestionResolutions[]` (or upstream in the graph) before re-running the gate. BPMN submitted for approval only when this exits 0.

Pega handover (engine `pega-camunda8` only; any other project skips this): the mapping matrix is an output of this stage. It has no stage and no approval of its own: the person approves it with the BPMN, and it stays beside the process design afterwards. The BPMN is the design of what each Pega item became, so the matrix is written here, not later.
  - Rows as data: `projects/<slug>/requirements/<slug>-pega-mapping.json`, the same file, schema (`.claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_mapping_schema.json`) and rows as Camunda 7 (`.claude/skills/pega-camunda7-e2e-pipeline/references/stage-mapping.md`, "The mapping matrix"): one row for every Pega workflow, step and conditioned edge of the graph (`graph_query.py`, never the raw export), each `mapped`, `deviation` with its `reason`, or `unsupported` with its `reason`. A `mapped` or `deviation` row names the Camunda 8 element in `bpmnElementId` and the Camunda 8 construct in `c7Construct` (the field's name is historical; for this engine it holds the Camunda 8 construct, for example `userTask (zeebe user task)`). Leave out `testId`: it is added in Stage 8 only from an executed, passing test.
  - Trace the Pega ids in the traceability table you write before the XML (Pega id, then requirement, BPMN element, status), and put each `pegaId` in that element's `bpmn:documentation`; a row whose element does not name its `pegaId` fails the coverage check.
  - Rows as a document: `projects/<slug>/docs/<slug>-pega-mapping-matrix.md`, in plain words for a business reader (what each Pega workflow, step and condition became in the Camunda process, what differs and why, what was not carried over and why, the counts). Write it once under exactly this name, from the same rows, and rewrite it whenever the BPMN or the rows change. Never register it with `engine.js new-version` and never give it a version suffix: Studio shows it under Process design as "Mapping matrix (Pega to Camunda)".
  - Case stages: also write `projects/<slug>/requirements/<slug>-case-stages.json` from the graph's case-type stages (`graph_query.py`/`pega_graph.py`): ordered `name`, `alternate`, `steps`, covered BPMN element ids; read by the Stage 7 chevrons.
  - Before presenting, run `python .claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py --project projects/<slug> --target camunda8 --phase code` and fix every ERROR until it exits 0. Warnings for rows without a `testId` are expected at this stage. A Pega row the Camunda design cannot express is `unsupported` with its reason, never dropped. Stage 8 runs the same check again as `graph_check.py` check [11].

Before presenting:
- Pega handover only: the pega-coverage check above exits 0 and the matrix document matches the rows.
- Draw every model, again after each change: `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs <file>` (collapse phases with `--collapse <ids>`; `camunda-bpmn` references/layout-rules.md).
- Run `python .claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>`; zero errors are required (readability codes, Critical and High governance findings, lint, layout audit). Medium and Low findings print as WARN: report them.
- Security preflight: apply the Stage 2 rows of `.claude/standards/security-preflight.md`, then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical or High finding it prints before asking for approval. The AI-agent and governance rules are applied here and in no later stage.
- While authoring, check one file with `node .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs <file>` and `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file>`.
- Verify every gateway branch, loop, multi-instance path and end state.

- Run the executable `testScenarios[]` (`execution` block: `graph_schema.json`): `python .claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py --project projects/<slug> --start-runtime`. Exit 1 blocks `approve`; exit 3 (NOT RUN) is never a pass: tell the person.

Register the stage with `engine.js new-version --project projects/<slug> --stage bpmn` and wait for approval. The engine saves EVERY model file under `resources/` (all processes, DMN, forms) into `projects/<slug>/versions/bpmn/vN/` with a `MANIFEST.json`, so the files of an earlier version are never lost; `resources/` stays the version-free working copy. It rejects Markdown, fenced XML, wrong extensions, and BPMN files outside `projects/<slug>/resources/`. `approve` refuses if the live files changed after the version was saved: run `new-version` again. Never copy model files into `versions/` by hand. To see an earlier version: `engine.js show --project projects/<slug> --stage bpmn --version N`.
