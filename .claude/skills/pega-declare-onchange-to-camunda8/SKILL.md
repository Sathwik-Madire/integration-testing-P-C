---
name: pega-declare-onchange-to-camunda8
description: Convert a Pega Declare OnChange rule (Rule-Declare-OnChange, "when this property changes and a condition holds, run an activity") into a Camunda 8 (Zeebe) BPMN process OnChange_RULE that checks the change, tests the condition and runs the action, plus a scan of the export for the places where the process must be called. Use this skill when the user wants to migrate, map or convert Pega Declare OnChange rules, on-change or property-change triggers, or "run an activity when a property changes" to Camunda 8, Zeebe, BPMN or FEEL/JUEL, asks whether an OnChange can be a decision table (it cannot), asks where an OnChange should be called in the process, or hands you OnChange rule XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-OnChange). For Declare Expressions use the pega-declare-expression skills; for decision tables or trees use the pega-decision-table / pega-decision-tree skills.
license: Proprietary
---

# Pega Declare OnChange → Camunda 8

A Declare OnChange says **"when this property changes (and this condition holds), run this activity"**. Pega watches the property by itself at every activity step. **Camunda 8 cannot watch a variable**, so the script writes a small process **`OnChange_<Rule>`** that you **call (call activity) at every place where the property can change**. It is **not a decision table**: a decision is evaluated on the current value, an OnChange acts only on a change (a DMN would wipe values the user types later).

Script: `scripts/convert_onchange.py`. Follow the steps in order.

## What the script writes

```
Start -> Changed?  (prop vs prop_prev)  --no--> End
              | yes
         Condition? (the when rule as FEEL) --no--> [else tasks, or straight on]
              | yes
         Action tasks (the OnChange activity: Set Property = output mappings, other steps = placeholders)
              -> Remember previous (prop_prev = prop) -> End
```

| Pega | Camunda 8 |
|---|---|
| Properties to Watch `.P` | variable `P`, plus `P_prev` (the last seen value, set by the "remember" task) |
| "has changed" | gateway: `=if is defined(P) then (not(is defined(P_prev)) or not(P = P_prev)) else false` |
| Condition = a simple when rule (`P DOES NOT EQUAL "x"`) | gateway condition `=not(P = "x")` |
| Call Activity, steps `Property-Set .F = value` | plain task, `zeebe:ioMapping` `zeebe:output source="=value" target="F"` |
| other activity steps (Obj-Save, Call, Page-*, ...) | service task placeholder: service task, job worker type `pega-<step>` |
| "When False Run" activity | tasks on the "no" branch of the condition |
| several watched properties | one "changed?" gateway with `or`; runs once |

## Step 1: get the XML and check the type
The rule XML plus the **export folder** (`extract_pega_rap.py` output): the script reads the **when rule** (`other/Rule-Obj-When`) and the **activity** (`other/Rule-Obj-Activity`, type ONCHANGE) from it, and scans it for change points. `pxObjClass` must be `Rule-Declare-OnChange`. A Declare Expression, Trigger, Collection, Case Match, Scorecard or data page: **stop** and use the matching skill.

## Step 2: run the converter

