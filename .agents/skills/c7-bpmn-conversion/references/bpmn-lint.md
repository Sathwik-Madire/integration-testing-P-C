# bpmnlint / dmnlint in the quality gate

Source of truth: `.claude\skills\c7-bpmn-conversion\scripts\migration_quality_gate.py`, function `run_lints` (read it, not this file, if they disagree).

## Run

```
python .claude\skills\c7-bpmn-conversion\scripts\migration_quality_gate.py --project <slug dir> --lint
```
Without `--lint` the gate runs only its own structural rules (e.g. `MESSAGE_SUBSCRIPTION`, `CONDITIONAL_FLOW`, `DMN_HIT_POLICY`) and no external linter. With `--lint` it additionally lints every `resources/*.bpmn` and `resources/*.dmn`.

## What runs

| Condition | BPMN | DMN |
|---|---|---|
| `npx` not on PATH | nothing runs; the gate adds `WARN LINT_SKIPPED  npx not found; bpmnlint/dmnlint not run` | same |
| `npx` and `c8ctl` on PATH | `c8ctl bpmn lint <file>` per file (preferred) | `node .claude/skills/camunda-bpmn/scripts/lint/node_modules/dmnlint/bin/dmnlint.js <files>` |
| `npx` present, no `c8ctl` | `node .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs <file>` (the pinned bpmnlint 12.0.0 and camunda-compat 2.63.0 of .claude/skills/camunda-bpmn/scripts/lint) | `node .claude/skills/camunda-bpmn/scripts/lint/node_modules/dmnlint/bin/dmnlint.js <files>` |

A non-zero exit from the linter becomes one `ERROR BPMNLINT` (or `DMNLINT`) issue per file, containing the last 2000 (BPMN) / 3000 (DMN) characters of output, so the gate then exits 1. Linter warnings alone do not fail the gate (they appear inside the message of an error, or not at all if the linter exits 0).

Repo configs:
- `.bpmnlintrc`: `{"extends": ["bpmnlint:recommended", "plugin:camunda-compat/camunda-cloud-8-9"], "rules": {"fake-join": "error"}}` plus `plugin:orkest/recommended` (the governance rules) and the zeebe moddle extension. The `camunda-compat/camunda-cloud-<x-y>` ruleset names the target; for another target change that one string (UNVERIFIED: which ruleset names exist for 8.8/8.10; list them, from inside `.claude/skills/camunda-bpmn/scripts/lint`, with `node -e "console.log(Object.keys(require('bpmnlint-plugin-camunda-compat').configs))"` before editing).
- `.dmnlintrc`: `{ "extends": "dmnlint:recommended" }`.
- `c8ctl bpmn lint` reads the `.bpmnlintrc` of its working directory but loads only bundled rulesets, so with the orkest plugin in the rc it stops with `unknown config`. The migration gate therefore runs `.claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs` with this folder's rc (node and `npm install` in `.claude/skills/camunda-bpmn/scripts/lint` needed).

## When npx is absent

1. Say so to the user: lint was NOT run, so the gate result covers only the structural rules.
2. Install Node.js (provides `npx`) only with the user's consent, or leave the lint step as an open item in `projects/<slug>/migration/<slug>-migration-bindings.json` (`openItems[]`, e.g. "bpmnlint not run: no npx").
3. Never report the models as lint-clean when `LINT_SKIPPED` appeared.

If `npx --yes` cannot download packages (offline), the same applies: record the failure text as an open item; do not suppress rules.

## Example (recorded run)

```
Start_RiskAssessment#name        error    Element is missing label/name         label-required
Gateway_ReviewLoan_Outcome#name  error    Element is missing label/name         label-required
Gateway_ReviewLoan_Outcome       warning  Element overlaps with other element   no-overlapping-elements
Gateway_MergeToDocuments         warning  Element overlaps with other element   no-overlapping-elements
Task_ReviewLoan#                 warning  Element of type <bpmn:UserTask> must have one extension element of type <zeebe:FormDefinition>
✖ 5 problems (2 errors, 3 warnings)
Migration quality gate: FAILED (1 error(s), 0 warning(s))
```
The structural gate was `PASSED (0 error(s), 0 warning(s))` before `--lint`: lint is stricter on style (labels, overlap) and on form links.

## Rule handling

| Rule seen | Action |
|---|---|
| `label-required` on an element the C7 file already left unnamed | ask the user whether to add a name; do not invent names; do not change ids |
| `label-required` on an element this stage created (inserted gateway) | add a `name` derived from the outcome (e.g. the task name + " outcome") and tell the user |
| `no-overlapping-elements` after `insert-gateways` | layout only; open the file in the modeler or `node .claude/skills/view-process/scripts/viewer/serve.js <file.bpmn>` and move the shape; not a C8 compatibility issue |
| `zeebe:FormDefinition` missing on a user task | Stage 3 (`c7-forms-migration`), not a BPMN fix here |
| camunda-compat errors (unsupported attribute, bad expression, missing required `zeebe:` element) | real C8 incompatibility: fix at the element; consult `zeebe-extensions.md` |
| any rule you believe is a false positive | record in `findingResolutions[]` notes and tell the user; never turn the rule off in `.bpmnlintrc` to get green |
