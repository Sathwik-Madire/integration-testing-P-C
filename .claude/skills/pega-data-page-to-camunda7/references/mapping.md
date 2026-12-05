# Pega data page → Camunda 7: mapping reference

Legend: ✔ seen in a real export (16 Thread-scope data pages) · 📖 from the Pega help (7.3.1 / 7.4 / 8.5) · ◐ assumed or not verified.

## 1. Rule fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pyRuleName` ✔ | page name (`D_BankStatement`) | process variable `D_BankStatement`; process ids `LoadData_<page>`, `Save_<page>` |
| `pyScope` ✔ | `thread` (seen); `requestor`, `node` (assumed words) | cache design (§2) |
| `pyStructure` ✔ | `page` or `list` | one object / an array in the variable |
| `pyParameters[]` ✔ | name, type, direction, required | process variables with the same name |
| `pyDataSourceList[]` ✔ | sources (exactly one is converted) | the lookup task |
| ↳ `pyDeclarePagesDataSource` ✔ | `ObjOpen`, `ReportDefinition`, `Connector`, `DataTransform` | §3 |
| ↳ `pyLoadActivity` ✔ | `pxCallObjOpen`, `pxCallRetrieveReportData`, `pxCallConnector`, `pxCallDataTransform` | used when the type is blank |
| ↳ `pyLookupName`, `pyLookupClassName`, `pyClassKeyValueList[]` ✔ | Lookup class and key (`UTRNumber = param.UTRNumber`) | SQL table and `WHERE` |
| ↳ `pyLoadReportDefinition`, `pyConnectorName`, `pyDTName` ✔ | the source rule | named in the worker header and the review item |
| ↳ `pySourceWhen` ✔ | `Always` | anything else → exit 1 |
| ↳ `pyIsRequired` ✔ | the source must succeed | recorded; decide what a failure does |
| `pyRefreshStrategy` ✔ | `never` | anything else → exit 1 |
| `pyRefreshOncePerInteraction` ✔ | reload once per interaction | note (§4) |
| `pyRefreshDataPageAfterSave` ✔ | refresh after save | note: call with `--reload always` after the save |
| `pyEditable` ✔ | editable page | note; Node + editable → exit 1 |
| `pyDataPageSaveOptionList[]` ✔ | savable (`simplesave`) | `Save_<page>.bpmn` placeholder; other types → exit 1 |
| `pyPostActivity*` ◐ | post-load activity | review item if populated |

## 2. Scopes (📖 Pega definition.htm / loadmanagement.htm)
| Scope | Pega behaviour | Camunda design | Script output |
|---|---|---|---|
| Thread | page per thread; created on first access; removed at logout; one instance per parameter value (up to 1000 per thread by default, 7.4) | process variable, lazy lookup, guard | `LoadData_<page>`: guard + SQL connector (Lookup) or worker placeholder |
| Requestor | shared by all threads of a user session; with "Clear pages after non-use" removed when no thread uses it; editable allowed | R1 treat as Thread · R2 cache in the worker keyed by `userId + parameters` · R3 load once at the UI/API edge and pass as a start variable · R4 session process (not recommended). Editable: a real store | cached worker task, exit 2 |
| Node | shared by every user on the node; **read-only only**; load security by the **Access group**; refresh by "Reload if older than" or an explicit clear that synchronizes all nodes (up to 5 minutes); default idle time 86400 s | static small data → **DMN**; dynamic → shared cache (Caffeine/Redis) with time-to-live, idle expiry, eviction endpoint; Access group → worker service identity | cached worker task, exit 2 |

### Worker contract (cached lookup and placeholders)
- **Camunda 7 external task topic:** `datapage-<page>` (save: `datapage-save-<page>`). Input parameter `datapage` = JSON: `page`, `variable`, `scope`, `structure`, `source`, `sourceRule`, `parameters`, and for Requestor/Node a `cache` object (`key`, `ttlSeconds`, `idleExpirySeconds`, `evictionTopic`, `securityContext`); for a Lookup also `table`, `sql`, `variables`.
- **Input:** the process variables (the parameters).
- **Output:** complete the task with the variable `<page>` (a map for `page`, a list for `list`) and, when there are parameters, `<page>_key` (the parameter values joined by `|`; the JUEL guard compares it with the current values).
- **Cache (Requestor/Node):** key = the `cache.key`; refresh when older than the time-to-live; expire after the idle time; evict on `datapage.evict.<page>`.

