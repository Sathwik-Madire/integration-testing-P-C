# Stage 2 detail: BPMN/DMN/DRL (two-phase integration resolution)

#### Phase 1 - Integration Matrix Resolution (when `has.integrationCandidates == true`)

Phase 1 loads `kogito-bpmn`, `kogito-expressions`, `kogito-development` only.

Choices: `python .claude/skills/kogito-e2e-pipeline/scripts/choices_pending.py --graph <req-graph>` (exit 1: stop, send the person to Studio). Bind the person's choice (`kogito-bean` default, `kogito-rest-client`, `kogito-rest-work-item`, `kogito-work-item-handler`, `kogito-messaging`); `agent` picks only among these ([3b] enforces).

For each integration node in the req-graph:
  - Run the `kogito-development` decision matrix.
  - Write each decision to `integrationBindings[]`: the Java class and operation (bean), the handler task name (work item handler), or the REST client / REST work item / messaging path, plus the BPMN element it serves.
  - Write DMN or rule-unit decisions to `decisionBindings[]` (model or rule unit and its BPMN task).
  - Update `capabilityOverrides`:
    - bean path → `has.serviceBeans = true`
    - work item handler path → `has.workItemHandlers = true`
    - DMN → `has.dmn = true`; DRL rule unit → `has.ruleUnits = true`
    - signal or message waits → `has.signals` / `has.messaging = true`

Verify Phase 1 complete:
```
python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json phase1-pending
```
→ Must exit 0 (no unresolved integration nodes) before proceeding to Phase 2.

#### Phase 2 - Skill Re-Resolution + BPMN Authoring

Compute effective capability flags:
```
python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json effective-capability-flags
```

Re-resolve skills from effective (post-matrix) flags, per the manifest's `phase2-conditional` list:
- `has.serviceBeans` or `has.workItemHandlers` → `kogito-service-tasks` (plan only; implementation in Stage 4)
- `has.dmn` or `has.ruleUnits` → `kogito-decisions`
- `has.userTasks` → `kogito-user-tasks`
- `has.signals` or `has.messaging` → `kogito-eventing`

Load runtime references only for the recorded runtime. Verify any attribute, artifact or property you are unsure of with `kogito-docs`.

Before XML, create a traceability table: requirement ID → source → BPMN element → data/variable → status. OPEN items remain open.

Create the executable models directly as raw files under `projects/<slug>/backend/src/main/resources/`, following `.claude/standards/kogito-artifacts.md` for paths and names:
- BPMN at `<package path>/<processId>.bpmn`; DMN and DRL beside it. Never put XML in a Markdown file or fenced code block, never use `.md` for a deliverable, never write a process artifact outside the project directory, and never write a `zeebe:*` extension or a FEEL expression (`.claude/standards/kogito-bpmn.md`).
- Create nothing else under `backend/` in this stage.

Perform a decomposition pass before assigning BPMN DI:
- Combine technical micro-steps that implement one business outcome; do not create one task for every field lookup, UI action or validation statement.
- Keep the parent process as an overview. A cohesive single-parent phase with four or more activities becomes an embedded subprocess; internal elements remain in the same `.bpmn` file.
- Use a call activity only when the child is genuinely reusable or independently owned; give it its own file and `id`.
- Keep no more than eight activities and fourteen total flow nodes in a parent overview. If the limit is exceeded, remodel phases rather than shrinking shapes.
- Use concise business labels: tasks use verb + object, gateways use questions, outcome flows use answers. Keep class names, handlers and implementation notes out of visible labels.
- Do not model what Kogito does not run (`.claude/standards/kogito-bpmn.md`, "Supported elements").

Bean and handler-backed service tasks:
  - For each `integrationBindings[]` entry author the `bpmn2:serviceTask` (or custom task) exactly as the binding names it, and add a `stepBindings[]` entry with `status="bound"`.
  - No Java is written in this stage; beans and handlers are implemented in Stage 4.

Decisions:
  - `required`           → `bpmn2:businessRuleTask` + DMN model or DRL rule unit, recorded in `decisionBindings[]`.
  - `candidate/blocking` → NO BPMN element; `stepBindings[status="pending-user-input"]`.
  - `candidate/info`     → NO BPMN element; `stepBindings[status="pending-user-input"]` + WARNING.
  - `not-required`       → exclusive gateway with Java conditions.
  - `blocked`            → `bpmn2:userTask`.

User task node ids are unique across the whole project (prefix with the process id), per the `kogito-bpmn` standard.

BPMN submission gate:
```
python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json unbound-steps
```
→ All steps must be `"bound"` or `"pending-user-input"`, AND no open-question node may have `severity=blocking` with `resolutionStatus=unresolved`; `unbound-steps` exits 1 in that case regardless of step-binding status. An unresolved blocking question always stops Stage 2 approval; resolve it in `openQuestionResolutions[]` (or upstream in the graph) before re-running the gate. Models are submitted for approval only when this exits 0.

Before presenting:
- Run `python .claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py --project projects/<slug>`; zero errors are required. It runs the structural checker of `kogito-bpmn` (`python .claude/skills/kogito-bpmn/scripts/check-bpmn.py <file>` shows one file's findings) and the Java-side checks. Do not run `--build` or Maven yet: there is no `pom.xml`.
- Security preflight: apply the Stage 2 rows of `.claude/standards/security-preflight.md` (Kogito reading: `kogito-implementation.md`, Security), then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical or High finding it prints before asking for approval. The AI-agent and governance rules are applied here and in no later stage.
- Verify complete BPMN DI, executable semantics, and every gateway branch, loop and end state.
- Review each scenario (sequence flow and gateway outcome) against its requirement; they become `testScenarios[]` in Stage 4.

Register the stage with `engine.js new-version --project projects/<slug> --stage bpmn` and wait for approval. The engine saves every BPMN, DMN, DRL and work item file under `projects/<slug>/backend/src/main/resources/` into `projects/<slug>/versions/bpmn/vN/` with a `MANIFEST.json` (the live files stay version-free), and `approve` refuses if they changed afterwards: run `new-version` again. To see an earlier version: `engine.js show --stage bpmn --version N`. Review with the quality gate for Markdown, fenced XML, wrong extensions, files without the `drools` namespace, and files outside that folder.
