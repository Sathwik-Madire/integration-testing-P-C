---
name: pega-questionnaire-to-surveyjs
description: Converts Pega questionnaires and forms - Pega Survey question pages (Rule-PegaQ-QuestionGroup/Question/QuestionCollection), Constellation views (Rule-UI-View) and legacy sections (Rule-HTML-Section) shown by flow actions - into SurveyJS JSON rendered in React, and wires each form to a Camunda 7 or Camunda 8 user task. Use for any Pega form, screen, question page or questionnaire migration. Always SurveyJS, never Camunda Forms.
license: Proprietary
compatibility: Python 3.9+. Reads XML from .claude/skills/orkest-core/scripts/pega_zip_parser.py; uses .claude/skills/pega-ui-foundation/scripts. React app needs survey-core + survey-react-ui (v2).
metadata:
  version: "1.0.0"
---

# Pega questionnaires / forms -> SurveyJS (React) + Camunda user tasks

## Run
```bash
python .claude/skills/pega-questionnaire-to-surveyjs/scripts/convert_questionnaires.py <xml_out> <out> --camunda 7|8|both [--all-views]
```
(or the whole pipeline: `.claude/skills/pega-ui-foundation/scripts/run_ui_migration.py`). Prints forms / fields / bound tasks / issue counts.

## Output (`<out>/questionnaires/`)
| File | Use |
|---|---|
| `surveys/<FormId>.json` | SurveyJS model. Question `name` = Pega property path (`Address.Street` for embedded pages) |
| `forms.json` | per form: source rule, every field with Pega control -> SurveyJS type, `verified` flag |
| `bindings.json` | form <-> flow action <-> assignment shape <-> candidate group / assignee, post-submit activity, SLA |
| `camunda7/`, `camunda8/` | `user-tasks.fragment.xml` (paste into the real process) + one deployable demo `.bpmn` per form |
| `react/` | `QuestionnaireForm.jsx`, `TaskFormPage.jsx`, `camundaClient.js` (C7+C8), `surveyRuntime.js`, `forms/index.js` |
| `pegaq_discovery.json` | Pega Survey properties seen vs understood - extend the alias table with the not-understood ones |
| `issues.json` | unmapped controls, untranslated conditions, missing choices, hard-coded operators |

## How forms are found
1. **Constellation** `Rule-UI-View` with template `DefaultForm` (all templates with `--all-views`), and any view named like a question page. Exact JSON metadata -> verified.
2. **Pega Survey**: each `Rule-PegaQ-QuestionGroup` (question page) -> one SurveyJS page; a flow walking several question pages -> one multi-page survey. **Property names are alias-based (no real export seen)** - check `pegaq_discovery.json` on the first real export.
3. **Legacy** `Rule-HTML-Section` used by a flow action: LABEL/FIELD cells, `pyFormat` control, required/read-only/visible-when, repeating grids (`pyPageListProperty`) -> `matrixdynamic`.

Mapping table: `scripts/control_map.json` (data, not code - add a row for a new control). Details: `references/control-mapping.md`.

## Wire into the app
```jsx
import { createCamundaClient } from './react/camundaClient';
import TaskFormPage from './react/TaskFormPage';
const camunda = createCamundaClient({ version: 8, baseUrl: '/camunda' });   // or { version: 7, baseUrl: '/engine-rest' }
<TaskFormPage camunda={camunda} taskId={id} userId={me} onDone={...} />      // reads form key -> renders -> completes task
```
Camunda specifics (form key, candidate groups, completion payload): `references/camunda-wiring.md`.

## Rules
- Never Camunda Forms / form-js / `formId`; the form key is always `surveyjs:<FormId>`.
- Do not hand-write questions or choice lists - re-run the script after extending `control_map.json` or the alias table.
- `issues.json` **error** = field not converted (shown as read-only placeholder with `[UNMAPPED ...]`); report each.
- A **defect** `hard-coded-operator` means Pega routes work to one named person: model it as a group or the case creator.

