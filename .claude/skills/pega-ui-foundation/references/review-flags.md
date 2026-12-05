# Design principle, exit codes and the flag catalogue

## Contents

- The principle (mandatory)
- Exit codes (every converter script and `run_ui_migration.py`)
- Where to read the flags
- What is never guessed (and what is done instead)
- Flag catalogue (every kind the scripts can raise)
- Writing a new converter or flag (rules for implementers)

## The principle (mandatory)
When a converter meets something it **cannot map with certainty**, it must **stop or flag it**. It never guesses silently.
It never fabricates missing business logic, API contracts, configuration or dependencies. Semantic correctness, security,
maintainability and traceability come before conversion coverage.
Every flag names: **the affected rule**, **the field / method / step inside it**, and **the exact reason**.

## Exit codes (every converter script and `run_ui_migration.py`)
| Code | Meaning | Converted files |
|---|---|---|
| **0** | Converted successfully; nothing to review | written |
| **1** | Conversion error, unsupported rule type, or unrecognised Pega structure (also: bad input, extraction failure, records/files that could not be decoded) | **not written** unless `--allow-review` (exit code stays 1) |
| **2** | Human review required (an assumption, a defect in the Pega rule, or a missing contract) | **not written** unless `--allow-review` (exit code stays 2) |
| **3** | Nothing to convert: empty or placeholder Pega rule(s), or the application has none of this feature | none |

* Severity -> code: `error` -> 1; `defect` and `warning` -> 2; `info` is only recorded (no effect on the code).
* Overall (pipeline) code is the worst step: 1 > 2 > 0 > 3. It is 3 only when every step found nothing to convert.
* `--allow-review` writes the converted files **for inspection**. The exit code is never changed by it, so automation can
  never mistake a reviewed-but-unresolved run for a clean one. The files then carry the flags in `issues.json` and
  `REVIEW_REQUIRED.md`; resolve them before deploying.
* Output with no `--allow-review` and exit 1/2: only `issues.json`, `REVIEW_REQUIRED.md` (and, for reports, the proposed
  `reporting_model.json`) are written, so there is something to review. Stale output from an earlier run is removed.
* Extraction gate: records/files that could not be decoded (`records_quarantined`, `bins_failed`, `roundtrip_mismatches`)
  stop the pipeline with exit 1 before any converter runs; unverifiable bookkeeping (`records_not_in_contents_txt`,
  `contents_txt_not_found_in_bins`, `xml_instance_files_copied_unconverted`, `schema_xml_not_well_formed`) gives exit 2.
  `--allow-review` lets the converters continue on the records that did decode.

## Where to read the flags
`<out>/<feature>/issues.json` (machine-readable: `exit_code`, `files_written`, and per flag `severity`, `action`, `kind`,
`rule`, `where`, `reason`), `<out>/<feature>/REVIEW_REQUIRED.md` (table), `<out>/MIGRATION_REPORT.md` (all features).

## What is never guessed (and what is done instead)
| Would-be guess | What the skills do |
|---|---|
| Unknown Pega control -> a "similar" SurveyJS type | error `unmapped-control`; read-only placeholder only; add a row to `control_map.json` after checking a real sample |
| Documentation-only control mapping (never seen in a real export) | warning `control-mapping-unverified` per form and control |
| Pega Survey (PegaQ) property names | warning `pegaq-unverified` on every converted PegaQ page; `pegaq_discovery.json` lists what was not understood |
| Condition that cannot be expressed in the target | warning; the condition is NOT applied; the translator refuses `IGNORE CASE` instead of making it case-sensitive |
| Unknown report function / aggregate / operator | `NULL /* TODO */` or the filter left out, plus a warning - never a plausible-looking value |
| Unknown chart type | shown as a table, plus a warning - never "a bar" |
| Table/column names, SQL dialect, API routes | warning `reporting-model-assumed` until `reporting_model.json` has `"reviewed": true` |
| Data-page HTTP endpoint behind choices/tables | warning `datapage-endpoint-assumed` (Pega only defines the data page name) |
| Camunda process id of a case type | warning `process-key-assumed` until `--process-key Class=processId` is given |
| Permissions granted to groups | warning `authorization-set-assumed` (Pega access roles are not translated) |
| Recipient of a mail | warning `recipient-unresolved` / `party-role-assumed`; no address is invented |
| Display format of mail values | warning `merge-field-format-assumed`; values print as stored until `fmt()` is agreed |
| Work routed to a named person | defect `hard-coded-operator`; the task is left unassigned, no group invented |
| Assignment with no readable routing | warning `assignment-unresolved`; no group or assignee invented |
| Mail guard / schedule defects in the Pega app | defects reported; nothing generated for a never-sent mail; the stored guard is reported with the probable intended one |

