---
name: pega-decision-table-to-dmn-camunda7
description: Convert Pega decision tables (Rule-Declare-DecisionTable) into Camunda 7 (Platform, camunda:decisionRef, Cockpit) DMN 1.3 decision tables with a DRD. Use this skill when the user wants to migrate, map, translate or export Pega decision tables to Camunda/DMN/FEEL, when they hand you Pega rule XML (Pega "View XML" pagedata, or files from extract_pega_rap.py) whose pxObjClass is Rule-Declare-DecisionTable, or when they ask how Pega table features (conditions, ranges, OR cells, Return column, property-set actions, Otherwise row, Evaluate all rows, Call another table) map to DMN hit policies, inputs, outputs and FEEL. For Pega decision trees use pega-decision-tree-to-dmn-camunda7 instead.
license: Proprietary
---

# Pega decision table → Camunda DMN

The conversion is deterministic and done by a script. Your job: run it, read its report, resolve review items with the user, and never hand-edit mapping logic that the script already does.

## Workflow

1. **Get the rule XML.** Accepted: Pega "View XML" (`<pagedata>`, a browser banner line is fine) or `extract_pega_rap.py` output (`<pegaRule>`). Confirm `pxObjClass` is `Rule-Declare-DecisionTable`; trees go to the other skill.
2. **Convert** (run from this skill's directory or pass full paths):
   ```
   python scripts/convert_decision_table.py RULE.xml -o OUT.dmn --report OUT.report.json
   ```
   Exit codes: `0` done · `2` needs review (no DMN written yet) · `3` blank/stub table, nothing to convert · `1` error (message in the JSON `error` field).
3. **On exit 2**, show the user each `review` item (it names the row/column and the problem). Typical items and what to do:
   - `Call X` in Return → convert table X too, then replace the placeholder decision `X` in the DRD (or merge both into one DMN file).
   - shorthand `+=1` / `-=n` in an action column → the DMN output becomes `Prop + 1`; the current value must be passed in as input. Confirm this is acceptable.
   - Pega function (`@...`), ternary, `<current-value>` header → write the FEEL by hand with the user.
   - unknown per-row list in a column → the export uses a layout this script has not seen; inspect it (step 5) and report it.
   Then re-run with `--allow-review` and patch only the flagged cells in OUT.dmn.
4. **Read `notes`** and pass relevant ones to the user (e.g. "OR conditions mapped with pyRowNum base 1 (unverified)", "no Otherwise value").
5. **When something looks wrong**, dump the decision-relevant properties:
   ```
   python scripts/pega_dmn_common.py inspect RULE.xml
   ```
6. **Validate** any DMN you edited by hand:
   ```
   python scripts/pega_dmn_common.py validate OUT.dmn
   ```

## Options worth knowing
- `--hit-policy UNIQUE|FIRST|ANY|"RULE ORDER"|COLLECT` and `--aggregation SUM|MIN|MAX|COUNT` (COLLECT only, one output). PRIORITY and OUTPUT ORDER are refused: the Camunda 7.21 docs list only these five.
- `--output-name NAME` for the Return column (default: allowed-results property or `result`).
- `--or-row-base 0|1`, `--range-end-property P` for exports whose OR/range layout differs.
- `--no-input-data` to skip DRD Input Data nodes.

## Wiring into the process
Read `processBinding` in the JSON report: `camunda:decisionRef` (decision id), `camunda:resultVariable` and the right `camunda:mapDecisionResult` (`singleEntry` one rule + one output, `singleResult` one rule + several outputs, `collectEntries` several rules + one output, `resultList` several rules + several outputs). Without a mapper Camunda 7 defaults to `resultList`.

## Gotchas
- Camunda 7 evaluates **output entries as JUEL** by default. The script marks every output entry `expressionLanguage="feel"`; if you add or edit entries by hand keep that attribute or `"Approve"` is not read as FEEL.
- Camunda 7 has no `number`, `time`, `dateTime` or duration typeRef. The script uses `double` / `integer` / `long` / `date` and leaves the rest untyped; its `date` is date **and** time, so date literals become `date and time("...T00:00:00")`. Read the report `notes`.
- Since 7.20 a deployment needs `camunda:historyTimeToLive` (script default 180 days, `--history-ttl`). Use `--history-ttl none` only if the engine sets `enforceHistoryTimeToLive=false`.
- How a requiring decision reads a required decision's result is not documented for Camunda 7: test `Call X` conversions on an engine.
- Never convert to JUEL/Groovy to avoid a review item: it works on Camunda 7 only and blocks a later move to Camunda 8.
- Pega evaluates rows **top-down, first match wins** → DMN hit policy **FIRST**, never UNIQUE by default (Pega rows may overlap; UNIQUE would fail at runtime).
- "Evaluate all rows" → **RULE ORDER**; Pega then cannot return a value, only set properties, and later rows overwrite earlier ones (take the last list element).
- Blank Otherwise → Pega returns null; DMN FIRST with no match also returns null. Not an error.
- Bare text cells (`Gold`) are strings; the script quotes them (`"Gold"`). `.Prop`, `Param.x`, `Primary.x` become FEEL names (`Prop`, `x`).
- Range storage (`pyUseRange`) and OR-condition row numbering are **inferred from Pega help, not verified** on a real export — check the first table that uses them against Pega's UI.
- Circumstancing, delegation, Excel import/export, conflict/completeness checks have no DMN equivalent and are not converted.

## Reference
Read `references/mapping.md` (it opens with a Camunda 7 vs Camunda 8 table) when the user asks *what maps to what*, or when a report item needs the reasoning behind a mapping (Pega XML field → DMN element, hit policies, data types, DRD).

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-DecisionTable` XML to Camunda 7 DMN 1.3 + DRD. Do **not** use for `Rule-Declare-DecisionTree` (`pega-decision-tree-to-dmn-camunda7`), `Rule-Decision-Scorecard` (`pega-scorecard-to-camunda7`), `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda7`), or Camunda 8 (`pega-decision-table-to-dmn-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-DecisionTable` XML from a Pega RAP archive.
  - `pega-decision-table-to-dmn-camunda7` (recursive) when another table uses `Call X` in a Return/Otherwise cell.
  - Called ahead of / by `pega-declare-expression-to-camunda7` (`DECISIONTABLE`), `pega-approval-to-camunda7` (`AuthorityMatrix`), `pega-decision-tree-to-dmn-camunda7` (`CALLDECISIONTABLE`), `pega-collection-to-camunda7`, and `pega-camunda7-e2e-pipeline`.
- **Downstream skills (to invoke next):**
  - `camunda7-dmn-forms`: resolve exit-2 review items (`@...` functions, ternaries, `<current-value>`), merge `Call X` DRD decisions, and validate hand-edited DMN (always keep `expressionLanguage="feel"`).
  - `camunda7-bpmn`: wire `processBinding` (`camunda:decisionRef`, `camunda:resultVariable`, `camunda:mapDecisionResult`) into a Business Rule Task.
  - `camunda7-process-test` & `view-process`: test DMN/process execution and preview the `.dmn` diagram.
  - `camunda-security-review`: pre-production security check on generated DMN/process artifacts.
