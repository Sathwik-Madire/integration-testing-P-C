---
name: pega-collection-to-camunda7
description: Convert a Pega Collection rule (Rule-Declare-Collection, ordered rows with When conditions, Set Property and Stop steps, called by a Collect step) into Camunda 7 (Camunda Platform) artifacts - a DMN decision table when the Collection is a pure decision (rows testing one property against distinct constants), otherwise a BPMN process with one gateway per condition. Use this skill when the user wants to migrate, map or convert Pega Collections or collection rules to Camunda 7, Camunda Platform, DMN or BPMN, asks whether a Collection should become BPMN or DMN, asks what a Pega Collect step becomes, or hands you Collection rule XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-Collection). For decision tables or trees use the pega-decision-table / pega-decision-tree skills.
license: Proprietary
---

# Pega Collection → Camunda 7

A Pega Collection is an **ordered list of rows**. Each row has a **condition** (an expression such as `.ValidationOutcome=="Invalid"`) and **child steps** (Set Property, Stop). **Every row whose condition is true runs, in order** (there is no first-match); a Stop ends the Collection. The script reads the rows and decides, with fixed rules, whether the Collection is really **a decision table** (→ DMN) or **orchestration** (→ BPMN). It writes only what has been seen in a real Pega export, and **stops rather than guess**.

Script: `scripts/convert_collection.py`. Follow the steps in order.

## Step 1: get the XML and check the type
Pega "View XML" or `extract_pega_rap.py` output (`other/Rule-Declare-Collection/`). `pxObjClass` must be `Rule-Declare-Collection`. If it is a Declare Expression, OnChange, Trigger, Case Match, Scorecard or data page, **stop** and use the matching skill.

## Step 2: run the converter

```
python scripts/convert_collection.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_collection.py --summary EXTRACTED_FOLDER        # classify every Collection of an export
```
`--export-dir` lists the activities that call the Collection (`Collect <name>` steps). `--as bpmn` forces the BPMN chain even for a pure decision (use only if the user prefers a process). `--history-ttl DAYS` writes `camunda:historyTimeToLive` (mandatory since 7.20; default 180, `none` to omit).

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review | wire it (Step 4) |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, then re-run with `--allow-review` |
| **3** | no rows | stop |
| **1** | the rule uses something never seen in a real export (JSON `error` says what) | **do not guess**: ask the user for a Pega export that contains that feature, then extend the script (Step 5) |

## The routing (what decides DMN or BPMN)

| Class | Test (all must hold) | Written |
|---|---|---|
| **PURE_DECISION** | every row's condition is `<property> == <constant>`; **all rows test the same property**; the constants are **distinct** (consecutive rows with the same condition count as one case, for example "set, then stop"); child steps are only **Set Property** or **Stop**, a Stop only last; **no row sets the property that the rows test** (Pega re-checks each condition against the values left by the earlier rows, so `Status == "A"` → set `Status = "B"` followed by `Status == "B"` runs both rows; a table would not) | `<Collection>.dmn`: decision table, hit policy **FIRST**, input = the property, one output per property that is set; plus `Collection_<Collection>.bpmn` with one business rule task |
| **ORCHESTRATION** | anything else: different properties, a non-equality condition, an unconditional row, the same value in separated rows, steps after a Stop, **a row that sets the property being tested** | `Collection_<Collection>.bpmn`: a chain with one **gateway per condition**, one **task per row** (its Set Property steps as output mappings), a **Stop jumps to the end event**, the default ("no") flow continues with the next row |

Why the strictness: in a decision table only one rule applies, but in a Collection all true rows run. A table is equivalent **only if the rows cannot overlap**; the test proves that. When in doubt the answer is BPMN.

## Files and what to do with them

| File | When | Content |
|---|---|---|
| `Collection_<name>.bpmn` | always | the process the caller invokes with a **call activity** (id `Collection_<name>`) |
| `<name>.dmn` | PURE_DECISION | the decision table (input data = the tested property) |
| JSON report | always | `routing` (class + reasons), `rows`, `callers`, `processBinding`, `review`, `notes` |

## Review items and the answer to each

| Review item | Meaning | What to do |
|---|---|---|
| "the Stop row repeats the condition of the row before it and was dropped" | in a FIRST table the first matching rule already ends processing | confirm nothing else relied on the Stop row |
| "<property> is set to values of different types" | for example `5`, `70` and the string `"100"` | keep as written; **ask the user** whether `"100"` should be `100`; the DMN output is untyped until decided |
| condition "Always" / "Disabled" (assumed names) | an unconditional row / an omitted row | confirm; an unconditional row makes the class ORCHESTRATION |
| `StopAllProcessing = true` | stops the enclosing Collections too (stored value assumed) | confirm the meaning |
| function or ternary in a condition | no automatic FEEL/JUEL | write the condition by hand |
| circumstanced Collection | not converted | convert each version separately |
| row-level parameters other than `param.pxReturnValue` | not converted | read them by hand |

