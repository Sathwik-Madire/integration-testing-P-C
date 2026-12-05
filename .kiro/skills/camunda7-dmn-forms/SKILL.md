---
name: camunda7-dmn-forms
description: Authors Camunda 7 DMN decision tables and user-task forms (.form, formRef), wired to business rule and user tasks. Use when a Camunda 7 process needs a decision table or form, or shows form not found. Not for BPMN (use camunda7-bpmn) or Camunda 8 (camunda-dmn, camunda-forms).
license: Proprietary
compatibility: Requires Node.js 18 or newer for the camunda-tool CLI; DMN files are checked by reading and by the process tests, not by the CLI.
---

# Camunda 7 DMN and forms

Build the decision tables and forms a Camunda 7 process references. `camunda7-bpmn` owns the process; this skill owns the files beside it. Placement: `projects/SLUG/backend/src/main/resources/dmn/` and `forms/` (`.claude/standards/camunda7-bpmn.md`). Mechanics and full XML or JSON: [references/forms-and-dmn.md](references/forms-and-dmn.md).

## Inputs and outputs

- Reads: the plan's decisions (form mechanism, hit policies), `graph_query.py ... decisions` and `steps`, the variable list.
- Writes: `.dmn` files (start from `.claude/skills/camunda7-dmn-forms/assets/decision.template.dmn`) and `.form` files (start from `.claude/skills/camunda7-dmn-forms/assets/form.template.form`).

## Steps

1. Take the form mechanism from the plan: Camunda Forms (`.form`, `camunda:formRef` with `formRefBinding="latest"`, preferred on 7.15 or newer), generated form data (`camunda:formData`), or an embedded or external form key. If the plan is silent it is an open question, not a default.
2. Every user task gets assignment and a form. A form whose fields the BRD does not state is a form stub: a proposed `formRef`, `formStub` property, and an entry in the activities spec; never invented fields.
3. A form field `key` equals a process variable name. A `.form` carries `executionPlatform` set to `Camunda Platform` (never `Camunda Cloud`) and `executionPlatformVersion` set to the project's engine version. Every editable field gets a validation rule or a recorded reason; whatever a form validates is validated again in the backend.
4. DMN: one `decision` per table with its own `camunda:historyTimeToLive`, the DMN namespaces of the template, FEEL in cells (XML-escape `<` and `>`), a hit policy the plan chose (propose, do not decide, `FIRST`, `PRIORITY` and `COLLECT` aggregations), and a catch-all rule or a documented no-match outcome that the calling process routes to review, never to approval.
5. Wire the business rule task: `camunda:decisionRef` equal to the `decision id`, `camunda:mapDecisionResult` and `camunda:resultVariable` (never the reserved name `decisionResult`). The decision input names equal process variable names.
6. Check by reading and by the tests: `camunda-tool.mjs` does not lay out or lint DMN. Run `camunda7-bpmn` `validate` and `lint` on the process that references them (dangling `decisionRef` and missing forms are reported), then `camunda7-process-test` writes one test per table.

## Decision table

| Situation | Use |
|---|---|
| Rules the business changes, many conditions | DMN table, `UNIQUE` unless the plan says otherwise |
| One boolean condition | exclusive gateway with a JUEL condition, no DMN |
| Rule body not in the graph | no table: `pending-user-input` binding and a question |
| User supplies a few fields | Camunda Form `.form` |
| Existing generated-form or HTML convention in the repo | keep it, say so in one line |

## Done when

- Every `decisionRef` and `formRef` resolves to a file in the project; every `.dmn` decision has `camunda:historyTimeToLive`.
- No FEEL in BPMN attributes and no JUEL in DMN cells; no `zeebe` or `Camunda Cloud` in a form.
- Every table has a default or no-match outcome and a decision-level test is planned for it.
