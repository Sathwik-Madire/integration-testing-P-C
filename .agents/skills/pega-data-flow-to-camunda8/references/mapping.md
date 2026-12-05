# Pega data flow → Camunda 8: mapping reference

Legend: ✔ seen in a real export (`ReconcilePaymentsDF`) · 📖 from the Pega help · ◐ assumed or designed, never seen.

## 1. Stored fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pxObjClass` ✔ | `Rule-Decision-DDF` | other → exit 1 |
| `pyModelProcess.pyShapes` ✔ | group of shapes keyed `Source`, `Convert1`, `Merge1`, `Destination` | each shape by `pxObjClass` |
| `pyModelProcess.pyConnectors` ✔ | group of `pyFrom` → `pyTo` (+ `pyType = Primary`) | the graph; the destination's input chain is built backwards |
| shape `Data-MO-DDF-Source` ✔ | `pySourceType = Data set`, `pyMOName`, `pyInputClass` | `FROM`; other source types → exit 1 |
| data set `Data-Admin-DataSet-DB` ✔ | `pyConfiguration.pyTableName`, `pyKeys[].pyKey` | table name; first key = paging order; other `pyType` → exit 1 |
| shape `Data-MO-DDF-Convert` ✔ | `pyMode = toplevel`, `pyDoAutoCopy`, `pyOutputClass`, `pyMappings[]` (`pyLeftExpr` = target, `pyRightExpr` = source) | select list; `embedded` → exit 1; auto-copy off drops `alias.*` |
| shape `Data-MO-DDF-Merge` ✔ | `pyPrimaryInputSubscript`, `pyMergeConditions[]`, `pyIsInnerJoin`, `pyUsePrimaryPathForConflicts = Primary` | `LEFT` / `INNER JOIN`; `Secondary` → exit 1 |
| shape `Data-MO-DDF-Destination` ✔ | `pyDestinationType = Activity`, `pyRuleName` | call activity `Activity_<name>`; other types → exit 1 |
| other shape classes ◐ | Filter, Compose, Data Transform, Strategy, Event Strategy, Text Analyzer, Branch ... | exit 1 |
| `Rule-Obj-Property` (class + name) ✔ | which properties exist on a class | detects a property on both sides of a Merge, and a mapped column that also exists in the table |
| `Rule-Obj-Activity` ✔ | the destination | `activityInExport` in the report |
| run options (`Data-Decision-DDF-RunOptions`) | mode, threads, failure threshold, pre/post activities | **not in the rule export**: DF-R2, DF-R7 |

## 2. Mapping
| Pega | Camunda 8 |
|---|---|
| Source data set | `FROM <table> s` (the next sources get `t`, `u` ...) |
| Convert mapping `.A <- .B` | `<alias>.<col of B> AS a` |
| Convert mapping to a constant | `'text' AS a`, `5 AS a`, `TRUE AS a` |
| Convert auto-copy | `alias.*` |
| Convert mapping with another expression | `NULL /* TODO translate */` + DF-R6 |
| Merge, `pyIsInnerJoin = false` | `LEFT JOIN`, DF-R3 |
| Merge, `pyIsInnerJoin = true` | `INNER JOIN` |
| Merge condition `.A == B` | `a_col = b_col` (AND for several conditions) |
| Merge, secondary property also on the primary class | the secondary value is dropped, DF-R5 |
| Destination Activity | multi-instance sub-process over `rows`, call activity `Activity_<name>` |
| Run (landing page, API, scheduler, queue) | start, message `Dataflow_<Flow>`, timer start (`--timer-cycle`) |
| Failed-record threshold, resume, progress | not generated: DF-R7; incidents and process variables |

## 3. The generated process (8)
| Element | Content |
|---|---|
| `Start`, `Start_Message`, `Start_Timer` | none start (call activity), message start, optional timer start |
| `Task_Init` | output mappings `offset` = `=0`, `batchSize` = `=N` |
| `Task_Query` | SQL connector task (`io.camunda:connector-jdbc:1`), `data.variables` = `={batchSize: batchSize, offset: offset}`, result `={rows: response.resultSet}` |
| `Gateway_Rows` | no rows: `=count(rows) = 0` → End; default → the sub-process |
| `SubProcess_Rows` | multi-instance over `rows`, element `row`, sequential (or parallel with `--parallel`): `zeebe:loopCharacteristics inputCollection="=rows" inputElement="row"` |
| `Call_Destination` | `zeebe:calledElement` with input mappings `=row` and `=row.<column>` for each known property |
| `Task_Next` | output mapping `offset` = `=offset + batchSize` |
| `Gateway_More` | full page: `=count(rows) = batchSize` → next page; default → End |

## 4. Not converted (designed in `docs/pega-data-flow-to-camunda.md`)
| Pega | Camunda |
|---|---|
| Filter | SQL `WHERE` or a gateway |
| Compose | SQL join with a nested result |
| Data Transform shape | the converted data transform |
| Branch, Sub data flow | parallel branches; a called process |
| destination Case / data set / data flow | a process started per row; SQL `INSERT` / `MERGE`; a called process |
| real-time Kafka / Stream source | Kafka consumer (C8 Kafka connector) and a message-driven process |
| Strategy, Event Strategy, Text Analyzer | decision / external stream processor / external service |
| Decision Data Store, HBase, HDFS, Interaction History, Adaptive, VBD | external stores; not converted |
| distribution across nodes, snapshots, progress page | worker concurrency; idempotent destination; Cockpit / Operate |

## 5. Exit codes
| Code | Situations |
|---|---|
| 2 | DF-R1 columns assumed · DF-R2 run mode / trigger · DF-R3 not-inner merge · DF-R4 destination not converted · DF-R5 primary precedence discards values · DF-R6 expression · DF-R7 no failure policy · DF-R8 nothing runs the flow · DF-R9 duplicate column |
| 3 | no shapes; or only an abstract source and destination |
| 1 | not readable / wrong type · `--export-dir` missing · bad `--batch-size` / column map · source not a Database Table data set (or data set missing) · shape other than Source / Convert / Merge / Destination · destination other than Activity · embedded Convert, page path, non-equality or missing merge condition, secondary precedence, secondary input that is a join · not exactly one destination, a cycle, shapes that do not reach the destination · generated file invalid |