```
python scripts/convert_onchange.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_onchange.py --summary EXTRACTED_FOLDER        # classify every OnChange of an export
```
Options: `--condition auto|apply|ignore` (see "The condition flag"), `--ack-call-points` (you have placed the calls), `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review (only after `--ack-call-points`, and `--condition apply` or `ignore` when the flag is false) | wire it |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, then re-run with `--allow-review` |
| **3** | no watched property and no action | stop |
| **1** | the rule, its when rule or its activity uses something never seen in a real export, or a file is missing (JSON `error` says what) | **do not guess**: ask for an export with that feature, then extend the script (Step 5) |

**A first conversion normally ends with exit 2**, because the call points cannot be decided by a script. That is expected.

## Step 3: place the call points (the part that needs a person)
The JSON `changePoints` lists the **candidate places where the watched property is set** in the export:

| `kind` | Meaning | What to do in Camunda |
|---|---|---|
| `activity Property-Set` (+ `rule`, `step`) | an activity step sets the property | call `OnChange_<Rule>` right after the task that replaces that step |
| `Rule-Obj-FlowAction`, `Rule-UI-View`, `Rule-HTML-Section` | the user edits the property on a screen | call it right after the **user task** that replaces that assignment |
| `Rule-Obj-Model` | a data transform mentions it | call it after the task that replaces the transform, if the user wants it to fire there (Pega does not document whether data transforms fire OnChange) |
| `Declare Expression target` | a Declare Expression computes it | call it after the task that calls the converted decision |

The scan is text and structure based: it **cannot tell which places Pega really fires on**, and it cannot see database loads, Java steps or data pages. Ask the user to decide. Then paste the report's `callActivityXml` (or use `processBinding`) at each chosen place and re-run with `--ack-call-points`. All variables must be available to the call (`propagateAllChildVariables="true"`, already in `callActivityXml`).

## The condition flag (a real ambiguity)
In the one real rule the stored flag `pyConditionEnabled` is **false** while a when rule is named. Two readings: the when rule **applies** (the evident intent) or it is **ignored** (the activity runs on every change). The help does not say. Default `--condition auto` **applies it and raises a review item**; `--condition apply` confirms it; `--condition ignore` drops the condition. Settle it with one test in Pega (change the property to a value that fails the condition and see whether the activity runs).

## Review items and the answer to each

| Review item | What to do |
|---|---|
| "call points must be placed" | Step 3 |
| "condition enabled = false while a when rule is named" | the flag section above |
| "several watched properties" | confirm one run per change is intended |
| "a When False Run activity is present" | check the "no" branch |
| "steps other than Property-Set" | build the worker for each placeholder (job worker type) or convert the step with the matching skill |
| "the activity writes the watched property" | Pega warns this loops; the `_prev` bookkeeping prevents a loop here, check the intent |
| "activity is called with parameters" | set them as variables before the action |
| "circumstanced" | convert each version separately |
| a Set Property value with a function or `@` | write the value by hand |

## Step 4: what to tell the user about behaviour
- **First value**: when `P_prev` does not exist, the first set counts as a change (Pega does not document this). To avoid it, initialise `P_prev` when the process starts.
- **Same value written again**: not a change here (Pega does not document it).
- Pega fires at **every activity step**; Camunda fires **only where you call**. This is the unavoidable difference.
- The "remember" task also runs when the condition is false, so a value that failed the condition does not fire later.

## Step 5: what the script refuses (exit 1) and how to extend it
Never seen in a real export, so **never generated**: an action other than Call Activity (**Suspend Work Object**); a **Page Context** or a watched property that is not a plain top-level property; an evaluation boundary other than Step; an **inline condition** (the storage of a simple boolean typed in the rule has not been seen; only a when-rule name); a when rule with several rows, ignore-case, a comparator other than `DOES NOT EQUAL` or `EQUALS`, or a right-hand value that is not a string or number constant; an activity that is not of type ONCHANGE; step conditions, loops or a step page; a missing when rule or activity; an else activity without a condition. Ask the user for an export containing the feature, read how Pega stores it, add it to `read_when()` / `read()` (new comparator words go into the `COMPARATORS` table) and add a test.

## Gotchas
- Do **not** turn an OnChange into a decision table or an always-on gateway: it must act only on a change.
- The activity of an OnChange should not update the watched property; if it does, review.
- Pega rule names are case-insensitive; string constants are not.
- Camunda 8 is FEEL only; there is **no conditional trigger on a variable**, so the call points are required.
- The changed test uses `is defined(P_prev)` so the first value counts as a change without an incident for the missing variable; verify it on your engine version.

## Verified and unverified
Verified on one real rule (`ClearCommentsOnOutcomeChange`, with its when rule `NotDetailsMismatch` and activity `ClearMismatchComments`): one watched property, a `DOES NOT EQUAL` when rule (`EQUALS` seen in a Trigger's when rule), one Property-Set step, change point = the Maker review screen. Everything else (several properties, else activity, other steps, `is defined(...)` on your engine version) is designed from Pega's help only. The generated files were checked for structure (ids, flows, default flows, diagram) but **not run on an engine**.

## Reference
`references/mapping.md`: stored fields, mapping tables, exit codes. Design: `docs/pega-declare-onchange-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-OnChange` into `OnChange_<Rule>.bpmn` plus a `changePoints` scan. Do **not** use for DB save triggers (`pega-declare-trigger-to-camunda8`), `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda8`), DMN decision rules, or Camunda 7 (`pega-declare-onchange-to-camunda7`).
- **Upstream skills (inputs & watched-property producers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-OnChange`, `Rule-Obj-When`, `Rule-Obj-Activity`, and export rules scanned for `changePoints`.
  - `pega-declare-expression-to-camunda8` & `pega-data-page-to-camunda8`: rules that may compute or load the watched property (`changePoints` candidates).
  - Invoked by `pega-camunda8-e2e-pipeline` during case/flow migration.
- **Downstream skills (to invoke next):**
  - `camunda-bpmn` & `camunda-feel`: paste `callActivityXml` at chosen `changePoints` in calling flows (Camunda 8 has no variable-change trigger) and rewrite `@` functions in Set Property mappings.
  - `pega-questionnaire-to-surveyjs` / `pega-ui-foundation` / `camunda-forms`: wire `OnChange_<Rule>` after user tasks replacing UI screens (`Rule-Obj-FlowAction`, `Rule-UI-View`, `Rule-HTML-Section`) flagged in `changePoints`.
  - `camunda-job-workers` & `camunda-development`: implement Zeebe job workers for `pega-<step>` service-task placeholders (`Obj-Save`, `Call`, `Page-*`).
  - `pega-connector-to-camunda8`: convert any outbound connector calls inside the OnChange activity.
  - `camunda-process-test`, `view-process`, and `camunda-security-review`: test (CPT), preview `.bpmn`, and run security review.
