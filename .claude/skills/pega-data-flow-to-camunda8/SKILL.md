---
name: pega-data-flow-to-camunda8
description: Convert a Pega data flow (Rule-Decision-DDF, a pipeline of Source, Convert, Merge shapes ending in an Activity destination, reading Database Table data sets) into Camunda 8 (Zeebe) artifacts - one SQL statement for the set-based work (read, join, convert) and a BPMN process that pages through the result and calls the destination process for each row. Use this skill when the user wants to migrate, map or convert Pega data flows, data sets, batch or real-time data flows, DDF rules or ETL-like pipelines to Camunda 8, Zeebe, BPMN or SQL, asks what a data flow becomes in Camunda, which data flows can be converted, or hands you data flow XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Decision-DDF). For decision tables or trees use the pega-decision-table / pega-decision-tree skills.
license: Proprietary
---

# Pega data flow → Camunda 8

A Pega data flow is a **data pipeline**: it reads many records from sources, transforms them with shapes (Convert, Merge, Filter ...) and writes them to a destination. **Camunda is a process orchestrator, not a data-processing engine**, so the script splits the flow into:

1. **One SQL statement** (`<Flow>.sql`) for the set-based work: the sources (`FROM`), a Merge (`JOIN`), the Convert mappings (aliases and constants).
2. **A BPMN process** `Dataflow_<Flow>` that runs the SQL one page at a time, calls the **destination process** once per row (multi-instance sub-process) and loops until the last page.
3. The **destination** (the Pega Activity) is converted separately to a process named `Activity_<Name>`.

Script: `scripts/convert_dataflow.py`. Follow the steps in order. The script writes only what a real export has shown and **stops rather than guess**.

## What converts, and what stops

| Pega | Result |
|---|---|
| Source = **Database Table** data set (`Data-Admin-DataSet-DB`) | `FROM <table> <alias>` (the table comes from the data set); the first key of the primary data set is the paging order |
| **Convert** (top-level mode): mapping `.Target <- .Source` or a constant, auto-copy | `source_alias.col AS target`, `'Matched' AS reconstatus`; auto-copy = `alias.*` |
| **Merge**: equality conditions, inner or not inner, conflicts = Primary | `INNER` / `LEFT JOIN <secondary> ON a.k = b.k`; the primary value wins when a property is on both sides |
| Destination = **Activity** | a call activity `Activity_<Name>` per row |
| everything else (stream / Kafka / file / report definition / data flow / abstract source; Filter, Compose, Data Transform, Strategy, Event Strategy, Text Analyzer, Branch, Sub data flow; Case, data set, data flow, abstract destination; embedded Convert) | **exit 1**, see Step 5 |

## Step 1: get the XML and check the type
The rule XML plus the **export folder** (`extract_pega_rap.py` output): the script reads the **data sets** (`other/Rule-Decision-DataSet`), the **properties** (`other/Rule-Obj-Property`, to detect properties on both sides of a Merge) and looks for rules that **run** the flow. `pxObjClass` must be `Rule-Decision-DDF`. Data sets are `Rule-Decision-DataSet`; a queue processor or job scheduler is not a data flow.

## Step 2: run the converter

