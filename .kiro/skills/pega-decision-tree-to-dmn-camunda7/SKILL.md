---
name: pega-decision-tree-to-dmn-camunda7
description: Convert Pega decision trees (Rule-Declare-DecisionTree) into Camunda 7 (Platform, camunda:decisionRef, Cockpit) DMN 1.3 decision tables with a DRD by flattening the tree into ordered rules. Use this skill when the user wants to migrate, map, translate or export Pega decision trees to Camunda/DMN/FEEL, when they hand you Pega rule XML (Pega "View XML" pagedata, or files from extract_pega_rap.py) whose pxObjClass is Rule-Declare-DecisionTree, or when they ask how tree features (if/value-is branches, Continue, Evaluate, Otherwise, Call decision tree/table/map value, Take Action, property sets) map to DMN. For Pega decision tables use pega-decision-table-to-dmn-camunda7 instead.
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
Read `processBinding` in the JSON report: `camunda:decisionRef` (decision id), `camunda:resultVariable` and the right `camunda:mapDecisionResult` (`singleEntry` one rule + one output, `singleResult` one rule + several outputs, `collectEntries` several rules + one output, `resultList` several rules + several outputs). Without a mapper Camunda 7 defaults to `resultList`.

## Gotchas
- Camunda 7 evaluates **output entries as JUEL** by default. The script marks every output entry `expressionLanguage="feel"`; if you add or edit entries by hand keep that attribute or `"Approve"` is not read as FEEL.
- Camunda 7 has no `number`, `time`, `dateTime` or duration typeRef. The script uses `double` / `integer` / `long` / `date` and leaves the rest untyped; its `date` is date **and** time, so date literals become `date and time("...T00:00:00")`. Read the report `notes`.
- Since 7.20 a deployment needs `camunda:historyTimeToLive` (script default 180 days, `--history-ttl`). Use `--history-ttl none` only if the engine sets `enforceHistoryTimeToLive=false`.
- How a requiring decision reads a required decision's result is not documented for Camunda 7: test `Call X` conversions on an engine.
- Never convert to JUEL/Groovy to avoid a review item: it works on Camunda 7 only and blocks a later move to Camunda 8.
- Never use UNIQUE for a flattened tree: parent and child rules overlap by design; only FIRST preserves Pega order.
- A branch with no matching child falls through to the next sibling rows, then to the Otherwise — this is exactly what the FIRST-ordered flattening does.
- A second test on the same value inside one path gets its own input column (`Country (2)`), because a DMN cell holds one unary test list.
- Take Action returns `""` in Pega; the DMN rule returns `""` plus the property outputs.
- Only `RETURN` and `LocalEvaluateProperty` are verified on a real export. `CONTINUE`, `EVALUATE` (with `pyPropRef`), `CALL*`, `TAKEACTION`, `OTHERWISE` spellings come from Pega help; if the script stops with "unsupported decision tree action", show the user the action name and extend `walk()` in `scripts/convert_decision_tree.py`.

## Reference
Read `references/mapping.md` (it opens with a Camunda 7 vs Camunda 8 table) when the user asks what maps to what, or before splitting a large tree into a DRD.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-DecisionTree` XML into a flattened Camunda 7 DMN 1.3 decision table + DRD. Do **not** use for `Rule-Declare-DecisionTable` (`pega-decision-table-to-dmn-camunda7`), `Rule-Decision-Scorecard` (`pega-scorecard-to-camunda7`), or Camunda 8 (`pega-decision-tree-to-dmn-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-DecisionTree` XML from a Pega RAP archive.
  - `pega-decision-table-to-dmn-camunda7` & `pega-decision-tree-to-dmn-camunda7`: convert target rules called via `CALLDECISIONTABLE` / `CALLDECISIONTREE` branch actions before replacing DRD placeholders.
  - Called ahead of / by `pega-declare-expression-to-camunda7` (`DECISIONTREE`), `pega-collection-to-camunda7`, and `pega-camunda7-e2e-pipeline`.
- **Downstream skills (to invoke next):**
  - `camunda7-dmn-forms`: resolve exit-2 review items (`@...`, ternaries, `CompareTwoValues`/when-rule expressions), split >500-rule trees into DRD sub-decisions, convert `CALLMAPVALUE` by hand, and keep `expressionLanguage="feel"`.
  - `camunda7-bpmn`: wire `processBinding` (`camunda:decisionRef`, `camunda:resultVariable`, `camunda:mapDecisionResult`) into a Business Rule Task.
  - `camunda7-process-test` & `view-process`: test DMN/process execution and preview the `.dmn` diagram.
  - `camunda-security-review`: pre-production security check on generated DMN/process artifacts.
