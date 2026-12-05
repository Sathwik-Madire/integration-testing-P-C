---
name: pega-declare-expression-to-camunda7
description: Convert a Pega Declare Expression rule (Rule-Declare-Expressions, forward/backward chaining, Calculate Value, Result of Decision Table, Sum of, Count of, free-form expression, target property) into Camunda 7 (Camunda Platform) artifacts - a BPMN process with a business rule task that recomputes the target, plus a DMN literal expression for free-form expressions. Use this skill when the user wants to migrate or map Pega declare expressions or declarative rules to Camunda 7, Camunda Platform, DMN, FEEL or BPMN, asks which declare expression types convert and what percentage, how forward chaining or when-used evaluation works in Camunda, or hands you declare expression XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-Expressions). For decision tables or trees use the pega-decision-table / pega-decision-tree skills.
license: Proprietary
---

# Pega Declare Expression → Camunda 7

A declare expression computes one target property from other properties. In Camunda that is a **decision** (what is computed) plus **process design** (when it is computed). The script handles the first and lists what the second needs; you run it, read the report and resolve review items with the user.

## What it produces

| Expression | Output | Exit |
|---|---|---|
| Result of **Decision Table** (`DECISIONTABLE`, seen in a real export) | `Recompute_<target>.bpmn`: a business rule task (`camunda:decisionRef`, `mapDecisionResult="singleEntry"`) calling the decision from the table converter, result in the variable `<target>` | 0 when the table is in the export |
| Result of **Decision Tree / Map Value** (`DECISIONTREE`, `MAPVALUE`: type names assumed) | the same process | 2 |
| **Free-form** expression (text in `pyExpressionString`) | `Declare_<target>.dmn` (FEEL literal expression) + the process | 2 always (layout not seen) |
| Anything else | nothing | 1, with the type name |

## Workflow

1. **Get the rule XML** (Pega "View XML" or `extract_pega_rap.py` output, `other/Rule-Declare-Expressions/`). Confirm `pxObjClass` is `Rule-Declare-Expressions`.
2. **Convert:**
   ```
   python scripts/convert_declare_expression.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
   ```
   `--export-dir` lets the script find the called decision table/tree, use its own rule name as the decision id (Pega names are case-insensitive), and report its inputs as `triggerProperties`. Those inputs are an **inference** (the Pega help does not say a decision expression tracks them) and for a tree the list may miss properties in nested branches. Exit codes: `0` done · `2` needs review (nothing written unless `--allow-review`) · `3` no expression · `1` error (JSON `error`).
3. **For a decision-table expression**, convert the called table first with `pega-decision-table-to-dmn-camunda7` (its decision id equals the rule name, which is what the process calls).
4. **Place the trigger** (the part that is design, not script). Read `evaluation` in the report and `references/mapping.md`:
   - Pega default is **forward chaining**: call `Recompute_<target>` (as a call activity) after every task that can change one of the `triggerProperties`;
   - **When used / Whenever used** modes: call it just before the first task or decision that reads the target, or make it a required decision in the consumer's DRD;
   - **When applied by a Rule Collection / invoked procedurally**: the converted Collection's step calls it.
5. **Percentages:** `python scripts/convert_declare_expression.py --summary EXTRACTED_FOLDER` classifies every declare expression in an export (exit 0 / 2 / 3 / 1 counts and percentages of that export).
6. **On exit 2**, go through each `review` item: function in a free-form expression (write the FEEL), free-form layout unseen (check the FEEL), assumed type name, decision not found in the export (convert it first).

## Options
- `--history-ttl DAYS` writes `camunda:historyTimeToLive` on the process and decisions (mandatory since 7.20; default 180, `none` to omit).

## Gotchas
- Camunda 7 evaluates DMN output entries as JUEL by default; the script marks them `expressionLanguage="feel"`. Keep that when editing by hand.
- Camunda 7 could recompute on a variable change with a **conditional event** (verify in the docs); Camunda 8 cannot. Explicit calls after the input-changing tasks always work.
- Camunda 7 docs do not say how a requiring decision reads a required decision's result; keep the decision id as the output name.
- A **simplified declare expression** (Pega 8.3+) stores no "Calculate Value" option; the script notes that Pega's default (forward chaining) is assumed.
- "If" condition rows, page contexts, aggregates (Sum of, Count of, …) and other `pyExpressionType` values have **not been seen** in an export: the script stops with exit 1 rather than guess. Ask the user for an export containing one, then extend the script. The designed FEEL for each is in `references/mapping.md`.
- Never generate JUEL/Groovy to avoid a review item, even though Camunda 7 allows them: the files must stay portable to Camunda 8, which is FEEL only.
- Pega recalculates automatically; Camunda only when the process calls the decision. State that difference to the user.

## Reference
Read `references/mapping.md` for every expression type, the Calculate Value modes, and the implementation options.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-Expressions` into `Recompute_<target>.bpmn` (plus `Declare_<target>.dmn` for free-form expressions). Do **not** use for `Rule-Declare-OnChange` (`pega-declare-onchange-to-camunda7`), `Rule-Declare-Trigger` (`pega-declare-trigger-to-camunda7`), `Rule-Declare-Pages` (`pega-data-page-to-camunda7`), or Camunda 8 (`pega-declare-expression-to-camunda8`).
- **Upstream skills (inputs & prerequisites):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-Expressions` XML and the export folder (`--export-dir`).
  - **Hard prerequisite:** `pega-decision-table-to-dmn-camunda7` (for `DECISIONTABLE`) or `pega-decision-tree-to-dmn-camunda7` (for `DECISIONTREE`) **must be run first** so the called decision id exists.
  - Called by `pega-camunda7-e2e-pipeline` or `pega-collection-to-camunda7` (when applied procedurally by a Collection).
- **Downstream skills (to invoke next):**
  - `camunda7-bpmn`: place `Recompute_<target>` call activities after tasks changing `triggerProperties` (forward chaining), before readers (when-used), or via a C7 conditional event.
  - `camunda7-dmn-forms`: resolve exit-2 review items for free-form DMN literal expressions, `@...` functions, or DRD required decisions (keep `expressionLanguage="feel"`).
  - `pega-declare-onchange-to-camunda7` & `pega-declare-trigger-to-camunda7`: check if any OnChange or Trigger watches this expression's target property (both scan `Rule-Declare-Expressions` as change points).
  - `camunda7-development`: implement external task workers or JavaDelegates if `@java(...)` / custom Java is used.
  - `camunda7-process-test`, `view-process`, and `camunda-security-review`: test, preview `.bpmn`/`.dmn`, and run security review.
