---
name: pega-data-page-to-camunda7
description: Convert a Pega data page (Rule-Declare-Pages, D_ pages with Thread, Requestor or Node scope, Lookup, Report Definition, Connector or Data Transform source, refresh strategy, parameters, savable) into Camunda 7 (Camunda Platform) artifacts - a reusable BPMN process that fills a process variable using an external task worker, plus a DMN decision table when the page holds static reference data. Use this skill when the user wants to migrate, map or convert Pega data pages or declare pages to Camunda 7 or Camunda Platform, asks how Thread, Requestor and Node scope or data page refresh and caching work in Camunda, asks when a data page should become DMN, or hands you data page XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-Pages). For decision tables use the pega-decision-table skills.
license: Proprietary
---

# Pega data page → Camunda 7

A Pega data page is **a lookup plus a cache**. The lookup (where the data comes from) becomes a **service task**. The cache (scope + refresh) becomes a **process variable**, a **cache in a worker**, or, for static data, a **DMN decision table**. There is no way to convert a data page into one DMN: only *static reference data* can be DMN.

This skill has one script, `scripts/convert_data_page.py`. Follow the steps below in order. Do not skip step 2.

## Step 1: get the rule XML
Pega "View XML" or `extract_pega_rap.py` output (`other/Rule-Declare-Pages/`). Check `pxObjClass` is `Rule-Declare-Pages`. If it is a Declare Expression, OnChange, Trigger or Case Match, **stop**: use the matching skill.

## Step 2: decide the route (ask the user if unsure)

| Question | If yes | If no |
|---|---|---|
| Is the page's content **static reference data** (codes, rates, mappings, small lists that only change with a release) and can the user give you the rows as a CSV? | **DMN route**: run with `--static-data FILE.csv` (§ DMN route) | **Default route**: run without it |
| Is the scope **Requestor or Node**, and the data **not** static? | Default route; the script generates a **cached worker task** and exit 2; you must build the cache (§ Scopes) | continue |

Never turn dynamic data (database rows, REST responses, anything that changes between releases) into a DMN. Never keep **editable Requestor** data or **shared Node** data only in a process variable. Treating a **read-only Requestor** page as Thread (one load per case) is acceptable only if the user agrees to one load per case.

## Step 3: run the converter

```
# default route
python scripts/convert_data_page.py RULE.xml -o OUTDIR --report OUT.json [--table TABLE] [--reload always] [--history-ttl 180]

# DMN route (static data)
python scripts/convert_data_page.py RULE.xml -o OUTDIR --static-data data.csv --key Code=CodeParam

# how many pages of an export convert
python scripts/convert_data_page.py --summary EXTRACTED_FOLDER
```

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review | wire it (Step 5) |
| **2** | needs review; **no file is written** unless `--allow-review` | read every `review` item, tell the user, then re-run with `--allow-review` only after agreeing what to build by hand |
| **3** | no data source: nothing to convert | stop |
| **1** | error (see JSON `error`) | fix the input or report the unseen value; **never guess** |

## What the script writes

| File | When | Content |
|---|---|---|
| `LoadData_<page>.bpmn` | always | process: start → "Load needed?" gateway → lookup task → end. Filled variable: `<page>` (for example `D_BankStatement`) |
| `Save_<page>.bpmn` | savable pages | process with a **placeholder** save worker |
| `<page>.dmn` | `--static-data` only | decision table; the process then calls it with a business rule task |
| JSON report | always | scope, structure, source, parameters, `lookup` (SQL, variables, cache spec), `processBinding`, `review`, `notes` |

## Scopes: what the script does and what you must build

