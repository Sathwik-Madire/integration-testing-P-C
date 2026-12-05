---
name: pega-decision-table-to-dmn-camunda8
description: Convert Pega decision tables (Rule-Declare-DecisionTable) into Camunda 8 (Zeebe, zeebe:calledDecision, Operate) DMN 1.3 decision tables with a DRD. Use this skill when the user wants to migrate, map, translate or export Pega decision tables to Camunda/DMN/FEEL, when they hand you Pega rule XML (Pega "View XML" pagedata, or files from extract_pega_rap.py) whose pxObjClass is Rule-Declare-DecisionTable, or when they ask how Pega table features (conditions, ranges, OR cells, Return column, property-set actions, Otherwise row, Evaluate all rows, Call another table) map to DMN hit policies, inputs, outputs and FEEL. For Pega decision trees use pega-decision-tree-to-dmn-camunda8 instead; for a Camunda 7 (Platform, camunda:decisionRef, Cockpit) target use pega-decision-table-to-dmn-camunda7.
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
- `--hit-policy UNIQUE|FIRST|ANY|"RULE ORDER"|COLLECT` and `--aggregation SUM|MIN|MAX|COUNT` (COLLECT only, one output). PRIORITY and OUTPUT ORDER are refused: Camunda 8 does not list them.
- `--output-name NAME` for the Return column (default: allowed-results property or `result`).
- `--or-row-base 0|1`, `--range-end-property P` for exports whose OR/range layout differs.
- `--no-input-data` to skip DRD Input Data nodes.

## Wiring into the process
Read `processBinding` in the JSON report: `zeebe:calledDecision` `decisionId` + `resultVariable`, and whether the variable holds a value, an object or a list. Camunda 8 has no result mapper; the shape follows hit policy and output count.

## Gotchas
- Pega evaluates rows **top-down, first match wins** → DMN hit policy **FIRST**, never UNIQUE by default (Pega rows may overlap; UNIQUE would fail at runtime).
- "Evaluate all rows" → **RULE ORDER**; Pega then cannot return a value, only set properties, and later rows overwrite earlier ones (take the last list element).
- Blank Otherwise → Pega returns null; DMN FIRST with no match also returns null. Not an error.
- Bare text cells (`Gold`) are strings; the script quotes them (`"Gold"`). `.Prop`, `Param.x`, `Primary.x` become FEEL names (`Prop`, `x`).
- Range storage (`pyUseRange`) and OR-condition row numbering are **inferred from Pega help, not verified** on a real export — check the first table that uses them against Pega's UI.
- Circumstancing, delegation, Excel import/export, conflict/completeness checks have no DMN equivalent and are not converted.

## Reference
Read `references/mapping.md` when the user asks *what maps to what*, or when a report item needs the reasoning behind a mapping (Pega XML field → DMN element, hit policies, data types, DRD).

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-DecisionTable` XML to Camunda 8 DMN 1.3 + DRD. Do **not** use for `Rule-Declare-DecisionTree` (`pega-decision-tree-to-dmn-camunda8`), `Rule-Decision-Scorecard` (`pega-scorecard-to-camunda8`), `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda8`), or Camunda 7 (`pega-decision-table-to-dmn-camunda7`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-DecisionTable` XML from a Pega RAP archive.
  - `pega-decision-table-to-dmn-camunda8` (recursive) when another table uses `Call X` in a Return/Otherwise cell.
  - Called ahead of / by `pega-declare-expression-to-camunda8` (`DECISIONTABLE`), `pega-approval-to-camunda8` (`AuthorityMatrix`), `pega-decision-tree-to-dmn-camunda8` (`CALLDECISIONTABLE`), `pega-collection-to-camunda8`, and `pega-camunda8-e2e-pipeline`.
- **Downstream skills (to invoke next):**
  - `camunda-dmn` & `camunda-feel`: resolve exit-2 review items (`@...` functions, ternaries, `<current-value>`, `+=`), replace `Call X` DRD placeholders, and run DMN validation.
  - `camunda-bpmn`: wire `processBinding` (`zeebe:calledDecision`) into a Business Rule Task.
  - `camunda-process-test` & `view-process`: test DMN/process execution (CPT) and preview the `.dmn` diagram.
  - `camunda-security-review`: pre-production security check on generated DMN/process artifacts.
