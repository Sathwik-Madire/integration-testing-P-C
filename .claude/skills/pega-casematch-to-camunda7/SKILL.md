---
name: pega-casematch-to-camunda7
description: Convert a Pega Case Match rule (Rule-Declare-CaseMatch, duplicate search, Track duplicates, pyDefaultCaseMatch) into Camunda 7 (Camunda Platform) artifacts - a BPMN process with an external task worker to find candidate cases, plus a DMN with the match scoring only when the rule needs one. Use this skill when the user wants to migrate, map, route or convert Pega duplicate search or Case Match rules to Camunda 7, Camunda Platform, DMN or BPMN, asks which Case Match needs BPMN only and which needs DMN, or hands you Case Match rule XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-CaseMatch). For decision tables or trees use the pega-decision-table-to-dmn / pega-decision-tree-to-dmn skills. 
license: Proprietary
---

# Pega Case Match → Camunda 7 (BPMN + DMN)

A Case Match has two halves. **Finding candidates** (a database query) is never DMN, so every rule gets a BPMN. **Scoring** (weights against a threshold) is DMN, and the script produces one only when the rule's logic is not already settled by the query. The script decides this deterministically; you run it, read the report, and resolve review items with the user.

## Workflow

1. **Get the rule XML.** Pega "View XML" or `extract_pega_rap.py` output (`other/Rule-Declare-CaseMatch/`). Confirm `pxObjClass` is `Rule-Declare-CaseMatch`.
2. **Convert:**
   ```
   python scripts/convert_casematch.py RULE.xml -o OUTDIR --table payments --case-type-column case_type --export-dir EXTRACTED_FOLDER
   ```
   Exit codes: `0` done · `2` needs review (nothing written unless `--allow-review`) or the rule can never fire · `3` no conditions at all · `1` error (JSON `error`).
3. **Read `routing.class` in the report** and tell the user what was produced:

   | Class | Files | Meaning |
   |---|---|---|
   | `BPMN_ONLY` | `.bpmn` | The query decides; no DMN. |
   | `BPMN_PLUS_DMN_SCORE` | `.bpmn` + `.dmn` (Score, CaseMatch) | Query narrows; DMN scores the other weighted conditions. Threshold is lowered by the weights the query already guarantees. |
   | `BPMN_PLUS_DMN_GATE` | `.bpmn` + `.dmn` (MustMatch, CaseMatch) | Some must-match logic (for example ignore case) cannot go into the query. |
   | `BPMN_PLUS_DMN_GATE_AND_SCORE` | `.bpmn` + `.dmn` (all three) | Both. |
   | `NEVER_FIRES` | none, exit 2 | Weights can never reach the threshold: ask the user. |
   | `EMPTY` | none, exit 3 | Nothing to convert. |

4. **On exit 2**, go through each `review` item with the user (a weighted condition that is not a plain compare-two-values, a page-list index, Seek First Case, stale must-match conditions while "Configure must match" is off, `NEVER_FIRES`). Re-run with `--allow-review` only after agreeing what to patch by hand.
5. **Implement the candidate search.** Camunda 7 has no official database connector (its docs list only the HTTP and SOAP connectors), so the BPMN has an external task for the topic named in the report. The user must implement a worker that runs `candidateQuery.sql`, binds each parameter from the process variable `current`, and completes with the variable `candidates`. A JavaDelegate, or the HTTP connector calling a query endpoint, are alternatives. Fix the table and column names too (`--table`, `--case-type-column`; the script uses Pega property names as columns, which is an assumption).
6. **Implement the match collector** (only when a DMN was produced): Camunda 7 multi-instance does not collect results, so the business rule task has an end listener `${collectMatchesListener}` that must append `{case: candidate, score: match.score}` (score only if the decision has it) to the list `matches` when `match.isDuplicate` is true.
7. **Hand over the process contract** from the report (`processContract`): the process starts with variable `current` (the new case as an object), the connector sets `candidates`, the user task sets `resolution`.

## Options worth knowing
- `--table`, `--case-type-column COL` shape the generated SQL (it is passed to the worker in `candidateQuery`).
- `--history-ttl DAYS` writes `camunda:historyTimeToLive` (mandatory since 7.20; default 180, `none` to omit).
- `--export-dir` reports where the rule is referenced (case type Track duplicates list, flows, activities). A rule listed in a case type but called by no flow is only a note: there may be nothing to migrate yet.
- `--platform-version` sets the Modeler platform version written to the files.

## Gotchas
- Every Case Match needs BPMN. "No DMN" means the query is enough, not that nothing is generated.
- Only the must-match operation `IsSame` is mapped (the only one seen in a real export). Any other operation stops with exit 1: report the operation name so it can be added; do not guess.
- With OR/NOT logic the whole expression goes into the query or none of it (pushing half an OR drops matches); the script handles this.
- Ignore case is not pushed into the query; it goes to the DMN gate.
- When a DMN reads candidate fields, the query selects them with quoted aliases (`amount AS "Amount"`) so the worker's rows keep the Pega property case that the DMN expects.
- Camunda 7 evaluates output entries as JUEL by default; the script marks every DMN output entry `expressionLanguage="feel"`. Keep that when editing by hand.
- Camunda 7 docs do not say how a requiring decision reads a required decision's result; the `CaseMatch` decision uses the required decision ids, and each required table's output is named after its decision id, so the DRD works whether Camunda 7 resolves a required decision by id or by output name. Verify on an engine.
- Camunda 7 has no `number` type: scores are written as `double`/`integer`, see the report notes.
- The new case must not be found by its own search: keep Pega's order (search first, persist after) or exclude it in the query.
- Weighted conditions that are not a plain compare-two-values become a `false` input with the Pega text in the rule description; they never silently pass.

## Reference
Read `references/mapping.md` when the user asks what maps to what, or before changing the routing rules.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-CaseMatch` duplicate-search rules into a Camunda 7 BPMN process (and a scoring/gate DMN when needed). Do **not** use for decision tables (`pega-decision-table-to-dmn-camunda7`), decision trees (`pega-decision-tree-to-dmn-camunda7`), scorecards (`pega-scorecard-to-camunda7`), or Camunda 8 (`pega-casematch-to-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-CaseMatch` XML and the export folder (`--export-dir`).
  - `pega-alternate-stage-to-camunda7` & `pega-camunda7-e2e-pipeline`: case types (`Track duplicates`) and flows that invoke duplicate search.
- **Downstream skills (to invoke next):**
  - `camunda7-bpmn`: wire the generated Case Match BPMN into the case/flow lifecycle (ensuring search runs before persisting the new case).
  - `camunda7-dmn-forms`: resolve DMN review items (when `MustMatch`/`Score`/`CaseMatch` DMN is generated; keep `expressionLanguage="feel"`) and build the duplicate-review user task form (`pyAdditionalCaseMatchFields`), or use `pega-questionnaire-to-surveyjs` / `new-react-app` for SurveyJS/React UIs.
  - `camunda7-development`: implement the external task worker (or JavaDelegate / HTTP connector) running `candidateQuery.sql`, plus the `collectMatchesListener` end listener that appends `{case, score}` to `matches`.
  - `new-database`: reconcile `--table`, `--case-type-column`, and quoted column aliases (`amount AS "Amount"`) against the real database schema.
  - `camunda7-process-test`, `view-process`, and `camunda-security-review`: test, preview `.bpmn`/`.dmn`, and run security review.