## 3. Sources
| Source | Pega | Camunda 8 | Status |
|---|---|---|---|
| Lookup `ObjOpen` | open one record by key; page structure only | **external task** worker running the SQL from the `datapage` parameter (Camunda 7 has no database connector), or a Java delegate | ✔ |
| Report Definition | list structure only | worker placeholder (report converter missing) | ✔ |
| Connector (REST) | request/response data transforms | worker placeholder (connector rule converter missing); later the HTTP connector (`http-connector`) or the worker | ✔ |
| Data Transform | populates the page | worker placeholder | ✔ |
| Activity | creates and fills the page | worker placeholder | 📖 name assumed |
| several sources with when rules | the last is "Otherwise"; the highest true one wins | gateway chain: not implemented, exit 1 | 📖 |

## 4. Refresh strategy (📖 loadmanagement.htm; only `never` is stored in the real pages)
| Pega option | Applies to | Camunda |
|---|---|---|
| Reload once per interaction | Thread, Requestor | call `LoadData` at the start of each user task that reads the page, with `--reload always` |
| Do not reload when (when rule) | all | gateway on the when rule's condition before the lookup |
| Reload if older than (days/hours/minutes/seconds) | all | store `<page>_loadedAt`; reload when `now() - loadedAt` exceeds the interval; for a cache: time-to-live |
| Clear pages after non-use | Requestor, Node (read-only) | cache idle expiry |
| Explicit clear | all | set the variable to null, or call the eviction endpoint |
| `never` ✔ | – | load once per process instance (guard on null/parameters) |

## 5. DMN route (static reference data)
| CSV / option | Becomes |
|---|---|
| header row | column names (outputs sanitized to letters, digits, `_`) |
| `--key COL[=PARAM]` | decision-table **input** `PARAM` (default `COL`); unary test = the cell value |
| other columns | decision-table **outputs** |
| value types | all numeric → `number`; all true/false → `boolean`; otherwise `string` (quoted) |
| page structure | hit policy **FIRST**: one row (object) |
| list structure | hit policy **COLLECT** (no aggregation): every matching row (array); no key → every row |
| no key at all | a dummy input `true` and `-` in every rule |
| result variable | `<page>`; Camunda 7: `mapDecisionResult` `singleResult` (a map) / `resultList` (a list) |

## 6. Exit codes
| Code | Situations |
|---|---|
| 2 | Requestor or Node scope · editable Requestor page · source other than Lookup (placeholder) · assumed source/scope names · savable page · post-load activity · static page that is editable/savable |
| 3 | no data source |
| 1 | not readable XML / not `Rule-Declare-Pages` · no name · unknown scope · structure not page/list · refresh strategy other than `never` · several sources · a source condition other than `Always` · unknown source type · Lookup without a key · Node + editable · save option other than `simplesave` · bad CSV, `--key` problems · generated files invalid |

## 7. Not converted
Source conditions and several sources, refresh intervals and the when-rule reload condition (designs above), error behaviour (not documented in Pega), simulated sources, post-load activity logic, the source rules themselves (report definitions, connector rules, data transforms, activities), pagination of list pages.

## 8. Camunda 7 differences in the generated files
| Topic | Camunda 7 |
|---|---|
| Lookup | external task worker (no database connector) |
| Guard | JUEL: `${execution.getVariable('<page>') == null || execution.getVariable('<page>_key') != <joined parameter values>}` |
| Calling process | `camunda:calledElement` with `camunda:in` / `camunda:out` for all variables |
| DMN (static data) | output entries `expressionLanguage="feel"`; types `double` / `integer` / `string` / `boolean`; no `number` |
| History | `camunda:historyTimeToLive` on the processes and the decision |
| Platform stamp | `Camunda Platform` |