## Flag catalogue (every kind the scripts can raise)
Columns: severity (-> exit) | what triggered it | how to resolve.

### Extraction / generic (pipeline, `pegaxml`)
| Kind | Sev | Trigger | Resolve |
|---|---|---|---|
| `rule-not-converted` | error (1) | an unexpected exception while converting one rule (message names rule, exception, code line) | send the rule XML to the skill owner; re-run with `PEGA_UI_STRICT=1` for the traceback |
| `xml-unreadable` | error (1) | an extracted XML file could not be parsed | re-extract; check `extraction_audit.json` |
| extraction `records_quarantined` / `bins_failed` / `roundtrip_mismatches` | error (1) | a record/file could not be decoded or verified | see `failed/` and `extraction_audit.json -> problems`; extend the decoder if it is a new Pega layout |
| extraction `records_not_in_contents_txt`, `contents_txt_not_found_in_bins`, `xml_instance_files_copied_unconverted`, `schema_xml_not_well_formed` | review (2) | the export's own record list does not match what was decoded | confirm the export is complete |

### Questionnaires
| Kind | Sev | Trigger | Resolve |
|---|---|---|---|
| `unmapped-control` | error | a view/section control not in `control_map.json` (Constellation or legacy) | check a real sample, add the mapping |
| `pegaq-unknown-mode` | error | a Pega Survey answer mode not understood | extend the alias table / control map |
| `control-mapping-unverified` | warning | control mapped from documentation only | confirm rendering, validation, stored value |
| `control-from-property-type` | warning | a legacy cell names no control; type taken from the property type | confirm |
| `pegaq-unverified` | warning | any converted Pega Survey page/flow | compare `pegaq_discovery.json` with the rule |
| `pegaq-branching` | warning | question-page order taken from flow shapes; branch conditions not converted | add page `visibleIf` |
| `pegaq-complex-empty` | warning | a complex question yielded no rows/columns | check the rule; add alias names |
| `pegaq-question-missing` | warning | a question page references a question not in the export | restore the question or drop it |
| `pegaq-unhandled-classes` | warning | Pega Survey rule classes present but not converted | convert by hand or extend |
| `pegaq-view-mismatch` | warning | a PegaQ question page and its sibling Constellation view give different questions/labels/choices (the view is used) | decide which is right; extend the PQ alias table if the PegaQ side is the incomplete one |
| info: `pegaq-matches-view` | info | the independent PegaQ path reproduces the sibling view exactly (alias table proven on this export) | none |
| `condition-not-translated` | warning | a visibility/required/readOnly condition cannot be expressed in SurveyJS (the condition is not applied) | write the SurveyJS expression |
| `choices-missing` | warning | no picklist, field values or data page found | add choices or a data source |
| `datapage-endpoint-assumed` | warning | choices/rows come from a data page; the HTTP endpoint is our assumption | implement and confirm `/api/datapages/<D_name>` |
| `property-not-defined` | warning | form field has no property rule in the export | typo, or defined in a built-on app: verify |
| `view-not-found` | warning | a referenced view is not in the export | restore it |
| `task-without-form` | warning | an assignment's screen produced no form | convert it or confirm it is not a form |
| `assignment-unresolved` | warning | no work basket/operator route readable | decide the assignment |
| `hard-coded-operator` | defect | work routed to one named person | decide a group or the case creator |

