---
name: c7-dmn-conversion
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and Node.js. The lint step needs npx.
description: |
  Resolves findings on DMN decisions converted from Camunda 7 (hit policies, JUEL, typeRef, mapDecisionResult). Use when convert_models.py reports dmn-* findings, the gate prints DMN_HIT_POLICY, or a user asks what a C7 decision table becomes. Not for BPMN (c7-bpmn-conversion).
argument-hint: "<slug dir> [decision id]"
---

# C7 DMN to C8

Goal: decisions that deploy on C8 with the same decision ids and output names, plus a recorded user choice wherever C8 has no equivalent (hit policy). A passing gate means the table is structurally valid, not that it returns the C7 results; that is proven by a CPT test in the test stage.

`<P>` = slug directory. `<INV>` = `<P>/migration/<slug>-c7-inventory.json`, `<BND>` = `<P>/migration/<slug>-migration-bindings.json`.
Inputs: `<P>/resources/*.dmn` (written by `convert_models.py`), `<BND>`. Outputs: edited `.dmn`, `findingResolutions[]` in `<BND>`.

What the converter (`.claude/skills/migrate-pipeline/scripts/c7c8/dmn_convert.py`, always the builtin one for DMN) already does:
- sets the DMN 1.3 namespace
- removes `camunda:historyTimeToLive`, `versionTag` and `inputVariable` (entries that used the variable name become `?`)
- translates JUEL entries to FEEL
- maps `long/double/integer` to `number`
- adds minimal DMNDI when missing

It does NOT change the hit policy.

## Steps
1. Make sure the models are converted: if `<P>/resources/*.dmn` is missing, run the conversion step of c7-bpmn-conversion (it converts BPMN and DMN in one run; no `--force` unless the user confirmed discarding edits). Done when `resources/` holds the `.dmn` files.
2. Gate: `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` (exit 1 = `FAILED`). An unsupported hit policy prints `ERROR DMN_HIT_POLICY resources/<file>.dmn <decision> hit policy PRIORITY is not supported`. Only PRIORITY and OUTPUT ORDER are flagged.
3. List DMN findings: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <INV> --bindings <BND> findings --category <category>` for `dmn-hit-policy`, `dmn-expression-language`, `dmn-input-variable`, `dmn-type`, `decision-result-mapping`.
4. Resolve each finding with the decision table. Never rename decision ids or output names; keep DMNDI.
5. Check every reader of each decision result (BPMN conditions and I/O mappings, Java) with `references/result-shapes.md`; record each.
6. Lint: `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P> --lint` (runs the pinned `dmnlint` of .claude/skills/camunda-bpmn/scripts/lint). `LINT_SKIPPED` = npx is absent: add an `openItems[]` entry (same handling as the lint step of c7-bpmn-conversion) and do not claim lint-clean.
7. Record verdicts in `findingResolutions[]` (`fixed|no-action|accepted-risk|blocked|open`, resolver, ISO time).
8. Repeat steps 2 to 7 until the gate shows no `DMN_HIT_POLICY` error and every finding has a verdict.

## Decision table
| Finding | Resolution | Who decides |
|---|---|---|
| `dmn-hit-policy` PRIORITY | `FIRST` with rules sorted by output priority (the first listed output value wins), or `COLLECT` plus FEEL that picks the highest. C8 supports UNIQUE, ANY, FIRST, RULE ORDER, COLLECT | USER confirms the order |
| `dmn-hit-policy` OUTPUT ORDER | `RULE ORDER` with rules sorted by output priority (the result is a list) | USER |
| `dmn-expression-language` TASK (javascript/groovy or untranslatable JUEL) | rewrite in FEEL (juel-to-feel); if impossible compute the value in a worker before the business rule task | user if worker |
| `dmn-expression-language` REVIEW (JUEL to FEEL automatic) | confirm each rewritten entry, e.g. `${total > 500}` becomes `? > 500` | none |
| `dmn-input-variable` REVIEW | check that each entry now uses `?` | none |
| `dmn-type` | confirm numeric comparisons; output names must be simple FEEL names, else access via `get value()` | none |
| `decision-result-mapping` | `references/result-shapes.md` | none |

## Worked example (PRIORITY table)
C7 `ticket-priority.dmn`: `hitPolicy="PRIORITY"`, output `priority` with output values `"urgent","high","normal"`, input `camunda:inputVariable="amount"`, entry `${amount > 500}`.
After conversion: DMN 1.3 namespace, `typeRef="number"`, entry `? > 500`, hit policy still `PRIORITY`, so the gate prints `DMN_HIT_POLICY`.
Proposal to the user: change to `FIRST` and order the rules so a rule returning `"urgent"` comes before one returning `"high"`. Edit only after the user confirms, then re-run the gate.

## Done when
- The gate shows no `DMN_HIT_POLICY` error (full run `PASSED (0 error(s), 0 warning(s))`), or the hit-policy choice is an open item awaiting the user.
- Every `dmn-*` and `decision-result-mapping` finding has a `findingResolutions[]` verdict.
- Every reader of a decision result was checked against `references/result-shapes.md`.
- Decision ids and output names are unchanged from the C7 source.
