---
name: pega-scorecard-to-camunda7
description: Convert a Pega Scorecard rule (Rule-Decision-Scorecard, predictors, weights, combiner function, score cutoffs and result segments such as Low/Medium/High) into a Camunda 7 (Camunda Platform) DMN with a DRD - one decision table per predictor, a FEEL combiner, and a segment table. Use this skill when the user wants to migrate, map or convert Pega scorecards to Camunda 7, Camunda Platform or DMN, asks how scorecard predictors, weights, SUM/AVERAGE/MIN/MAX combiners or result cutoffs map to DMN, asks whether a scorecard needs BPMN, or hands you scorecard rule XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Decision-Scorecard). For Case Match duplicate search use the pega-casematch skills; for decision tables or trees use the pega-decision-table / pega-decision-tree skills.
license: Proprietary
---

# Pega Scorecard → Camunda 7 DMN

A scorecard is pure decision logic, so it converts to **DMN only**; no BPMN is generated. The process calls the resulting decision from a business rule task. The script does the conversion deterministically; you run it, read the report, and resolve review items with the user.

## What it produces (one `.dmn` file)

| Decision | Form | Meaning |
|---|---|---|
| `<Rule>_<Predictor>` | table, FIRST | one per predictor: Pega rows in order, Otherwise last |
| `<Rule>_Score` | FEEL literal expression | weights and combiner: `sum([P1 * w1, P2 * w2])`, `/ n`, `min`, `max` |
| `<Rule>` | table, FIRST | segment from the cutoffs; outputs `segment` and `score` |

With no results defined, `<Rule>` is the combiner itself and returns only the score.

## Workflow

1. **Get the rule XML** (Pega "View XML" or `extract_pega_rap.py` output, `other/Rule-Decision-Scorecard/`). Confirm `pxObjClass` is `Rule-Decision-Scorecard`.
2. **Convert:**
   ```
   python scripts/convert_scorecard.py RULE.xml -o OUT.dmn --report OUT.report.json
   ```
   Exit codes: `0` done · `2` needs review (nothing written unless `--allow-review`) · `3` no predictors · `1` error (JSON `error`).
3. **Read `crossCheck` in the report.** The script recomputes each predictor's min and max score and the total, and compares them with the values Pega stored (`pyMinScore`, `pyMaxScore`, `pxMinScore`, `pxMaxScore`). All lines should say `match`; a `MISMATCH` means the semantics were not understood and becomes a review item.
4. **On exit 2**, go through each `review` item with the user: Pega functions in a predictor or score (write the FEEL), property/expression scores (the table reads extra inputs), no Otherwise score (scored 0), fallback to `pyScore` (older Pega rule), AVERAGE with weights, no results, a last cutoff that is not Otherwise, a `pyRange` that disagrees with the cutoffs. Re-run with `--allow-review` only after agreeing what to patch by hand.
5. **Hand over `processBinding`**: `camunda:decisionRef`, `camunda:resultVariable` and `camunda:mapDecisionResult` (`singleResult` with results: a map `{segment, score}`; `singleEntry` without results: the score).

## Options
- `--history-ttl DAYS` writes `camunda:historyTimeToLive` on every decision (mandatory since 7.20; default 180, `none` to omit).

## Gotchas
- Camunda 7 evaluates output entries as JUEL by default; the script marks every output entry `expressionLanguage="feel"`. Keep that when editing by hand.
- Camunda 7 has no `number` type: scores are written as `double`/`integer`, see the report notes.
- Camunda 7 docs do not say how a requiring decision reads a required decision's result; the combiner and segment decisions use the required decision ids, and each required table's output is named after its decision id, so the DRD works whether Camunda 7 resolves a required decision by id or by output name. Verify on an engine.
- **First match is inferred, not documented.** Rows within a predictor are converted as top-down, first match wins. Tell the user to confirm with one case in Pega that satisfies two numeric rows (for example `Amount = 50` against `<= 100` and `<= 200`): first-match gives the lower band's score only; all-match would add both. If Pega is all-match, the design must change.
- **Score fields:** `pyScoreExpression` / `pyDefaultScoreExpression` are used; `pyScore` / `pyDefaultScore` are stale in the real rule (checked against Pega's stored max). They are used only as a fallback, with a review item.
- **Only the numeric operator `IS LESS OR EQUAL TO` is mapped** (the only one seen in a real export). Any other stops with exit 1: report the operator name so it can be added; do not guess.
- A missing value on a numeric predictor falls to the Otherwise score (design choice); how Pega treats an empty value is not documented.
- Segments use the cutoffs (`pyIntervalTo`): `< c1`, `[c1..c2)`, …, `>= c(n-1)`; the stored `pyRange` text is only a cross-check.
- Calling the scorecard (strategy component, decision shape, `ObtainValue`) is not converted: use a business rule task. Audit notes into case history are not converted.

## Reference
Read `references/mapping.md` when the user asks what maps to what.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Decision-Scorecard` XML into a Camunda 7 DMN 1.3 DRD (predictor tables, FEEL combiner, segment table). Do **not** use for duplicate-search scoring (`pega-casematch-to-camunda7`), decision tables (`pega-decision-table-to-dmn-camunda7`), decision trees (`pega-decision-tree-to-dmn-camunda7`), or Camunda 8 (`pega-scorecard-to-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Decision-Scorecard` XML from a Pega RAP archive.
  - Can be invoked by `pega-camunda7-e2e-pipeline` or `pega-data-flow-to-camunda7` (when a flow/strategy calls a scorecard).
- **Downstream skills (to invoke next):**
  - `camunda7-dmn-forms`: resolve exit-2 review items (Pega functions/ternaries in predictors or scores, `crossCheck` mismatches, `AVERAGE` weights, segment cutoffs) while preserving `expressionLanguage="feel"`.
  - `camunda7-bpmn`: wire `processBinding` (`camunda:decisionRef`, `camunda:resultVariable`, `camunda:mapDecisionResult`) into a Business Rule Task where Pega invoked the scorecard (`ObtainValue`, decision shape, strategy component).
  - `camunda7-process-test` & `view-process`: test DMN/process execution (especially verifying DRD required-decision resolution on C7) and preview the `.dmn` diagram.
  - `camunda-security-review`: pre-production security check on generated DMN/process artifacts.