### Correspondence
| Kind | Sev | Trigger | Resolve |
|---|---|---|---|
| `fidelity-parse`, `fidelity-react`, `fidelity-react-build` | error | the generated component differs from the Pega template / cannot be built | fix the converter or the template; do not deploy |
| `fidelity-source-malformed` | warning | stored Pega HTML is malformed; converted to its well-formed reading | review the rendered mail once |
| `template-markup` | warning | content not carried over (comments, `<script>`, `on*`, unknown `pega:` tags, ignored attributes) | re-add manually if needed |
| `merge-field-not-defined` | warning | merge field has no property rule in the export | verify the field |
| `merge-field-format-assumed` | warning | date/number value printed as stored; Pega's display format is not in the template | agree the format, implement `fmt()` |
| `when-not-translated` | warning | a When rule cannot be translated to JavaScript | implement it in `conditions.js` |
| `guard-not-translated` | warning | a send guard cannot be expressed in JUEL/FEEL (TODO only in the BPMN) | write the gateway condition |
| `subject-not-translated` | warning | the Subject expression cannot be translated | write the subject |
| `recipient-unresolved` | warning | recipient is not a literal/property/known Param/party role | configure the recipient |
| `party-role-assumed` | warning | recipient is a work-party role; the party structure is assumed | store the party e-mail in the process |
| `send-unknown-template` | warning | a send step names a template not in the export, or empty | restore the template |
| `notification-not-implemented` | warning | a Pega notification rule has no generated implementation | build in-app/push delivery |
| `inbound-email-service-not-implemented` | warning | a Pega e-mail service (incoming e-mail starts work / an activity) has no generated implementation | choose the inbound mechanism (Camunda 8 inbound e-mail connector, or a poller + message correlation) |
| `send-guard-mismatch` | defect | a step is guarded by another template's When | decide the intended guard |
| `scheduled-activity-sends-nothing` | defect | scheduled activity sets a subject but never sends | decide whether the mail should exist |
| info: `empty-template`, `notification-stub`, `template-never-sent`, `scheduler-disabled`, `fidelity-react-skipped` | info | placeholder / unused / disabled / test not run | none |

### Reports
| Kind | Sev | Trigger | Resolve |
|---|---|---|---|
| `reporting-model-assumed` | warning | table/column names, dialect, API routes are proposals | review `reporting_model.json`, set `"reviewed": true`, pass `--model` |
| `nested-property-column-assumed` | warning | a nested/embedded property flattened into one column | verify the data source (association/embedded page) |
| `sql-function`, `sql-field`, `sql-aggregate`, `sql-operator` | warning | no SQL mapping; emitted as `NULL /* TODO */` or the filter omitted | implement in SQL |
| `sql-filter-logic` | warning | filter logic does not match the filter labels; all filters ANDed | write the intended logic |
| `chart-type` | warning | Pega chart type without a mapping; shown as a table | choose a chart |
| `insight-aggregation`, `insight-filter` | warning | an Insight aggregation/filter not understood (not applied) | implement |
| `insight-default-table` | warning | an Insight without columns: the default columns were chosen by the converter | confirm or replace |
| info: `chart-disabled`, `datapage-not-report` | info | chart disabled in Pega; data page not report-backed | none / implement the endpoint |

### Portals
| Kind | Sev | Trigger | Resolve |
|---|---|---|---|
| `process-key-assumed` | warning | no `--process-key` for a case class; id derived from the class name | pass `--process-key Class=processId` |
| `authorization-set-assumed` | warning | permissions of the generated groups are a proposal | review the identity seeds |
| `object-privileges` | warning | class privileges exist; only listed, not enforced | enforce in the APIs |
| `nav-not-migrated` | warning | a nav item has no React equivalent (placeholder page generated) | build, drop or map |
| `nav-visibility-unresolved` | warning | a nav "visible when" cannot be translated; item generated always visible | decide visibility |
| `portal-unreachable` | warning | no access group/persona grants the portal | confirm it is unused |
| `traditional-portal` | warning | harness-based portal; navigation lives in sections | map manually |
| `roles-blob` | warning | roles undecoded (old extractor); guessed from orphan strings | re-extract with the fixed extractor |
| `personal-data` | warning | operator id is an e-mail address and goes into the seed | confirm consent |
| `hard-coded-operator` | defect | flow routes to one named person | decide a group |
| info: `design-time-portal`, `workbaskets-skipped`, `portal-header` | info | excluded studios / other apps' baskets | none |

## Writing a new converter or flag (rules for implementers)
1. Anything not mapped with certainty -> `issues.add(severity, kind, reason, rule, where=...)`; never a silent fallback.
2. `rule` = the Pega rule (`Rule.ref()` or a descriptive string); `where` = field / method / step; `reason` = the exact why.
3. Do not emit a plausible default (a column, a type, an id, a permission). Emit an explicit TODO/placeholder and flag it.
4. Write output into the staging directory only; call `PX.finalize(...)` so the exit code and `--allow-review` gate apply.
5. Add the kind to this catalogue (a test fails if a kind used in the code is missing here).