## Design principle and exit codes (mandatory - read before running or editing)
If something cannot be mapped with certainty the converter **stops or flags it**; it never guesses silently and never
invents business logic, API contracts, configuration or dependencies. Every flag names the **rule**, the **field/method**
and the **exact reason** (`issues.json`, `REVIEW_REQUIRED.md`, `MIGRATION_REPORT.md`).

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | converted; nothing to review | written |
| 1 | conversion error, unsupported rule type, unrecognised Pega structure | not written unless `--allow-review` |
| 2 | human review required | not written unless `--allow-review` |
| 3 | nothing to convert (empty/placeholder rules, or none of this feature) | none |

`--allow-review` writes the files for inspection but never changes the exit code (a reviewed run is still 1 or 2).
Severity -> exit: `error` 1, `defect`/`warning` 2, `info` none. Never treat exit 2 as success: report each flag to the user.
Full catalogue of every flag and how to resolve it: `.claude/skills/pega-ui-foundation/references/review-flags.md`.

Never guessed here (flag -> exit): unknown control (`unmapped-control` -> 1, placeholder only); documentation-only control mapping
(`control-mapping-unverified` -> 2); Pega Survey property names (`pegaq-unverified` -> 2); untranslatable conditions
(`condition-not-translated` -> 2, the condition is NOT applied); missing choices; data-page endpoints (`datapage-endpoint-assumed` -> 2);
named-person routing (`hard-coded-operator` -> 2, task left unassigned); unreadable routing (`assignment-unresolved` -> 2).

## Camunda 7 vs Camunda 8 - what differs for forms (apply the column that matches the target)
The SurveyJS JSON and the React form are identical. Only the user task and the task API differ.

| | Camunda 7 | Camunda 8 |
|---|---|---|
| Form reference | `camunda:formKey="surveyjs:<FormId>"` | `<zeebe:userTask/>` + `<zeebe:formDefinition externalReference="surveyjs:<FormId>"/>` |
| Work queue | `camunda:candidateGroups="maker-hsbc"` | `<zeebe:assignmentDefinition candidateGroups="maker-hsbc"/>` |
| Route to case creator | `camunda:assignee="${pxCreateOperator}"` | `<zeebe:assignmentDefinition assignee="=pxCreateOperator"/>` |
| List tasks | `GET /engine-rest/task?candidateGroups=..` | `POST /v2/user-tasks/search` |
| Task form field | `task.formKey` | `task.externalFormReference` |
| Complete | `POST /task/{id}/complete` with typed variables | `POST /v2/user-tasks/{key}/completion` with plain JSON |
| Gateway condition outside the form | JUEL `${ValidationOutcome == 'Valid'}` | FEEL `=ValidationOutcome = "Valid"` |

Rules for the implementing agent:
- Pass `--camunda 7` or `--camunda 8` (ask the user; see `.claude/skills/pega-ui-foundation/references/camunda-7-vs-8.md` section 1). `both` writes `camunda7/` and `camunda8/` side by side - use only the one that matches the engine.
- Never put `camunda:` attributes in a Camunda 8 file or `zeebe:` elements in a Camunda 7 file.
- Use `createCamundaClient({ version: 7|8, ... })`; do not hand-write REST calls in the React components.
- Translate any gateway condition with `pegaxml.translate()` (returns `juel` and `feel`), never by hand.
- Written next to the output: `questionnaires/CAMUNDA_NOTES.md`.

## Checklist
- [ ] every `error` in `issues.json` resolved or reported
- [ ] `pegaq_discovery.json` reviewed (only when PegaQ rules exist)
- [ ] each bound user task uses the generated fragment for the chosen Camunda version
- [ ] data pages referenced by `choicesByUrl` / table descriptions have an endpoint (`/api/datapages/D_...`, see reports skill)
