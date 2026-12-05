---
name: pega-reports-to-react-charts
description: Converts Pega reports - Report Definitions (columns, functions like @@pxDay, aggregates, group-by, filters with relative dates and parameters, sorting, chart settings), Constellation insights, report-backed data pages and dashboard landing pages - into React chart/table components (Recharts by default, Plotly with --chart-lib plotly), one parameterised SQL query per report, a small Express report API, and sync jobs that fill reporting tables from Camunda 7 or Camunda 8. Use for any Pega report, chart, graph, insight or dashboard migration.
license: Proprietary
compatibility: Python 3.9+. React app needs recharts and/or plotly.js-dist-min + react-plotly.js (Plotly is lazy-loaded); API needs express + pg (PostgreSQL SQL dialect). Uses .claude/skills/pega-ui-foundation/scripts.
metadata:
  version: "1.0.0"
---

# Pega reports / charts -> React (Recharts or Plotly) + SQL + Camunda data

**Chart library:** `--chart-lib recharts|plotly` (default `recharts`) sets `react/chartLib.js`; both renderers are always shipped and a
`<ReportView renderer="plotly"/>` prop overrides it per widget. All Plotly logic is the pure, DOM-free mapper `react/plotlyFigure.js`
(`plotlyFigures(spec, rows, {pal})` -> `{data, layout, config}`; same data shaping, palette and small-multiples rule as Recharts), so the
chart data is checked in Node against the source rows. `react/chart-deps.json` lists the npm packages each renderer needs.

## Run
```bash
python .claude/skills/pega-reports-to-react-charts/scripts/convert_reports.py <xml_out> <out> [--model <edited reporting_model.json>]
```

## Output (`<out>/reports/`)
| File | Use |
|---|---|
| `specs/<ReportId>.json` | columns/group-by/aggregates with stable `key`s, filters, parameters, sort, `chart` (kind, stacked, series, enabled) |
| `reports.sql.json` | one SQL per report and per report-backed data page, `:param` placeholders |
| `reporting_model.json` | Pega class -> table, property -> column. **Edit it, re-run**: your edits are kept |
| `projection_schema.sql` | `CREATE TABLE` for the reporting tables (types from properties) |
| `react/` | `ReportView.jsx` (title, filter captions, parameter inputs, chart/table toggle), `ReportChart.jsx`, `ReportTable.jsx`, `Dashboard.jsx`, `palette.js`, `useReport.js`, `reports/index.js`, `dashboards/*.jsx` |
| `server/` | `reportsRouter.mjs` (`GET /api/reports/:id`, `GET /api/datapages/:name`), `sync-camunda7.mjs`, `sync-camunda8.mjs`, `projection.mjs` |

## Chart mapping (Pega `pyGraphType` -> `chart.kind`)
Column -> vertical bar · Bar -> horizontal bar · Line · Area · Pie (inner radius >= 0.3 -> donut) · Funnel/Pyramid ·
Gauge family -> radial gauge · Combo -> bars + line on ONE axis · Scatter/Bubble · Spark · Map -> table (reported).
Sub-type stacked/segment -> stacked, percent -> 100 %. 2nd group-by -> one series per value (colour fixed per value,
> 8 series fold into "Other"). Several aggregate functions -> small multiples (never two y-axes).
Pega's `pyEnableChart=false` is respected: `<ReportView chartMode="pega">` (default) shows the table;
`chartMode="always"` draws the chart Pega defined. Details: `references/report-mapping.md`.

## Data in Camunda land
Camunda does not keep queryable business data. Reports read a **reporting projection** (one table per Pega class),
filled from process variables (same names as Pega properties):
- Camunda 7: `node server/sync-camunda7.mjs --process <key> --class <PegaClass>` (History REST) - or an ExecutionListener.
- Camunda 8: `node server/sync-camunda8.mjs --process <bpmnProcessId> --class <PegaClass>` (v2 search APIs) - or an exporter.
Serve: `app.use('/api', reportsRouter({ pool, sqlFile: 'reports.sql.json' }))`. Add auth: Pega report privileges are not migrated.

## Rules
- Do not invent charts the business never had: disabled Pega charts are reported (`chart-disabled`), not enabled silently.
- Unknown functions/operators are emitted as `TODO` in SQL and reported - fix in `reporting_model.json` or by hand.
- Status colours stay stable: pass `CASE_STATUSES` as `seriesOrder` (ReportView does).

## Design principle and exit codes (mandatory - read before running or editing)
If something cannot be mapped with certainty the converter **stops or flags it**; it never guesses silently and never
invents business logic, API contracts, configuration or dependencies. Every flag names the **rule**, the **field/method**
and the **exact reason** (`issues.json`, `REVIEW_REQUIRED.md`, `MIGRATION_REPORT.md`).

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | converted; nothing to review | written |
| 1 | conversion error, unsupported rule type, unrecognised Pega structure | not written unless `--allow-review` |
| 2 | human review required | not written unless `--allow-review` |
| 3 | nothing to convert (empty/placeholder rules, or none of this feature) | none |

`--allow-review` writes the files for inspection but never changes the exit code (a reviewed run is still 1 or 2).
Severity -> exit: `error` 1, `defect`/`warning` 2, `info` none. Never treat exit 2 as success: report each flag to the user.
Full catalogue of every flag and how to resolve it: `.claude/skills/pega-ui-foundation/references/review-flags.md`.

Never guessed here: table/column names, SQL dialect and API routes (`reporting-model-assumed` until `reporting_model.json` has
`"reviewed": true` and is passed with `--model`); nested properties (`nested-property-column-assumed`); unknown functions/aggregates/operators
(emitted as `NULL /* TODO */` or omitted, flagged); unknown chart types (shown as a table); Insight defaults (`insight-default-table`).

## Camunda 7 vs Camunda 8 - what differs for reports (apply the column that matches the target)
Specs, SQL, the report API and the React charts are identical. Neither engine keeps queryable business data, so the reporting tables are required in both. Only the sync job differs.

| | Camunda 7 | Camunda 8 |
|---|---|---|
| Sync script | `server/sync-camunda7.mjs --process <key> --class <PegaClass>` | `server/sync-camunda8.mjs --process <bpmnProcessId> --class <PegaClass>` |
| Source | History REST `/history/process-instance`, `/history/variable-instance` | `POST /v2/process-instances/search`, `POST /v2/variables/search` |
| Variable values | typed objects (`Json` is a string to parse) | JSON strings to parse |
| Retention | history cleanup per engine config | history kept for a limited time by the cluster: sync before it expires |
| Real-time alternative | ExecutionListener writing the row | exporter or a job worker at each stage writing the row |

Rules for the implementing agent:
- Keep process variable names equal to the Pega property names; `reporting_model.json` maps them to columns.
- Do not query the engine from React; React calls `/api/reports/:id`.
- Any BPMN you add around the sync (timer, service task) must use the target's vocabulary: `camunda:` attributes and JUEL for Camunda 7, `zeebe:` elements and FEEL for Camunda 8 - never both in one file.
- Written next to the output: `reports/CAMUNDA_NOTES.md`.

## Checklist
- [ ] `reporting_model.json` reviewed (table/column names of your store), re-run
- [ ] every `warning` in issues.json (SQL TODOs) resolved
- [ ] projection sync chosen per Camunda version; report-backed data pages served for SurveyJS `choicesByUrl`
- [ ] chartMode decided with stakeholders (Pega shows disabled charts as tables)