| Pega scope | Who shares the page | What the script generates | What **you** must build |
|---|---|---|---|
| **Thread** | one thread of one user session | process variable `<page>` + guarded lookup task. **Fully mechanical.** | nothing (adjust table/column names) |
| **Requestor** | all threads of one user session | a **worker task** `datapage.<page>` with the cache spec in the `datapage` header; exit 2 | a worker that caches by `userId + parameter values`, expires by time-to-live and idle time, evicts on topic `datapage.evict.<page>`. Options: treat as Thread (simplest, **only for a read-only page and only if the user accepts one load per case**), or load once at the UI/API edge and pass as a start variable. An **editable** Requestor page needs a real store (database/cache), not a variable |
| **Node** | all users on a server node, read-only | the same cached worker task, `idleExpirySeconds = 86400` (Pega's default for "Clear pages after non-use") | a shared cache (Caffeine, Redis) with a time-to-live, idle expiry, an eviction endpoint; the Pega **Access group** becomes the worker's service identity. If the data is **static and small, use the DMN route instead** |

Pega rules: a Node page can never be editable (the script stops with exit 1). The words stored for Requestor and Node scope (`requestor`, `node`) have not been seen in a real export; the script says so in `notes`.

## Sources: what the script generates and what comes next

| Pega source (`pyDeclarePagesDataSource`) | Generated task | Next step for you |
|---|---|---|
| **Lookup** (`ObjOpen`) on **Thread** scope | **external task** (topic `datapage-<page>`): Camunda 7 has **no database connector** (its docs list only HTTP and SOAP). The SQL is in the input parameter `datapage`. **Exit 0.** | implement the worker: run `lookup.sql` with the parameters from the process variables, complete with `<page>` and `<page>_key`; or use a Java delegate. Correct table and column names (assumed: `--table` or the Pega class name, key names as columns) |
| **Report Definition** | **worker placeholder** `datapage.<page>`; exit 2 | convert the report definition to SQL (**no converter exists yet**), then implement the worker or replace it with an SQL connector task |
| **Connector** (REST) | **worker placeholder**; exit 2 | convert the Rule-Connect-REST rule with its request/response data transforms (no converter yet); the Camunda 7 **HTTP connector** (`http-connector`) or the worker can then do the call |
| **Data Transform** | **worker placeholder**; exit 2 | rewrite the transform as a script or delegate |
| **Activity** (name assumed) | **worker placeholder**; exit 2 | migrate the activity |
| several sources with conditions | not converted: **exit 1** | export a sample, then extend the script |

## Parameters, structure, refresh, edit mode

- **Parameters** (`pyParameters`): each parameter is a process variable with the same name (`param.` is dropped). Pega keeps one page instance per distinct parameter value; a process variable name cannot contain the value, so the process keeps **one current instance** plus `<page>_params` and reloads when the parameters change (correct, only slower if the process alternates values).
- **Structure**: `page` = one object in `<page>`; `list` = an array in `<page>`. Keep large lists out of process variables (variable size limit).
- **Guard** (default `--reload guarded`): look up only when `<page>` is empty or the parameters changed. Camunda 7 compares `<page>_key` (the parameter values joined by `|`, **set by your worker**) with the current values using JUEL; required parameters are assumed non-null. `--reload always` removes the guard: use it for Pega "reload once per interaction" (call the process once per user task) and after a save ("refresh after save").
- **Refresh strategy**: only `never` is mapped (all real pages store it). Any other value stops the script (exit 1) until a real export shows how Pega stores it. Designs: *reload if older than* = store a time stamp and compare with `now()`; *do not reload when* = a gateway on the when-rule's condition; *clear after non-use* = cache idle expiry.
- **Editable** page: the process variable is simply modified by tasks (note only). **Savable** page (save option `simplesave`): a `Save_<page>.bpmn` placeholder; decide INSERT vs UPDATE and commit in its own transaction.
- **Error handling**: Pega's pages do not document it. Put an error boundary event on the lookup task; external task retries and incidents handle technical failures. If the source is marked required (`pyIsRequired`), a failure should stop the process.

## DMN route (static reference data)

Use it only when Step 2 says static. CSV: first row = header; every row same number of cells. `--key COL[=PARAM]` (repeat) marks the lookup columns and matches them to a data page parameter (default `PARAM = COL`); all other columns become outputs. Result: `<page>.dmn` with hit policy **FIRST** for a page, **COLLECT** (all matching rows) for a list; `LoadData_<page>.bpmn` has one business rule task (`camunda:decisionRef`, `mapDecisionResult` `singleResult` for a page, `resultList` for a list) instead of a lookup; the result variable `<page>` holds one map (page) or a list (list). The source rule and the scope stop mattering. A **key column takes its type from the page parameter** (a `STRING` parameter gives a quoted string key even if the CSV values look numeric), so the keys match what the process passes. With **one output column** the result is a bare value on Camunda 8 and a map on Camunda 7 (the report says which). Read-only: an editable or savable page raises a review item.

## Step 5: wire it into the process
Call `LoadData_<page>` with a **call activity** where Pega would first touch the page (and again where it would reload). Camunda 7: `camunda:calledElement = LoadData_<page>` with `camunda:in` / `camunda:out` mapping all variables; the report's `processBinding` has the exact values. Add `camunda:historyTimeToLive` (the script writes 180 days; `--history-ttl none` omits it). The caller sets the parameter variables first. Consumers then read the variable `<page>`.

## Gotchas
- Pega builds the page on first access; Camunda only when the process calls `LoadData_<page>`. Place the call yourself.
- A Pega thread spans many cases; a process instance is one case, so the same data is fetched once per case.
- Camunda 7 evaluates DMN output entries as JUEL by default; the script marks them `expressionLanguage="feel"`. Keep that when editing by hand.
- Camunda 7 docs do not say how a requiring decision reads a required decision's result; not relevant to a single data page decision.
- JUEL/Groovy would work in Camunda 7 only: keep lookups in workers or DMN so the files stay portable to Camunda 8.
- `--summary` percentages count the pages of that export only.

## Verified and unverified
Verified on real exports: Thread scope; Lookup, Report Definition, Connector and Data Transform sources; parameters; editable; savable (`simplesave`); refresh strategy `never`. Not seen: Requestor and Node scope, several sources, an Activity source, refresh intervals, "clear after non-use". Camunda 7 has no database connector, so the Lookup is a worker.

## Reference
`references/mapping.md` has every table (scopes, sources, refresh, parameters, edit modes, worker contracts, exit codes). Full design: `docs/pega-data-pages-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-Pages` (`D_` pages) into `LoadData_<page>.bpmn` (and `Save_<page>.bpmn` if savable), or `<page>.dmn` for static reference data (`--static-data`). Do **not** use for `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda7`), `Rule-Declare-OnChange`/`Trigger`, `Rule-Declare-CaseMatch`, or Camunda 8 (`pega-data-page-to-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-Pages` XML from a Pega RAP archive.
  - Invoked by `pega-camunda7-e2e-pipeline` or any BPMN process / UI flow that reads the `D_` page.
- **Downstream skills (to invoke next):**
  - `camunda7-bpmn`: wire `LoadData_<page>` (`camunda:calledElement` from `processBinding`) where Pega accesses or reloads the page, plus error boundary events for `pyIsRequired`.
  - `camunda7-dmn-forms`: for the `--static-data` DMN route (keep `expressionLanguage="feel"`).
  - `camunda7-development` & `new-database`: implement external task workers (`datapage-<page>` for `ObjOpen` SQL Lookup since C7 has no DB connector, Requestor/Node cached workers, `datapage-save-<page>`, Data Transform/Activity placeholders) and map table/column names.
  - `pega-reports-to-react-charts`: when `pyDeclarePagesDataSource` is `ReportDefinition`, convert the Report Definition to parameterized SQL.
  - `pega-connector-to-camunda7`: when `pyDeclarePagesDataSource` is `Connector` (REST), convert the `Rule-Connect-REST` rule (or C7 HTTP connector).
  - `pega-access-to-camunda7` & `pega-access-to-camunda-authorizations`: for `Node`-scope pages, map the Pega **Access group** to the worker's service identity.
  - `new-react-app`: when loading Requestor-scoped read-only pages once at the UI/API edge.
  - `camunda7-process-test`, `view-process`, and `camunda-security-review`: test, preview `.bpmn`/`.dmn`, and run security review.
