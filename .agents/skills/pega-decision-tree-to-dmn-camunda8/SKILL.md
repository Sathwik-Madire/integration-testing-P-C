---
name: pega-decision-tree-to-dmn-camunda8
description: Convert Pega decision trees (Rule-Declare-DecisionTree) into Camunda 8 (Zeebe, zeebe:calledDecision, Operate) DMN 1.3 decision tables with a DRD by flattening the tree into ordered rules. Use this skill when the user wants to migrate, map, translate or export Pega decision trees to Camunda/DMN/FEEL, when they hand you Pega rule XML (Pega "View XML" pagedata, or files from extract_pega_rap.py) whose pxObjClass is Rule-Declare-DecisionTree, or when they ask how tree features (if/value-is branches, Continue, Evaluate, Otherwise, Call decision tree/table/map value, Take Action, property sets) map to DMN. For Pega decision tables use pega-decision-table-to-dmn-camunda8 instead.
license: Proprietary
---

# Pega decision tree → Camunda DMN

A tree becomes **one DMN decision table**: every root-to-leaf path is a rule, in Pega's top-down order, hit policy **FIRST**. The script does this deterministically; you run it, read the report, and resolve review items with the user.

## Workflow

1. **Get the rule XML.** Pega "View XML" (`<pagedata>`, browser banner line is fine) or `extract_pega_rap.py` output. Confirm `pxObjClass` is `Rule-Declare-DecisionTree`.
2. **Convert:**
   ```
   python scripts/convert_decision_tree.py RULE.xml -o OUT.dmn --report OUT.report.json
   ```
   Exit codes: `0` done · `2` needs review (no DMN written yet) · `3` empty tree · `1` error (JSON `error` field).
3. **On exit 2**, go through each `review` item with the user:
   - `CALL… X` → the branch result comes from another Pega rule. Convert X (table skill for tables, this skill for trees; map values by hand) and replace the placeholder decision `X`.
   - condition of kind other than `LocalEvaluateProperty` (e.g. `CompareTwoValues`, a when rule, a function) → it became a boolean input column with FEEL translated from Pega's display text; verify that FEEL.
   - Pega functions (`@…`), ternaries → write the FEEL by hand.
   Re-run with `--allow-review`, then patch only the flagged cells.
4. **Error "more than N rules"** → the tree is too bushy to flatten well. Either raise `--max-rules`, or split: convert sub-branches separately and connect them as required decisions in the DRD (see reference).
5. **Debug / validate:**
   ```
   python scripts/pega_dmn_common.py inspect RULE.xml
   python scripts/pega_dmn_common.py validate OUT.dmn
   ```

## How the tree XML is read
- Nodes: `pyLogic` (page list, nested for child branches). Per node: `pyExpression` (`= null`, `> 1000`, `= "US"`), `pyExpressionPurpose` (`LocalEvaluateProperty` = compare the evaluated value), `pyAction`, `pyResult`, `pyPropertySets`.
- Evaluated value at the top: `pyDefaultProperty`; if blank, the tree's method parameter, named `DecisionTreeInput` (change with `--input-name`).
- Otherwise: `pyDefaultReturn`, `pyDefaultReturnPropSet`, `pyDefaultAction`.

## Wiring into the process
Read `processBinding` in the JSON report: `zeebe:calledDecision` `decisionId` + `resultVariable`, and whether the variable holds a value, an object or a list. Camunda 8 has no result mapper; the shape follows hit policy and output count.

## Gotchas
- Never use UNIQUE for a flattened tree: parent and child rules overlap by design; only FIRST preserves Pega order.
- A branch with no matching child falls through to the next sibling rows, then to the Otherwise — this is exactly what the FIRST-ordered flattening does.
- A second test on the same value inside one path gets its own input column (`Country (2)`), because a DMN cell holds one unary test list.
- Take Action returns `""` in Pega; the DMN rule returns `""` plus the property outputs.
- Only `RETURN` and `LocalEvaluateProperty` are verified on a real export. `CONTINUE`, `EVALUATE` (with `pyPropRef`), `CALL*`, `TAKEACTION`, `OTHERWISE` spellings come from Pega help; if the script stops with "unsupported decision tree action", show the user the action name and extend `walk()` in `scripts/convert_decision_tree.py`.

## Reference
Read `references/mapping.md` when the user asks what maps to what, or before splitting a large tree into a DRD.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-DecisionTree` XML into a flattened Camunda 8 DMN 1.3 decision table + DRD. Do **not** use for `Rule-Declare-DecisionTable` (`pega-decision-table-to-dmn-camunda8`), `Rule-Decision-Scorecard` (`pega-scorecard-to-camunda8`), or Camunda 7 (`pega-decision-tree-to-dmn-camunda7`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-DecisionTree` XML from a Pega RAP archive.
  - `pega-decision-table-to-dmn-camunda8` & `pega-decision-tree-to-dmn-camunda8`: convert target rules called via `CALLDECISIONTABLE` / `CALLDECISIONTREE` branch actions before replacing DRD placeholders.
  - Called ahead of / by `pega-declare-expression-to-camunda8` (`DECISIONTREE`), `pega-collection-to-camunda8`, and `pega-camunda8-e2e-pipeline`.
- **Downstream skills (to invoke next):**
  - `camunda-dmn` & `camunda-feel`: resolve exit-2 review items (`@...`, ternaries, `CompareTwoValues`/when-rule boolean columns), split >500-rule trees into DRD sub-decisions, convert `CALLMAPVALUE` by hand, and validate DMN.
  - `camunda-bpmn`: wire `processBinding` (`zeebe:calledDecision`) into a Business Rule Task.
  - `camunda-process-test` & `view-process`: test DMN/process execution (CPT) and preview the `.dmn` diagram.
  - `camunda-security-review`: pre-production security check on generated DMN/process artifacts.
