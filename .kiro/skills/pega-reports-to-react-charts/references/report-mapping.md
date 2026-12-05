# Pega report definition -> spec + SQL

## Where things are in the XML
| Need | Path in Rule-Obj-Report-Definition |
|---|---|
| list columns | `pyContent/pyFields/pyListFields/page` (`pyFieldName`, `pyFieldLabel`, `pySortOrder`, `pySortType`) - fallback `pyUI/pyBody/pyUIFields` |
| group-by | `pyContent/pyFields/pyGroupBy/page/pyGroupByField` |
| aggregates | `pyContent/pyFields/pyAggregate/page` (`pyAggregateFunction`, `pyAggregateField`) |
| filters + logic | `pyContent/pyFilters/pyFilter/page` (`pyFilterName`, `pyFilterOperation`, `pyFilterValue`, `pyLogicLabel`, `pyCaseInsensitive`), `pyFilterLogic` |
| parameters | `pyContent/pyParameters`, `pyParameters` |
| limits | `pyContent/pyMaxRecords`, `pyUI/pyUserInteractions/pyPagingParams/pyPageSize` |
| chart | `pyUI/pyChart` (`pyGraphType`, `pySubType`, `pyEnableChart`, `pyLegendEnable`, `pyPie/pyInnerRadius`, `pyXY/pyDataAxis/../pyUIDataAxisList`) |

## SQL translation (PostgreSQL)
| Pega | SQL |
|---|---|
| `@@pxDay/pxWeek/pxMonth/pxQuarter/pxYear/pxHour/pxDayOfWeek(.x)` | `date_trunc('day',x)::date`, ..., `to_char(x,'YYYY-MM')`, `extract(...)` |
| COUNT, SUM, AVG, MIN, MAX, COUNT DISTINCT | same (COUNT without field -> `count(*)`) |
| `=` with `Last N Days/Weeks/Months/Years`, `Next N ...`, `Today`, `Yesterday`, `This/Last/Next Week/Month/Quarter/Year` | half-open range on the column |
| `=, !=, >, <, >=, <=` | same |
| StartsWith / NotStartsWith / EndsWith / Contains / NotContains | `LIKE` / `NOT LIKE` with `%` |
| In / NotIn, Between, IsNull / IsNotNull | same |
| `Param.X` | `:X` -> `$n` at runtime |
| `pyCaseInsensitive=true` | `lower(col) ... lower(value)` |
| filter logic `A AND (B OR C)` | substituted with the filter SQL |
| anything else | `TRUE /* TODO operator */` + warning |

Standard properties map to readable columns (`pyID`->case_id, `pyStatusWork`->status, `pxCreateDateTime`->created_at,
`pxUpdateDateTime`->updated_at ...); others to snake_case. All of it lives in `reporting_model.json`.

## Insights (Constellation)
`Rule-UI-Insight.pyContent` JSON: `query.columns` (with `aggregation`), `query.groups`, `query.filters`, `visualization.type`.
An insight with no columns/groups is Pega's default case list -> table of ID, label, status, created, created by.
Landing pages (`Rule-UI-View` type `landingpage`) with Insight widgets -> `react/dashboards/<Page>.jsx`.
