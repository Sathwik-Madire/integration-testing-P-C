---
name: c7-forms-migration
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and Node.js.
description: |
  Migrates Camunda 7 forms to Camunda 8 with convert_forms.py (formData to .form, relink, embedded HTML). Use when user tasks carry a C7 form (form-* findings, formBindings pending). Not for new forms (use camunda-forms) or other BPMN changes (use c7-bpmn-conversion).
argument-hint: "<slug dir>"
---

# C7 forms to C8 forms

Goal: every user task and start event form is either a deployed `.form` linked by `zeebe:formDefinition`, an external reference, or an explicit "no form", each backed by a recorded decision. Generated forms are a reviewed first draft, never auto-accepted.

`<P>` = slug directory. `<BND>` = `<P>/migration/<slug>-migration-bindings.json`.
CLI: `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project <P> {generate,link,status}` (see `--help`).
Inputs: the inventory (form nodes) and `<BND>`; for linking, the converted `<P>/resources/*.bpmn`. Outputs: `<P>/resources/*.form`, `formBindings[]` in `<BND>`, `zeebe:formDefinition` in the BPMN.

## Exit codes
- `generate`, `status`: exit 0 on success; a missing inventory or bindings file exits 1 with `ERROR: inventory not found` (run c7-assessment first). Read the last line, `N form binding(s); M need a decision or acceptance.`
- `link`: exit 1 when some binding is still `pending` or not `accepted`; the accepted ones are linked anyway. Exit 0 = every binding linked or `no-form`.
- `generate` never overwrites an existing `.form` in `resources/` (your edits survive a rerun). To refresh a generated form after a C7 change, delete that one `.form` first.

## Steps
1. Generate: `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project <P> generate`.
   - Writes `resources/c7-generated-<process>-<element>.form` for generated forms, copies referenced C7 `.form` files, and adds one `formBindings[]` entry per user task or start event with `accepted: false`.
   - Prints one row per binding (surface, decision such as `generated`, `relinked`, `pending`, `no-form`) and the count line.
   - Done when the count line appears.
2. Decide each `pending` binding with the user, one question per group (decision table). Edit the binding in `<BND>` with a JSON parser:
   - `decision: "external"` plus `externalReference`, or `decision: "rebuilt"` plus `formId` = the id of the new `.form` you wrote into `resources/` (`link` treats any decision other than `external`, `no-form` or `pending` as a formId link);
   - set `accepted: true` only after the user confirmed.
3. Review each generated form with the user: field types, required/min/max, enum values, defaults. A field with `description: "Review: ..."` carries C7 semantics a C8 form cannot express (custom validators, JUEL defaults, business key): fix it or record `accepted-risk`, then set that binding's `accepted: true`.
4. Link: `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project <P> link`.
   - Prints `Linked forms in N BPMN file(s).` and writes `<zeebe:formDefinition formId="..." bindingType="deployment"/>` or `<zeebe:formDefinition externalReference="..."/>`.
   - Exit 1 = undecided or unaccepted bindings remain: go back to step 2 or 3 and repeat step 4.
5. Status: `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project <P> status`. Done when it prints `0 need a decision or acceptance`.
6. Gate: `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` (exit 1 = errors). Lint (`--lint`) warns `must have one extension element of type <zeebe:FormDefinition>` for a user task until its form is linked.

## Decision table (user decides)
| C7 surface | Options | Default |
|---|---|---|
| generated (`camunda:formData`) | generate `.form`, review, accept | generate |
| Camunda Form (`formRef` / `camunda-forms:` key) | relink the copied `.form` (JUEL inside = TASK) | relink |
| embedded HTML (`embedded:app:...`) | `rebuilt`: a new `.form` reproducing the data contract (the `cam-variable-name` fields in `c7-source`), never the UI or JavaScript; or `external` (`externalReference` = URL of the app) | none: BLOCKER until decided |
| external / app key | `external` with `externalReference` | external |
| expression key (`${...}`) | decide per value, usually `external` | none (TASK) |
| no form | `no-form` (Tasklist shows variables) | no-form |

Field mapping done by the generator (`component_for` in `scripts/convert_forms.py`): string to textfield; long/integer to number (0 decimals); double to number; boolean to checkbox; date to datetime (date); enum to select; required/minlength/maxlength/min/max/readonly to `validate`/`readonly`; JUEL defaults are dropped and flagged.

## Worked example
C7 `formField id="amount" type="long"` with constraints `required`, `min 100`, `max 5000` becomes `{"key":"amount","type":"number","decimalDigits":0,"validate":{"required":true,"min":100,"max":5000}}`. An enum field with three values becomes a `select` with three `values` and its default.
A user task with `formKey="embedded:app:forms/approve.html"` stays `pending`, a BLOCKER, until the user picks `rebuilt` or `external`; with `external` the BPMN gets `<zeebe:formDefinition externalReference="<url the user gives>"/>`.

## Done when
- `convert_forms.py --project <P> status` prints `0 need a decision or acceptance`, and `link` exits 0.
- Every `.form` linked in the BPMN exists in `resources/`; every embedded or expression key has a user decision recorded.
- `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` shows no new error.
- Fields flagged `Review:` have a verdict (fixed, or `accepted-risk` by the user).