```
python scripts/convert_dataflow.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_dataflow.py --summary EXTRACTED_FOLDER        # classify every data flow of an export
```
Options: `--column-map FILE`, `--batch-size N` (500), `--parallel`, `--timer-cycle R/PT24H`, `--database TYPE`, `--connection-secret NAME`, `--ack columns,run,join,destination` (or `all`), `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review | wire it (Step 4) |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, then re-run with `--allow-review` |
| **3** | no shapes, or only an abstract source and destination | stop |
| **1** | the flow uses something never seen in a real export, or a data set is missing (JSON `error` says what) | **do not guess**: ask for an export with that feature, then extend the script (Step 5) |

**A first conversion normally ends with exit 2** (column names assumed, trigger unknown, destination not converted yet). `--ack` accepts a group once you have dealt with it: `columns` (DF-R1), `run` (DF-R2, R7, R8), `join` (DF-R3, R5), `destination` (DF-R4). DF-R6 and DF-R9 cannot be acknowledged: fix the SQL by hand.

## Step 3: the generated files

| File | Content |
|---|---|
| `Dataflow_<Flow>.bpmn` | plain start, message start `Dataflow_<Flow>` (and a timer start with `--timer-cycle`) → set `offset = 0`, `batchSize` → **run SQL page** → rows? (none = end) → **for each row: call `Activity_<Name>`** → `offset = offset + batchSize` → full page? (yes = next page, no = end) |
| `<Flow>.sql` | `SELECT alias.*, <mapped columns> FROM <primary> LEFT/INNER JOIN <secondary> ON ... ORDER BY <first key> LIMIT :batchSize OFFSET :offset;` |
| JSON report | `sources`, `converts`, `merges`, `destination`, `knownProperties`, `columnsAssumed`, `references`, `review`, `notes`, `processBinding` |

- On Camunda 8 the SQL runs in the **SQL (JDBC) connector** (`io.camunda:connector-jdbc:1`, element template "Execute SQL Statement on Database"). Set the database type (`--database`) and create the secret named by `--connection-secret` (default `DATAFLOW_DB_URI`) with the JDBC URI. The result expression assumes the connector response variable is named `response`; verify in Modeler.
- The destination receives the row in the variable **`row`** (keys = the lower-cased column names) and the properties the flow maps or joins on (`knownProperties`) as variables of the same names. Other columns are read from `row`.
- **No column names in the export**: Pega's property-to-column mapping is not exported, so the script uses the lower-cased property name and raises DF-R1. Give a mapping file instead: `{"default": {"UTRNumber": "utr_number"}, "tables": {"pr_table": {"Amount": "amt"}}}`.
- The SQL uses `LIMIT / OFFSET` (PostgreSQL, MySQL); other databases need their own paging syntax. If the destination changes the rows that the SQL selects, switch to keyset paging.

## Review items and the answer to each

| Review item | Meaning | What to do |
|---|---|---|
| DF-R1 column names assumed | lower-cased property names are used | check the columns or pass `--column-map` |
| DF-R2 run mode and trigger unknown | Pega stores them in the run options, not in the rule | choose the start (timer, message `Dataflow_<Flow>`, call activity, API), batch size, concurrency |
| DF-R3 Merge is not inner | records without a match continue (LEFT JOIN); a later shape that assumes a match treats them as matched | confirm, or ask whether an inner join was intended (this is how the real flow behaves) |
| DF-R4 destination activity not converted | the called process `Activity_<Name>` does not exist yet | convert the activity first |
| DF-R5 primary precedence | a property exists on both sides; the secondary value is discarded | confirm |
| DF-R6 expression | a Convert mapping is not a property or constant: written as `NULL /* TODO */` | write the SQL expression by hand |
| DF-R7 no failure policy | Pega's failure threshold is a run option | decide retries and what happens to the rest of the run after a failed row |
| DF-R8 nothing runs the flow | no activity, scheduler, queue processor, service or flow mentions it | ask how it is run |
| DF-R9 mapped column also in the table | the SELECT would return that column twice | list the columns explicitly |

## Step 4: wire it in
Start `Dataflow_<Flow>` by the trigger you chose (`processBinding` in the report has the call activity values; a message named `Dataflow_<Flow>` starts it). Convert the destination activity to `Activity_<Name>` and make it **safe to repeat**: Pega may process a record twice after a node failure and a run can be repeated. Keep pages small: rows are held in the variable `rows`.

## Step 5: what the script refuses (exit 1) and how to extend it
Never seen in a real export, so **never generated**: a source other than a Database Table data set (stream, Kafka, file, Decision Data Store, HBase, HDFS, Monte Carlo, social, report definition, data flow, abstract); shapes other than Source, Convert, Merge and Destination (**Filter, Compose, Data Transform, Strategy, Event Strategy, Text Analyzer, Predictive model, Branch, Sub data flow**); a destination other than Activity (**data set, case, data flow, abstract**); an embedded-mode Convert or a page path in a mapping; a Merge whose conflicts go to the secondary, with no condition or a condition that is not two plain properties, or whose secondary input is itself a join; several destinations; shapes that do not lead to the destination. Ask the user for an export that contains the feature, read how Pega stores it (`pyShapes`, `pyConnectors`), add it to `Builder` in the script and add a test. The designed handling of each (SQL `WHERE` for a Filter, nested JSON for Compose, a call activity for a sub data flow, a Kafka consumer for a real-time flow, an external stream processor for an Event Strategy, a decision for a Strategy) is in `references/mapping.md` and `docs/pega-data-flow-to-camunda.md`.

## Gotchas
- **A data flow is not a decision table.** DMN is only for per-record decisions; joins and movement of many records are SQL or ETL.
- The Merge default in the real rule is **not inner**: unmatched records are processed too. This is probably an authoring error; report it, do not fix it silently.
- Pega rule names are case-insensitive; string constants are not.
- Camunda 8 is FEEL only. Variables are limited in size per job (the default limit is 4 MB, to verify for your version): keep `--batch-size` small.
- A process with a message start event can also be started with the create-instance API.

## Verified and unverified
Verified on one real data flow (`ReconcilePaymentsDF`: two Database Table data sets, two Convert shapes, a Merge on `UTRNumber`, an Activity destination `ReconMatch`). Everything in Step 5 and the run modes (batch, real-time, single case) are designed from Pega's documentation only. The generated files were checked for structure (ids, flows, default flows, nested sub-process, diagram, message reference) but **not run on an engine or a database**.

## Reference
`references/mapping.md`: stored fields, mapping tables, exit codes. Design: `docs/pega-data-flow-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Decision-DDF` pipelines (`Database Table` sources + `Convert` + `Merge` + `Activity` destination) into `<Flow>.sql` + `Dataflow_<Flow>.bpmn`. Do **not** use for standalone `Rule-Decision-DataSet`, job schedulers/queue processors (`pega-job-scheduler-to-camunda8`), per-record decisions (`pega-decision-table-to-dmn-camunda8`), or Camunda 7 (`pega-data-flow-to-camunda7`).
- **Upstream skills (inputs & run triggers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Decision-DDF`, `Rule-Decision-DataSet`, `Rule-Obj-Property`, `Rule-Obj-Activity`, and `--export-dir`.
  - `pega-job-scheduler-to-camunda8`, `pega-service-to-camunda8`, & `pega-integration-migration-camunda8`: identify what runs the data flow (`DF-R2`, `DF-R8`: timer, queue, service, or landing page).
- **Downstream skills (to invoke next):**
  - `new-database`: reconcile assumed lower-cased column names (`DF-R1` / `--column-map`), keyset paging, and PostgreSQL/MySQL schemas.
  - `camunda-connectors`, `camunda-c8ctl`, & `camunda-development`: configure the SQL (JDBC) connector (`io.camunda:connector-jdbc:1`, `--database`) and create the `--connection-secret` (`DATAFLOW_DB_URI`) secret.
  - `camunda-bpmn` & `camunda-feel`: wire the trigger (`Start`, `Start_Message`, `--timer-cycle`, or create-instance API) and destination `Activity_<Name>` call activity.
  - `camunda-job-workers`: implement the destination `Activity_<Name>` process/worker (`DF-R4`, must be idempotent).
  - `pega-connector-to-camunda8`, `pega-decision-table-to-dmn-camunda8`, `pega-scorecard-to-camunda8`, & `pega-alternate-stage-to-camunda8`: if extending Step 5 for Kafka/Stream sources, Strategy shapes, or Case destinations.
  - `camunda-process-test`, `view-process`, and `camunda-security-review`: test (CPT), preview `.bpmn`, and run security review.
