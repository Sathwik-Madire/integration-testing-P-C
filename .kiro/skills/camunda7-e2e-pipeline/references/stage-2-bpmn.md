# Stage 2 detail: BPMN, DMN and forms (executable Camunda 7)

Check the `bpmn` gate and print a resolution receipt. No connector-matrix phase on Camunda 7. First run `python .claude/skills/camunda7-e2e-pipeline/scripts/choices_pending.py --graph <req-graph>`: exit 1 = stop, send the person to Studio; bind its USER, AGENT, SKIP lines ([3b] enforces them).

## Skills and flags

Required: `camunda7-bpmn`. Compute the flags first:
```
python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json effective-capability-flags
```
- `has.dmn` true: load `camunda7-dmn-forms` for the decisions (a Pega build loads the Pega converter skills for decisions instead; see `pega-camunda7-e2e-pipeline`); `has.camundaForms` or any user task: the same skill for the forms.
- `has.serviceWorkers` true (or any service step): load `camunda7-development` and settle per step (delegate, external task, Connect or mail; the person's choice wins, `agent` picks only Camunda 7 options) before the XML. Write each to `workerBindings[]` (`workerType` = bean, topic or `connectorId`; `connectorNodeId` for a connector node) and `stepBindings[]`; `connectorBindings[]` stays empty.
- Standards (`.claude/standards/`): `camunda7-bpmn.md`, `bpmn.md`, `camunda-artifacts.md`, `security-preflight.md`.

## Steps

1. Create a traceability table before XML: requirement id, source, BPMN element, lane or participant, variable, status. Open items stay open. Apply `.claude/standards/intake-and-prefill.md`: the start event follows the channel the sources name (an email source gets a timer start with the mail connector or mail delegate, not a manual start form), and every user-task form field is classified prefilled or person-entered, with the step that sets each prefilled variable in the table.
2. Model business phases first (decomposition rules of `camunda-bpmn`: merge micro-steps, collapsed embedded subprocess for a cohesive phase of four or more activities, Call Activity only for a reusable or independently owned process, parent overview within the size limit of `bpmn.md`, business labels only).
3. Author raw XML (semantics and `camunda:` execution only, no `bpmndi:`) at `projects/<slug>/backend/src/main/resources/processes/<processId>.bpmn` with DMN and forms beside it (`camunda7-bpmn`). Every executable process: `isExecutable="true"`, `camunda:historyTimeToLive`; every service task a delegate, topic, expression or connector; every user task an assignment and a form.
4. Steps Stage 4 builds are marked stubs (`camunda:property` `stub` = `true`) with an input/output contract in `camunda:inputOutput`; the backend plan makes each a class. Write the contract also to `projects/<slug>/docs/<slug>-activities-spec.md` (template `.claude/skills/camunda7-development/assets/activity-spec.template.md`).
5. DMN: `required` becomes a `bpmn:businessRuleTask` with `camunda:decisionRef` and a `.dmn` file; `candidate/blocking` has no BPMN element, a `pending-user-input` binding; `not-required` is an exclusive gateway with a JUEL condition; `blocked` is a user task.
6. Gate before presenting:
   ```
   python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph ... --bindings ... unbound-steps        (exit 0)
   node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs layout <file> --rebuild
   node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs validate <file>                       (exit 0)
   node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs lint <file>                           (exit 0, no ERROR)
   ```
   Report every WARN with owner and disposition; INFO lists stubs. Then `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical and High. Then run `python .claude/skills/camunda7-e2e-pipeline/scripts/graph_check.py --req-graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json --project projects/<slug> --phase code` and `python .claude/skills/camunda7-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>` (both mandatory; fix every error); say which checks ran. Never start a viewer server that does not end by itself (`--no-open`, explicit timeout); say when you could not look at the drawing.
   Run `python .claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py --project projects/<slug> --start-runtime` (`execution` block: `graph_schema.json`); exit 1 blocks `approve`, exit 3 (NOT RUN) is no pass.
7. Before registering, state the section 4 check of `.claude/standards/intake-and-prefill.md` (start channel per process with evidence, prefilled and editable field counts per user task, IST) and fix any start form that contradicts a named channel. Register with `engine.js new-version --project projects/<slug> --stage bpmn` and wait for approval. The engine saves EVERY process, DMN and form under `backend/src/main/resources/` into `projects/<slug>/versions/bpmn/vN/` with a `MANIFEST.json`; `approve` refuses if they changed afterwards (run `new-version` again); read an earlier version with `engine.js show --stage bpmn --version N`. Never hand-copy models into `versions/`. State the approval routing back to the person; routing the BRD leaves open is a Stage 1 question, not a guess.
