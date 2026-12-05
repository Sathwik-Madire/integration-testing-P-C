# Integration guide: Pega UI migration skills (Questionnaire, Correspondence, Reports, Portals)

## Contents

- [0. Five-minute start](#0-five-minute-start)
- [1. What this package does, and what it does not](#1-what-this-package-does-and-what-it-does-not)
- [2. Folder map](#2-folder-map)
- [3. Data flow: from the Pega zip to Camunda](#3-data-flow-from-the-pega-zip-to-camunda)
- [4. Getting the data out of the zip](#4-getting-the-data-out-of-the-zip)
- [5. Running it](#5-running-it)
- [6. Output reference (per feature)](#6-output-reference-per-feature)
- [7. Camunda 7 vs Camunda 8](#7-camunda-7-vs-camunda-8)
- [8. Wiring it into the merged system](#8-wiring-it-into-the-merged-system)
- [9. Conventions to agree with the other teams (this is where merged pieces break)](#9-conventions-to-agree-with-the-other-teams-this-is-where-merged-pieces-break)
- [10. Overlaps to decide before merging](#10-overlaps-to-decide-before-merging)
- [11. Extending](#11-extending)
- [12. Testing](#12-testing)
- [13. Findings and how to report them](#13-findings-and-how-to-report-them)
- [14. Security and privacy](#14-security-and-privacy)
- [15. Environment variables](#15-environment-variables)
- [16. Known limits and what is NOT verified (tell stakeholders)](#16-known-limits-and-what-is-not-verified-tell-stakeholders)
- [17. Troubleshooting](#17-troubleshooting)
- [18. Reference results (what "good" looks like)](#18-reference-results-what-good-looks-like)
- [19. Integrator checklist](#19-integrator-checklist)


For: the engineer merging these skills into the larger Pega-to-Camunda skill set.
Target engines: **Camunda 7 and Camunda 8**. UI: **React**; forms: **SurveyJS** (never Camunda Forms).

---

## 0. Five-minute start

```bash
# 1. one command: Pega RAP zip -> XML -> all four features -> report
python skills/pega-ui-foundation/scripts/run_ui_migration.py <RAP.zip> out --camunda 7      # or 8, or both

# 2. read the result
out/MIGRATION_REPORT.md          # start here: counts, findings graded error/defect/warning/info
out/<feature>/CAMUNDA_NOTES.md   # rules for the Camunda version you chose
out/<feature>/issues.json        # same findings, machine-readable

# 3. prove it on your machine
python tests/run_tests.py --rap <RAP.zip> --node-modules <dir>
```

**Important - the design principle changes what a default run does.** Whatever cannot be mapped with certainty is flagged, and
**no converted file is written while anything needs review** (exit 2) or failed (exit 1). A real application almost always has
something to review, so the first run usually ends like this:
```
EXIT 2 - human review required. No converted file was written; fix/accept the flags or re-run with --allow-review.
```
That is correct behaviour, not a failure of the tool. Read `out/<feature>/REVIEW_REQUIRED.md` (rule, field/method, exact reason for
each flag), then either resolve the flags or run with `--allow-review` to write the files for inspection. The exit code stays 2
(or 1) even then, so a CI job can never mistake an unreviewed run for a clean one. See section 5.3 and
`skills/pega-ui-foundation/references/review-flags.md`.
Python 3.9+, **standard library only**. Node 18+ is only needed for the e-mail fidelity test, the workers and the React runtime tests.

If you read nothing else, read: section 3 (data flow), section 7 (Camunda 7 vs 8) and section 9 (conventions to agree with the other teams).

---

## 1. What this package does, and what it does not

| In scope (this package) | Out of scope (other teams / not generated) |
|---|---|
| **Questionnaire**: forms, question pages, flow-action screens -> SurveyJS JSON + user-task wiring | The full case process (stages, flows, gateways) as BPMN. We emit only the user-task / send-task snippets to paste in. |
| **Correspondence**: Pega e-mail/SMS templates -> React components; where/when each is sent; workers | Decision rules (decision tables/trees, scorecards), declarative rules, data flows/data sets |
| **Reports**: report definitions, insights, charts -> React charts, SQL, report API, data sync | Data page implementations beyond report-backed ones (endpoints are listed, you implement them) |
| **Portals**: role-based portals, personas, access groups, work queues -> React shell + Camunda identity seeds | Integrations (connectors/services), job-scheduler logic beyond a timer snippet, SLA durations (not in the export) |

Pega rule classes read per feature are listed in `skills/pega-ui-foundation/references/pega-xml-cheatsheet.md`.

---

## 2. Folder map

```
pega-ui-migration-skills/
  INTEGRATION_GUIDE.md                 <- this file
  README.md, REPORT.md                 overview / what was built and verified
  skills/                              agentskills.io skills: copy these five folders together
    pega-ui-foundation/                ENTRY POINT + shared code
      SKILL.md
      scripts/
        run_ui_migration.py            ONE command (extract + 4 converters + report)
        pega_zip_parser.py            Pega RAP decoder (fixed copy of the team extractor)
        pegaxml.py                     shared XML access layer + expression translator
        bpmn.py                        Camunda 7 / 8 BPMN element builders + CAMUNDA_NOTES writer
      references/                      camunda-7-vs-8.md, extraction-accuracy.md, pega-xml-cheatsheet.md
    pega-questionnaire-to-surveyjs/    scripts/convert_questionnaires.py, control_map.json; assets/react/*; references/
    pega-correspondence-to-react-email/ scripts/convert_correspondence.py, pega_html.py, verify_correspondence.py; assets/worker/*, assets/react/*
    pega-reports-to-react-charts/      scripts/convert_reports.py; assets/react/*, assets/server/*; references/
    pega-portals-to-react/             scripts/convert_portals.py; assets/react/*, assets/identity/*
  tests/                               run_tests.py, robustness_tests.py, build_fixtures.py, node_checks.jsx
  reference-output/HSBCPaym/           real output of the pipeline for the reference RAP (open MIGRATION_REPORT.md first)
```

**Keep the five `skills/*` folders side by side.** Each feature skill imports shared code from `../pega-ui-foundation/scripts`
(`pegaxml`, `bpmn`). Copying one feature folder alone breaks it. If you must relocate foundation, set `PEGA_UI_FOUNDATION=<path to scripts>`.

The extractor is the shared `.claude/skills/orkest-core/scripts/pega_zip_parser.py`. The unmodified original extractor is not kept in this repository.

---

## 3. Data flow: from the Pega zip to Camunda

```
 Pega RAP .zip
   |  (run_ui_migration.py unzips safely, expands nested zips)
   v
 <name>_rules.jar  (instances_NNNNN.bin = Pega binary "PR7d" records)  +  <name>_schema.jar (table XML)
   |  pega_zip_parser.py  (decode every record -> one XML file, verified)
   v
 <out>/_xml/   other/<pxObjClass>/*.xml   manifest.csv   extraction_audit.json   failed/   schema_xml/
   |  pegaxml.Repo  (scope to the app's rulesets, current version of each rule, skip withdrawn/History)
   v
 four converters (questionnaires, correspondence, reports, portals)
   v
 <out>/<feature>/...  JSON models + React code + SQL + workers + BPMN snippets + identity seeds + issues.json + CAMUNDA_NOTES.md
   v
 you deploy: React app + workers + report API + BPMN (paste snippets into the real process) + identity seed
```

**Rule for the merged system: decode the zip once.** Every feature skill (ours and the other teams') should read the same
`_xml` folder. Do not let each skill open the zip or bundle its own decoder: copies drift, and decoding takes ~35 s
(converters take < 1 s each). Our converters take `<xml_dir>` as input; `run_ui_migration.py` also accepts the zip and extracts first.

---

## 4. Getting the data out of the zip

### 4.1 The RAP
A Pega export zip holds `Application.xml`, `application.properties`, `META-INF/MANIFEST.MF`, `<name>_schema.jar` and
`<name>_rules.jar`. The rules jar holds `instances_NNNNN.bin` (binary records, not XML) and `META-INF/contents.txt` (the record list).

### 4.2 Extract
```bash
python -I skills/pega-ui-foundation/scripts/pega_zip_parser.py <folder with the jars> <xml_out>
# or let the pipeline do it: run_ui_migration.py <RAP.zip> <out>   (writes <out>/_xml)
```
Output (`<xml_out>`):

| Path | Content |
|---|---|
| `other/<pxObjClass>/instances_<bin>_<recno>_<instanceKey>.xml` | one XML file per record (rules and data instances) |
| `decision_tables/`, `decision_trees/` | those two rule types |
| `manifest.csv` | file, class, instanceKey, ruleSet, ruleSetVersion for every record |
| `extraction_audit.json` | counts, repaired lists, opaque values, **problems** (see 4.4) |
| `failed/` | records that could not be decoded (error + salvaged strings) |
| `raw_xml/` | any real XML files found inside the rules jar (copied, not converted) |
| `schema_xml/` | table definitions, byte-for-byte |

### 4.3 XML conventions
Root `<pegaRule class=".." instanceKey=".. #<timestamp> GMT" ruleSet=".." ruleSetVersion="01-01-01">`. Each property is an
element named after the property. `null="true"` = unset; `<page index="n">` = page-list item; `<item>` = value-list item;
`encoding="base64"` = opaque value; `<orphanStrings>` = strings no property references (save-history leftovers, not rule content).

### 4.4 What the extractor guarantees, and what it reports
Proven on every run: every record in `contents.txt` decoded; every byte of the string/page/list sections consumed; every
non-empty page reachable; every XML file re-read and compared with the decoded tree.

It works on any RAP packaging and never stops for one bad record:

| Situation | Behaviour |
|---|---|
| RAP zip inside another zip / folder | nested zips expanded, jars found by content in sub-folders |
| jars with other names; export split over several rules jars | recognised by content (`instances_NNNNN.bin`); all processed; contents.txt checked once over all jars |
| no schema jar / no or odd `contents.txt` | converts; reported in `problems.archive_notes` |
| one record fails a check | `failed/<bin>_<recno>.json`; all other records continue |
| one `.bin` file has a broken header | that file skipped and reported; others convert |
| non-Pega zip | exit code 2 with a message |

`--strict` makes the extractor stop at the first problem (debugging). Audit and problems appear in `MIGRATION_REPORT.md`.

**Changes versus the team's original extractor** (the original extractor): all decoding of normal data is byte-identical
(diffed over every record of 4 apps). Added: (1) value lists with a non-standard length are decoded when every item
resolves to a string of the record (fixes access-group `pyUserRoles` and application `pyRuleSetList`, which came out as
base64 blobs before), each repair logged; (2) `javaClass` / `javaEntries` attributes on Java-serialized values;
(3) `extraction_audit.json`; (4) the robustness behaviour above. **Make this the single shared extractor for all teams** -
the role-list fix matters to anyone reading access groups.

### 4.5 Reading rules from Python (`pegaxml.py`)
This is the shared access layer. Use it instead of parsing XML by hand.

```python
import sys; sys.path.insert(0, 'skills/pega-ui-foundation/scripts')
import pegaxml as PX

repo = PX.Repo('out/_xml')                    # scope='app' (default): the application's rulesets + data instances
repo.application, repo.rulesets               # Rule-Application and its ruleset names (from pyRuleSetList)
repo.classes(); repo.count('Rule-Obj-Corr')   # what exists
for r in repo.rules('Rule-Obj-Corr'):         # CURRENT version of each rule, in scope, withdrawn dropped
    r.name, r.label, r.applies_to, r.ins_name, r.ruleset, r.version, r.ref()
    r.t('pyCorrType')                         # scalar text (None if unset)
    r.raw_text('pySourceStream')              # text with whitespace exactly preserved
    r.pages('pySteps')                        # children of a page list
    r.items('pyUserRoles')                    # value-list items
    r.json('pxViewMetadata')                  # a JSON string property, parsed
    r.scalars(); r.orphans(); r.xml()
repo.find('Rule-Obj-When', 'Valid')           # by name
repo.prop_info('Country', 'Fix-App-Work-Claim')   # label, type, picklist, validation, table_source (data page)
repo.when_rules()                             # {'VALID': {'name','expression','rule'}}
repo.load_errors                              # unreadable XML files (skipped, never fatal)
```
Scoping (`scope='app'`): keep records whose ruleset is in the application's `pyRuleSetList` plus data instances (operators,
access groups, work baskets, which have no ruleset). `--scope all` keeps everything (platform and other apps).
Versioning: one rule per (class, instance name) - highest ruleset version, then latest `pxUpdateDateTime`. `History-Rule` is ignored.
`PX.guard(issues, rule, 'what')` is a context manager: any unexpected exception while converting a rule becomes a
`rule-not-converted` error issue and the converter continues. `PEGA_UI_STRICT=1` re-raises (debugging).

Expression translator (use it, never translate conditions by hand):
```bash
python skills/pega-ui-foundation/scripts/pegaxml.py x --expr '@E .Country == "US" && .Age >= 21'
# -> {"js": ..., "surveyjs": "({Country} = 'US' and {Age} >= 21)", "feel": ..., "juel": ...}
```
Handles `@E` view expressions, When rules (`.A EQUALS "x"`, the `compareTwoStrings` function form), AND/OR/NOT, comparison and
string operators, `@isBlank`. A target that cannot express a condition returns `None` plus the reason in `untranslated`.

---

## 5. Running it

### 5.1 One command (all four features)
```bash
python skills/pega-ui-foundation/scripts/run_ui_migration.py <source> <out> [options]
```
`<source>` = RAP zip | folder with the jars | an already extracted `_xml` folder (extraction skipped).

| Option | Meaning |
|---|---|
| `--camunda 7\|8\|both` | which BPMN / worker / identity / sync variants to write (default `both`). React output is identical. |
| `--features a,b` | subset of `questionnaires,correspondence,reports,portals` |
| `--node-modules DIR` | enables the e-mail React fidelity test (needs react, react-dom, esbuild) |
| `--include-users` | also emit operator ids as users in the identity seeds (never passwords) |
| `--scope app\|all` | rule scoping (see 4.5) |
| `--extractor PATH` | use another extractor |
| `--allow-review` | write converted files even when review is required (exit 2) or errors exist (exit 1); the exit code is unchanged |

Exit codes: `0` converted, nothing to review | `1` error / unsupported / unrecognised structure | `2` human review required |
`3` nothing to convert. Details in 5.3. Writes `<out>/MIGRATION_REPORT.md` and `run_summary.json`.

### 5.3 Design principle and exit codes (mandatory)
When a converter meets something it **cannot map with certainty** it **stops or flags it**. It never guesses silently and never
invents business logic, API contracts, configuration or dependencies. Every flag names the **rule**, the **field/method** and the
**exact reason**.

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | Converted successfully; nothing to review | written |
| 1 | Conversion error, unsupported rule type, or unrecognised Pega structure (also bad input, extraction failure, records/files that could not be decoded) | not written unless `--allow-review` |
| 2 | Human review required (an assumption, a defect in the Pega rule, a missing contract) | not written unless `--allow-review` |
| 3 | Nothing to convert (empty or placeholder Pega rule, or the app has none of this feature) | none |

* Severity -> code: `error` 1, `defect` and `warning` 2, `info` none. The pipeline returns the worst step (1 > 2 > 0 > 3; 3 only if every step is 3).
* Without `--allow-review`, exit 1/2 writes only `issues.json` + `REVIEW_REQUIRED.md` (and the proposed `reporting_model.json`); earlier output is removed so nothing stale is mistaken for a result.
* The extraction gate: records that could not be decoded stop the pipeline (exit 1) before any converter runs; `--allow-review` continues on what did decode.
* In your merged system: treat exit 0 as "ready", exit 2 as "needs a human", exit 1 as "broken input or unsupported rule", exit 3 as "skip this feature". Never deploy output from a run that exited 1 or 2 until its flags are resolved.
* What is flagged instead of guessed (process id, reporting store names, permissions, recipients, value formats, unverified control mappings, data-page endpoints...) and how to resolve each flag: `skills/pega-ui-foundation/references/review-flags.md` (every flag kind, trigger, resolution).
* Resolving the common ones: pass `--process-key Class=processId`; edit `reports/reporting_model.json`, set `"reviewed": true`, pass `--model`; add a row to `control_map.json`; configure recipients; decide the business defects (wrong mail guard, named-person routing).

### 5.2 One feature at a time
```bash
# every converter also takes --allow-review and exits 0 / 1 / 2 / 3 as in 5.3
python skills/pega-questionnaire-to-surveyjs/scripts/convert_questionnaires.py  <xml> <out> --camunda 7|8|both [--all-views] [--scope app|all]
python skills/pega-correspondence-to-react-email/scripts/convert_correspondence.py <xml> <out> --camunda 7|8|both [--verify --node-modules DIR]
python skills/pega-reports-to-react-charts/scripts/convert_reports.py           <xml> <out> [--camunda ..] [--model reporting_model.json]
python skills/pega-portals-to-react/scripts/convert_portals.py                  <xml> <out> --camunda 7|8|both [--include-users] [--process-key PegaClass=bpmnProcessId]
```
Re-running overwrites that feature's folder. Exception: `reports/reporting_model.json` is read back, so your edits survive.

---

## 6. Output reference (per feature)

### 6.1 `<out>/questionnaires/`
| File | Use |
|---|---|
| `surveys/<FormId>.json` | SurveyJS model. Question `name` = Pega property path (`Address.Street` for embedded pages) = Camunda variable |
| `forms.json` | per form: source rule, each field with Pega control -> SurveyJS type, `verified` flag |
| `bindings.json` | form <-> flow action <-> assignment <-> candidate group / assignee, post-submit activity, SLA rule name |
| `camunda7/`, `camunda8/` | `user-tasks.fragment.xml` (paste into the process) + one deployable demo `form_<Id>.bpmn` per form |
| `react/` | `QuestionnaireForm.jsx`, `TaskFormPage.jsx`, `camundaClient.js`, `surveyRuntime.js`, `forms/index.js` |
| `pegaq_discovery.json` | Pega Survey properties seen vs understood |
| `issues.json`, `CAMUNDA_NOTES.md` | findings; version rules |

Form sources: Constellation `Rule-UI-View` (DefaultForm), Pega Survey `Rule-PegaQ-*` question pages (alias-based, **unverified on a real export**),
legacy `Rule-HTML-Section` used by a flow action. Mapping table is data: `scripts/control_map.json`.
Conditions -> `visibleIf` / `requiredIf` / `enableIf`; picklists -> `choices`; data-page choices -> `choicesByUrl` (`/api/datapages/D_...?Name=..`).

### 6.2 `<out>/correspondence/`
| File | Use |
|---|---|
| `emails/<Name>.jsx` | React component `({data, params, when})`: the Pega template as JSX, merge fields read from `data` |
| `emails/fragments/*.jsx`, `index.js`, `conditions.js`, `_helpers.js`, `_runtime.js`, `MailPreview.jsx` | fragments, registry + `subjectFor()`, When rules as JS, helpers, preview |
| `original/<Name>.html` | stored Pega body byte-exact |
| `correspondence.json` | templates, **send sites** (activity step or flow shape, trigger, recipient, subject, account, guard When), notifications, e-mail accounts (no secrets) |
| `camunda7/`, `camunda8/` | `send-tasks.fragment.xml` + one demo `.bpmn` per send + a timer process per active schedule |
| `worker/` | `renderEmail.mjs`, `c7-worker.mjs`, `c8-worker.mjs`, `mailer.mjs`, `build-emails.mjs`, `package.json` |
| `fidelity_report.json`, `samples.json`, `issues.json`, `CAMUNDA_NOTES.md` | proof, sample data, findings, version rules |

Fidelity: (A) parsed template re-serialised equals stored HTML; (B) React `renderToStaticMarkup` equals an independent
rendering with the same values, with every When true and false. Template constructs supported: `pega:reference`/`p:r`/`<<.X>>`,
`pega:when/otherwise/choose`, `pega:forEach`, `pega:withEmbedded`, `pega:include`, `<style>`. Dropped and reported: HTML comments, `<script>`, `on*` handlers, unknown `pega:*` tags.

### 6.3 `<out>/reports/`
| File | Use |
|---|---|
| `specs/<ReportId>.json`, `reports.json` | columns, group-by, aggregates, filters, parameters, sort, `chart` (kind, stacked, series, enabled), data pages, dashboards, case statuses |
| `reports.sql.json` | one PostgreSQL query per report and per report-backed data page, `:param` placeholders |
| `reporting_model.json` | Pega class -> table, property -> column. **Edit then re-run.** |
| `projection_schema.sql` | `CREATE TABLE` for the reporting tables |
| `react/` | `ReportView.jsx`, `ReportChart.jsx` (Recharts), `ReportTable.jsx`, `Dashboard.jsx`, `palette.js`, `useReport.js`, `reports/index.js`, `dashboards/*.jsx` |
| `server/` | `reportsRouter.mjs` (Express: `GET /api/reports/:id`, `GET /api/datapages/:name`), `sync-camunda7.mjs`, `sync-camunda8.mjs`, `projection.mjs`, `package.json` |

Chart kinds: bar, horizontal bar, line, area, pie/donut, funnel, gauge, combo (one axis), scatter/bubble, spark. A Pega chart with
`pyEnableChart=false` stays a table unless `chartMode="always"` (reported as `chart-disabled`). Both Pega report definitions and
the newer Constellation "agg" insights (measures/dimensions/filters) are read.

### 6.4 `<out>/portals/`
| File | Use |
|---|---|
| `portalConfig.json` | portals -> routes (path, label, page type, roles), creatable case types, access groups, roles, privileges, work queues, SPA routes |
| `react/` | `PortalApp.jsx`, `PortalShell.jsx`, `RoleGate.jsx`, `AuthContext.jsx`, `TaskInbox.jsx`, `CreateCase.jsx`, `HomePage.jsx`, `NotMigrated.jsx`, `camundaClient.js`, `portalConfig.js` |
| `identity/camunda7.json`, `identity/camunda8.json` + `seed-camunda7.mjs`, `seed-camunda8.mjs` | groups / roles / authorizations (users only with `--include-users`) |
| `identity/idp-claims.md` | roles/groups the React app expects from your IdP token |
| `issues.json`, `CAMUNDA_NOTES.md` | findings; version rules |

Design-time portals (Dev Studio, App Studio, Admin/Prediction Studio, `pxExpress`) are excluded. Only work baskets used by this
app's flows and its operators' work groups become groups; the rest of a shared environment's baskets are ignored.

---

## 7. Camunda 7 vs Camunda 8

**Decide first and never guess.** Ask: "Camunda 7 (`camunda:` namespace, `/engine-rest`) or Camunda 8 (`zeebe:` namespace, `/v2`), and which minor version?"
If unsure, inspect their BPMN: `xmlns:camunda=` means 7, `xmlns:zeebe=` means 8. Pass `--camunda 7` or `8`.
The React code is the same for both; everything below is generated per version by `bpmn.py`, the workers and `camundaClient.js`.

| Concern | Camunda 7 | Camunda 8 |
|---|---|---|
| Extension namespace | `camunda:` | `zeebe:` |
| Expressions | JUEL `${ValidationOutcome == 'Valid'}` | FEEL `=ValidationOutcome = "Valid"` |
| Nested variable | Spin `S(Page).prop("X").value()` (needs Spin) | path `Page.X`; lists 1-based `List[1].X` |
| User task form | `camunda:formKey="surveyjs:<FormId>"` | `<zeebe:userTask/>` + `<zeebe:formDefinition externalReference="surveyjs:<FormId>"/>` |
| Work queue | `camunda:candidateGroups="maker-hsbc"` | `<zeebe:assignmentDefinition candidateGroups="maker-hsbc"/>` |
| Route to case creator | `camunda:assignee="${pxCreateOperator}"` | `assignee="=pxCreateOperator"` |
| Worker task | `camunda:type="external" camunda:topic="pega-send-correspondence"` | `<zeebe:taskDefinition type="pega-send-correspondence" retries="3"/>` |
| Static worker params | `<camunda:inputParameter>` | `<zeebe:header key=.. value=..>` |
| Worker library | `camunda-external-task-client-js` (`c7-worker.mjs`) | `@camunda8/sdk` (`c8-worker.mjs`) |
| List tasks | `GET /engine-rest/task?candidateGroups=..` | `POST /v2/user-tasks/search` |
| Task variables | `GET /task/{id}/variables` | `POST /v2/user-tasks/{key}/variables/search` |
| Complete | `POST /task/{id}/complete`, typed `{value,type}` | `POST /v2/user-tasks/{key}/completion`, plain JSON |
| Start case | `POST /process-definition/key/{key}/start` | `POST /v2/process-instances` |
| Task form field | `task.formKey` | `task.externalFormReference` |
| Reports data sync | History REST (`sync-camunda7.mjs`) | v2 search APIs (`sync-camunda8.mjs`) |
| Identity | groups, users, authorizations (`/group/create`, `/authorization/create`) | roles, groups, authorizations (`/v2/roles`, `/v2/groups`, `/v2/authorizations`) |
| Tasklist and candidate groups | Tasklist shows the user's group tasks | Tasklist ignores candidate groups for visibility: **`TaskInbox.jsx` filters by the user's groups** |
| E-mail sending | worker sends (SMTP) | worker sends, or `RENDER_ONLY=true` + Camunda Email connector |

Rules:
1. Never mix vocabularies in one file (no `zeebe:` in Camunda 7 files; no `camunda:`, `${}` or `formKey` in Camunda 8 files). The tests enforce this.
2. Translate conditions with `pegaxml.translate()` (returns `juel` and `feel`). Never by hand.
3. In React always use `createCamundaClient({ version: 7|8, baseUrl })` (`react/camundaClient.js`); do not hand-write REST calls.
4. Camunda 7 variables are typed; the client types them (String/Integer/Long/Double/Boolean/Json). Camunda 8 takes plain JSON.
5. Neither Tasklist can render a `surveyjs:` form key. The React app is the UI in both.
6. Version limits: `zeebe:userTask` needs Camunda 8.5+; the identity endpoints need 8.8+ (on 8.6/8.7 create the same roles/groups in Identity/Keycloak from `camunda8.json`). Camunda 8 before 8.5 uses the older Tasklist API (not generated).

Full guide with pitfalls: `skills/pega-ui-foundation/references/camunda-7-vs-8.md`. Every feature also writes `CAMUNDA_NOTES.md` for the version you chose.

---

## 8. Wiring it into the merged system

### 8.1 React app (both engines)
```jsx
import { BrowserRouter } from 'react-router-dom';
import { createCamundaClient } from './questionnaires/react/camundaClient';
import TaskFormPage from './questionnaires/react/TaskFormPage';
import PortalApp from './portals/react/PortalApp';
import { AuthProvider } from './portals/react/AuthContext';
import portalConfig from './portals/react/portalConfig';

const camunda = createCamundaClient({ version: 8, baseUrl: '/camunda' });   // or { version: 7, baseUrl: '/engine-rest' }
<BrowserRouter>
  <AuthProvider user={{ id, name, roles, groups }}>           {/* roles = portal access, groups = work queues, from your IdP */}
    <PortalApp config={portalConfig} camunda={camunda}
      pages={{ task: (p) => <TaskFormPage camunda={camunda} userId={id} {...p} />,
               dashboards: DashboardsPage /* from reports/react/dashboards */ }} />
  </AuthProvider>
</BrowserRouter>
```
Call Camunda through your own backend/proxy (it adds auth); never put client secrets in the browser.
npm packages for the React app: `react@18`, `react-dom@18`, `react-router-dom@6`, `survey-core@2`, `survey-react-ui@2`, `recharts@2`. The tests ran with exactly these.
Each feature has its own copy of `camundaClient.js` (identical); keep one in the merged app.

### 8.2 BPMN (the process team's model)
Paste from `questionnaires/camunda7|8/user-tasks.fragment.xml` (user tasks with form key + assignment) and
`correspondence/camunda7|8/send-tasks.fragment.xml` (send tasks; guards as comments in the right language, implement them as gateway conditions).
`form_<Id>.bpmn` / `send_*.bpmn` are deployable demo processes: deploy one to test a form or mail end to end.
The generated files have no diagram section; open in the Modeler and auto-layout.

### 8.3 Workers and servers
```bash
# e-mail worker (correspondence/worker)
npm install && npm run build && npm run start:c7        # or start:c8   (MAIL_DRY_RUN=true to test without sending)
# report API + data sync (reports/server)
npm install
node sync-camunda7.mjs --process <key> --class <PegaClass>              # or: node sync-camunda8.mjs --process <bpmnProcessId> --class <PegaClass>
# identity (portals/identity)
node seed-camunda7.mjs camunda7.json --dry-run          # or seed-camunda8.mjs camunda8.json --dry-run, then without --dry-run
```
Report API in your Express app: `app.use('/api', reportsRouter({ pool, sqlFile: 'reports.sql.json', authorize: yourAuthMiddleware }))` (`authorize` is required: the router refuses to start without it; `allowAnonymous: true` is for a local demo only).
Create the reporting tables with `projection_schema.sql` (review `reporting_model.json` first). Camunda keeps no queryable business data in either engine, so reporting tables are required in both.

---

## 9. Conventions to agree with the other teams (this is where merged pieces break)

| Convention | Rule used by these skills | Who else must follow it |
|---|---|---|
| Process variable names | Camunda variable = Pega property name (`.ValidationOutcome` -> `ValidationOutcome`); embedded page `.Address.City` -> variable `Address` = `{City}` | process/flow team, decision-rule team, data team: forms, mail merge fields, report columns and conditions all rely on it |
| Group ids | work basket -> slug: lower-case, non-alphanumerics -> `-` (`Maker@hsbc` -> `maker-hsbc`) | process team (candidateGroups), access/roles team |
| Portal role ids | access group -> slug (`HSBCPaym:Users` -> `hsbcpaym-users`) | IdP / access-group owner |
| Form reference | user task form key is always `surveyjs:<FormId>` (FormId = PascalCase of the Pega view/section name) | process team |
| Worker topic / job type | `pega-send-correspondence` with params `template`, `sendId`, `to` / `toVariable` / `toPartyRole`, `account` | whoever deploys workers |
| Process keys | case type class -> `PascalCase(last segment)` (e.g. `PaymentApplication`); override with `--process-key Class=processId` | process team decides the real BPMN process ids |
| Case creator | variable `pxCreateOperator` is set at case start (`CreateCase.jsx`) | process team (assignment `assignee`) |
| Data page endpoints | `GET /api/datapages/<D_Name>?<params>`; report-backed ones are generated, others are listed in `reports.json` and must be implemented | data/integration team |
| Reporting store | one table per Pega class, columns per `reporting_model.json` | data team |

---

## 10. Overlaps to decide before merging

| Topic | Question | Suggested decision |
|---|---|---|
| Extractor | Who owns it? | One shared copy (ours = fixed). Everyone reads `_xml`. |
| Access groups / roles / work baskets | Another team also creates Camunda groups/authorizations | Pick one owner; use the same slug rule; ours are in `portals/identity/*.json` |
| User tasks and send tasks | The process team also generates BPMN | They own the process; paste our fragments, do not regenerate them |
| Data pages | Several features reference `D_...` | One endpoint layer; ours serves report-backed pages |
| Report vs data-explorer / analytics | Another team may cover reports/insights from the data side | Keep our report specs/SQL; align table names via `reporting_model.json` |
| Conditions | Rules, decision tables, forms all contain conditions | Share `pegaxml.translate()` so all emit the same JUEL/FEEL |

### How to merge into the big skill
- Keep the agentskills.io layout: each skill is a folder with `SKILL.md` (frontmatter `name` = folder name, lower-case/hyphens, `description` <= 1024 chars) and optional `scripts/`, `references/`, `assets/`.
- Keep `pega-ui-foundation` as the shared base. If your big skill already has its own foundation/extractor skill, either (a) make it call our `pega_zip_parser.py` and `pegaxml.py`, or (b) move `pegaxml.py` / `bpmn.py` into it and set `PEGA_UI_FOUNDATION` to that scripts folder. Do not duplicate the extractor.
- Keep skill names unique across the merged set. Our names: `pega-ui-foundation`, `pega-questionnaire-to-surveyjs`, `pega-correspondence-to-react-email`, `pega-reports-to-react-charts`, `pega-portals-to-react`.
- Keep `SKILL.md` bodies short and pointing at scripts; the scripts do the work (this is deliberate: fewer tokens, repeatable results).
- After merging, run `python tests/run_tests.py ...` (section 12) to confirm nothing broke.

---

## 11. Extending

| Need | Where | How |
|---|---|---|
| New Pega control -> SurveyJS question | `questionnaires/scripts/control_map.json` | add a row (data, not code); mark `verified` only if seen in a real export |
| Pega Survey (PegaQ) property names | `convert_questionnaires.py` -> `PQ = dict(...)` | read `questionnaires/pegaq_discovery.json -> not_understood` on a real export, add names |
| Report table/column names | `reports/reporting_model.json` | edit, re-run (kept between runs) |
| New SQL function / filter operator | `convert_reports.py` (`FUNCS_PG`, `Builder.filter_sql`) | unmapped ones appear as `TODO` in SQL + a warning |
| New chart type | `CHART_KINDS` in `convert_reports.py` + a branch in `ReportChart.jsx` | |
| Mail value formatting (dates, amounts) | `correspondence/emails/_helpers.js` `fmt()` | one place for all templates |
| New `pega:` tag in templates | `scripts/pega_html.py` | add to the parser and emitter; the fidelity test will tell you if it is right |
| New When-rule form | `pegaxml.py` `_normalise` / `_WORD_OPS` | the translator feeds all four targets |

---

## 12. Testing

```bash
python tests/run_tests.py --rap <HSBCPaym.zip>                          # Python checks
python tests/run_tests.py --rap <HSBCPaym.zip> --node-modules <dir>     # + React / SurveyJS / Recharts / worker runtime checks
python tests/robustness_tests.py <any RAP.zip>                          # packaging and damage cases
```
`<dir>` must contain `react@18 react-dom@18 react-router-dom@6 survey-core@2 survey-react-ui@2 recharts@2 esbuild express pg`.

`run_tests.py` builds a synthetic Pega app (`tests/build_fixtures.py`) that covers what the real exports lack (dropdown, checkbox, date,
conditional required, embedded page, legacy grid, Pega Survey pages, mail conditionals/loops/fragments, SUM/stacked/donut reports,
relative dates, grouped filter logic, a role portal with a design-time studio), runs the pipeline on it and on the real RAP, and checks:
generated values, BPMN well-formed with the right vendor vocabulary per version (and `--camunda 7` / `8` write only their own files),
no passwords/hashes/encrypted values in any output, no Camunda Forms, every generated React file compiles, every form loads in real
SurveyJS and its conditions behave, charts draw, portals allow/deny by role, Camunda 7/8 request shapes, mail render + worker, and that
each `SKILL.md` and script carries the Camunda 7-vs-8 guidance.
`robustness_tests.py` covers: zip in zip, renamed/split jars, missing schema jar, corrupted record, corrupted `.bin`, missing or odd
`contents.txt`, deliberately weird rule shapes, a zip that is not a RAP.

`principle_tests.py` (run by `run_tests.py`) proves the exit codes 0 / 1 / 2 / 3, that nothing is written without `--allow-review`, that stale output
is removed, that `--process-key` / a reviewed reporting model clear their flags, and that **every flag in every output names the rule, the
field/method and the exact reason**.

**Last results:** see section 12's commands; run them on your machine. (At hand-over: `run_tests.py` 216/216 with Node.)
All four exports (HSBCPaym, BankProc, Loan Management, USBank) convert for Camunda 7 and for Camunda 8; with the design principle most of them exit 2 by default.

---

## 13. Findings and how to report them

Every converter writes `issues.json` (with `exit_code`, `files_written`, and per flag `severity`, `action`, `kind`, `rule`, `where`, `reason`)
and `REVIEW_REQUIRED.md`; the pipeline merges them into `MIGRATION_REPORT.md`. The full catalogue is `references/review-flags.md`.

| Severity | Exit | Meaning | What you do |
|---|---|---|---|
| **error** | 1 | not converted (unmapped control, `rule-not-converted`, undecodable record, failed fidelity test) | fix the mapping / input, or hand over |
| **defect** | 2 | bug in the Pega application (wrong mail guard, scheduled job that sends nothing, work routed to one named person) | the business decides; never copy silently |
| **warning** | 2 | converted with an assumption a human must confirm | confirm or correct |
| **info** | - | for the record (disabled chart, ignored baskets, design-time portals, empty/placeholder rules) | read |

Reference findings (HSBCPaym): mail step `CheckerMail` #6 sends *DetailsMismatch* when the outcome is *Valid*; the daily-status mail is never sent (no send step, scheduler disabled);
claim intake is routed to one hard-coded person; every Pega chart is defined but disabled.

---

## 14. Security and privacy

- Passwords, `{pr}` encrypted values and `$2a$` bcrypt hashes are never written to any output (the tests scan for them). Mail passwords are configured per account through env vars (`SMTP_<ACCOUNT>_HOST/PORT/SECURE/USER/PASS`, `MAIL_FROM`; `MAIL_DRY_RUN=true` to test).
- Operator ids (often e-mail addresses) are emitted only with `--include-users`; get consent first. New users in Camunda 7 get a random initial password printed once; use SSO.
- Pega report privileges and `Rule-Access-Role-Obj` privileges are **not** enforced for you (listed in `portalConfig.json`); enforce them in your APIs.
- Put authentication in front of the report API and call Camunda through a backend.

---

## 15. Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `PEGA_UI_FOUNDATION` | all converters | path to the `pega-ui-foundation/scripts` folder if you relocate it |
| `PEGA_UI_NODE_MODULES` | `run_tests.py`, converters | default for `--node-modules` |
| `PEGA_UI_STRICT=1` | converters | re-raise unexpected rule errors (debugging) |
| `CAMUNDA7_URL`, `CAMUNDA7_AUTH` | C7 worker, sync, seed | engine-rest URL (default `http://localhost:8080/engine-rest`), `user:password` |
| `CAMUNDA8_URL`, `CAMUNDA8_TOKEN` | C8 sync, seed | cluster URL, bearer token (C8 worker uses the `@camunda8/sdk` standard variables) |
| `SMTP_*`, `MAIL_FROM`, `MAIL_DRY_RUN`, `RENDER_ONLY` | mail worker | see section 14 |
| `PG*`, `MODEL` | report sync | standard `pg` variables; path to `reporting_model.json` |

---

## 16. Known limits and what is NOT verified (tell stakeholders)

| Item | Status |
|---|---|
| Live Camunda 7 / 8 servers | **Nothing was run against a live engine.** BPMN is checked for well-formedness and vocabulary; REST request shapes are checked, not accepted by a server. The Camunda 8 v2 API paths/field names are the riskiest part - check them against your cluster version. |
| Pega Survey (PegaQ) property names | Not present in any of the 4 exports; the converter uses alias tables and writes `pegaq_discovery.json`. Verify on the first real PegaQ export. |
| Pega Address control, custom components (e.g. `AgileStudio_TestStudio_Custom`) | Reported as `unmapped-control` errors; need a mapping or hand-built component |
| SurveyJS dropdowns | Logic tested in Node; rendering needs a browser |
| Display formats in mails (currency, dates) | Not in the template; agree them once in `fmt()` |
| Pega binary layouts not seen in 4 apps | Records that fail are quarantined and reported (`failed/`); the decoder would need extending. Old pre-binary exports: XML copied to `raw_xml/`, not converted. |
| SLA durations, theme/CSS, row-level security | Not in the export |
| Full case process, decision rules, integrations | Other teams |

---

## 17. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `FAILED: no rules jar ...` (exit 2) | not a Pega application export; check the zip contains a jar with `instances_NNNNN.bin` |
| `WARNING: not everything decoded cleanly` | open `extraction_audit.json -> problems` and `failed/`; send those files to the extractor owner |
| `rule-not-converted` error in a feature | an unusual rule shape; the message names the rule and code line; the rest converted. Re-run with `PEGA_UI_STRICT=1` to get the traceback |
| Converter says `0 forms` / `0 portals` | the app genuinely has none (e.g. Loan Management has no portal rule); check `repo.count('Rule-Portal')` |
| `ImportError: pegaxml` | the five skill folders were not kept side by side; set `PEGA_UI_FOUNDATION` |
| Windows path errors when copying `_xml` | extractor file names exceed 260 chars; the tools use `\\?\` long paths, other tools may not |
| Correspondence `fidelity ... React check skipped` | run with `--verify --node-modules <dir>` |
| Gateway condition shows `TODO condition not translatable` | the Pega condition uses a function the translator does not know; add it in `pegaxml.py` |
| Camunda 8 expression treated as literal text | missing the leading `=` |
| Task not visible in Camunda 8 Tasklist | Tasklist ignores candidate groups; use the React `TaskInbox` |
| Choices missing in a dropdown | check `issues.json` `choices-missing`; the property has no picklist/data page in the export |

---

## 18. Reference results (what "good" looks like)

| App | Records decoded | Forms | Mail templates | Reports | Portals |
|---|---|---|---|---|---|
| HSBCPaym | 4177 / 4177 | 5 (4 on user tasks) | 7 (7/7 exact), 5 send sites | 8 (2 charts) | 2 |
| BankProc | 5800 / 5800 | 35 (18 on user tasks) | 1 (exact) | 42 (7 charts), 6 dashboards | 2 |
| Loan Management | 259 / 259 | 3 | 0 | 4 | 0 (no portal rule) |
| USBank | 443 / 443 | 2 | 0 | 4 | 2 |

`reference-output/HSBCPaym/` holds the full HSBCPaym output.

---

## 19. Integrator checklist

- [ ] The five `skills/*` folders are copied together; `run_tests.py` passes on your machine
- [ ] One shared extractor (the fixed one); every team reads the same `_xml`
- [ ] Camunda version decided (7 or 8, plus minor version) and passed as `--camunda`
- [ ] Conventions in section 9 agreed (variables, group ids, process keys, form key, worker topic)
- [ ] Overlaps in section 10 decided (who owns identity, BPMN, data pages)
- [ ] BPMN fragments pasted into the real process; one demo `.bpmn` deployed and a form completed end to end
- [ ] Workers running (`start:c7` / `start:c8`), SMTP configured by env, `MAIL_DRY_RUN` removed
- [ ] `reporting_model.json` reviewed, tables created, sync running, report API behind authentication
- [ ] Identity seeded (dry-run first); IdP roles/groups match `idp-claims.md`
- [ ] Every `error` and `defect` in `MIGRATION_REPORT.md` is resolved or handed to the business
- [ ] Items in section 16 communicated to stakeholders