## Step 3: what the Camunda 7 files do
- **Conditions** become JUEL (`${execution.getVariable('ValidationOutcome') == "Invalid"}`); `.P` becomes `execution.getVariable('P')`, so a missing variable is null instead of an error.
- **Set Property** `.Urgency = 5` becomes an **output parameter** `${5}` (`camunda:inputOutput`) on a plain task (or an output column of the DMN).
- **No row matches**: Pega leaves the properties unchanged. The DMN task maps each output with a **null guard** (`${result == null ? execution.getVariable('Urgency') : result.Urgency}`), so the previous value is kept. `mapDecisionResult="singleResult"` returns a map, also for one output column (to verify that it is null when no rule matches).
- The result variable is `<name>_result`.

## Step 4: wire it into the process
Replace the Pega **`Collect <name>`** step (the report's `callers` lists the activity and step number) with a **call activity**: `camunda:calledElement = Collection_<name>` with `camunda:in` / `camunda:out` mapping all variables (the report's `processBinding` has the values). The caller must already have the properties the conditions read as process variables. The Collection is usually only part of an activity: migrate the activity's other steps separately.

## Step 5: what the script refuses (exit 1) and how to extend it
Never seen in a real export, so **never generated**: a row method other than `Collection-Row`; a child step other than `Collection-Property-Set` (Set Property) and `Collection-Stop-Collection` (Stop) — for example Call/Collect/decision table/data transform steps; a **list/group or other-page context** (`pyExecuteContext`, `pyStepsRepeatDef`); a child condition other than Always; a row condition other than When/Always/Disabled; a **when-rule name** instead of an expression; **pre/post actions** (`pyPreSteps`/`pyPostSteps`); **response actions**. Ask the user for an export with the feature, read how Pega stores it, add it to `read()` and a test. The designed handling of each (call activity for a nested Collection, business rule task for a decision step, multi-instance task for a list context, error end event for "stop all processing", post-actions after the Stop) is in `references/mapping.md` and `docs/pega-collection-to-camunda.md`.

## Gotchas
- Rows are **independent**: do not turn a Collection into a FIRST table unless the routing says PURE_DECISION.
- A Stop in a Collection ends only that Collection (`StopAllProcessing = false`).
- Pega rule names and when conditions are case-insensitive for names but string constants are not.
- Camunda 7 evaluates DMN output entries as JUEL by default; the script marks them `expressionLanguage="feel"`. Keep that when editing by hand.
- Conditions are JUEL here, but keep them simple: the same Collection must stay convertible to Camunda 8 (FEEL only), so do not add Groovy or bean calls.
- Plain tasks with `camunda:inputOutput` are used for Set Property; check in Modeler for your Camunda 7 version.
- Camunda 7 docs do not say how a requiring decision reads a required decision's result; not relevant to a single decision table.

## Verified and unverified
Verified on one real rule (`RefundOutcomeRules`, 4 rows): rows with inline When conditions, Set Property, Stop (this collection), the Collect caller. Everything in Step 5 is designed from Pega's help only. Which Collection form (redesigned or deprecated) the layout belongs to is unresolved.

## Reference
`references/mapping.md`: stored fields, routing, mapping tables, exit codes. Design: `docs/pega-collection-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-Collection` rules into a `PURE_DECISION` DMN (+ wrapper BPMN) or `ORCHESTRATION` BPMN chain. Do **not** use for `Rule-Declare-DecisionTable` (`pega-decision-table-to-dmn-camunda7`), `Rule-Declare-DecisionTree` (`pega-decision-tree-to-dmn-camunda7`), `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda7`), `Rule-Declare-OnChange`/`Trigger`, or Camunda 8 (`pega-collection-to-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-Collection` XML and the export folder (`--export-dir`, used to locate `Collect <name>` callers).
  - `pega-decision-table-to-dmn-camunda7`, `pega-decision-tree-to-dmn-camunda7`, `pega-declare-expression-to-camunda7`, & `pega-collection-to-camunda7` (when extending Step 5 for Collection child steps that call decisions, expressions, or nested Collections).
  - Called by `pega-camunda7-e2e-pipeline` or any migrated activity/flow containing a `Collect <name>` step.
- **Downstream skills (to invoke next):**
  - `camunda7-bpmn`: replace `Collect <name>` steps in calling processes with a call activity from `processBinding` (`Collection_<name>`), and add error boundary events if `StopAllProcessing = true`.
  - `camunda7-dmn-forms`: for `PURE_DECISION` collections, resolve exit-2 review items (mixed output value types, functions/ternaries in conditions) while keeping `expressionLanguage="feel"`.
  - `camunda7-development`: implement surrounding or child Activity/Function steps as external task workers or delegates.
  - `camunda7-process-test`, `view-process`, and `camunda-security-review`: test, preview `.bpmn`/`.dmn`, and run security review.
