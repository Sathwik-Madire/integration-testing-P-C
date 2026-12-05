# Report: Pega to Camunda skills for Questionnaire, Correspondence, Reports and Portals

## Contents

- [0. Design principle (added in the final version - read first)](#0-design-principle-added-in-the-final-version---read-first)
- [1. Short answer to "is the RAP extraction 100% accurate?"](#1-short-answer-to-is-the-rap-extraction-100-accurate)
- [2. What each feature becomes](#2-what-each-feature-becomes)
- [3. Results on the real HSBCPaym RAP (about 35 seconds, one command)](#3-results-on-the-real-hsbcpaym-rap-about-35-seconds-one-command)
- [4. Evidence (tests)](#4-evidence-tests)
- [5. What is NOT verified: say this to stakeholders](#5-what-is-not-verified-say-this-to-stakeholders)
- [6. Compared with the earlier package (`pega-to-camunda-skills`)](#6-compared-with-the-earlier-package-pega-to-camunda-skills)
- [7. Run it](#7-run-it)


**Scope:** the four features assigned to you: Questionnaire, Correspondence, Reports, Portals (role-based).
**Targets:** Camunda 7 and Camunda 8. The UI is React, and forms use SurveyJS.
**Status:** all four features convert automatically. The suite runs 229 automated checks (with React rendering), and all pass on the real
HSBCPaym RAP.

---

## 0. Design principle (added in the final version - read first)
Whatever cannot be mapped with certainty is **flagged or stops the run**; nothing is guessed silently, and no business logic, API
contract, configuration or dependency is invented. Every flag names the **rule**, the **field/method** and the **exact reason**.

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | converted; nothing to review | written |
| 1 | conversion error, unsupported rule type, unrecognised structure | not written unless `--allow-review` |
| 2 | human review required | not written unless `--allow-review` |
| 3 | nothing to convert (empty/placeholder rules) | none |

`--allow-review` writes the files for inspection and never changes the exit code. **Most real applications exit 2 by default** - that
is correct behaviour. Flags: `<feature>/REVIEW_REQUIRED.md`, `issues.json`, `MIGRATION_REPORT.md`; catalogue of all 65 flag kinds and how to
resolve them: `skills/pega-ui-foundation/references/review-flags.md`. Sections 2-6 below describe the conversions; read every
"converted" statement together with this section (a flagged item is converted only under `--allow-review`).

---

## 1. Short answer to "is the RAP extraction 100% accurate?"

The extractor is now complete for all property data, after one fix I made.

- **Proven on every run.** All 4,177 records decode, and that matches the RAP's own table of contents exactly. Every
  byte of every string, page and list section is accounted for, and every XML file is read back and compared with the
  decoded data.
- **One real bug found and fixed.** The role list of an access group (`pyUserRoles`) was stored in a slightly
  irregular format, and the extractor wrote it out as unreadable base64. This mattered for role-based portals.
  The list is now decoded to `HSBCPaym:UsersManaged`, `HSBCPaym:User4` and `HSBCPaym:PegaAPI`. The fix only applies
  when every item points at a real string in the same record, so nothing is guessed.
- **What remains undecoded holds no data.** 29 values are still kept as base64. All of them are empty Java HashMaps
  (0 entries).
- **"Orphan strings" are not lost content.** There are 3,649 of them. They are leftovers from earlier saves (old
  timestamps, operator names, hash numbers). I checked the classes that matter for our four features.
- **Everything else is unchanged.** Apart from the role fix and two new descriptive attributes on Java values, the
  output is identical to the original. I diffed all 4,177 files to confirm.
- **New output.** Each run now writes `extraction_audit.json`, which lists every repair and every undecoded value.

The original extractor is not kept in this repository; the fixed `pega_zip_parser.py` replaces it.
A RAP never contains case data, runtime-only fields, or usable passwords (they are encrypted or hashed).
See `skills/pega-ui-foundation/references/extraction-accuracy.md`.

---

## 2. What each feature becomes

### Questionnaire: SurveyJS, never Camunda Forms
In Pega, users fill in *screens*: Constellation **views**, older **sections**, and **Pega Survey question pages**. A
**flow action** shows a screen at a step of the process (an *assignment*), and the assignment decides who does the step.

| Pega | Becomes |
|---|---|
| View / section / question page | `surveys/<Form>.json` (SurveyJS); Pega property name = question name = Camunda variable |
| Field controls (text, email, number, currency, date, checkbox, dropdown, radio, multi-select, file, grid...) | SurveyJS question types (data table `control_map.json`) |
| Picklists, field values, data pages | `choices` / `choicesByUrl` |
| Required / visible / read-only **conditions** (incl. When rules) | `isRequired`/`requiredIf`, `visibleIf`, `enableIf`, translated automatically |
| Question page sequence (questionnaire flow) | multi-page survey; answer scores kept (`computeScore`) |
| Assignment + flow action | Camunda **user task** with form key `surveyjs:<Form>`. C7: `camunda:formKey`. C8: `zeebe:formDefinition externalReference` |
| Work queue (work basket) | Camunda **candidate group** (`Maker@hsbc` -> `maker-hsbc`) |

React: `TaskFormPage` loads a task, picks its form, shows it, and completes the task. It does this through
`camundaClient.js`, which hides the differences between Camunda 7 and 8.

### Correspondence: React components with the same content
| Pega | Becomes |
|---|---|
| E-mail/SMS template (`Rule-Obj-Corr`) | `emails/<Name>.jsx`, the template as JSX with merge fields as `data` props |
| Merge fields, conditional blocks, loops, embedded pages, included fragments | `{fmt(get(d,"X"))}`, ternaries, `.map()`, scoped pages, child components |
| Who sends it, when, to whom, with what subject | `correspondence.json` (activity step or flow step, trigger, recipient, subject, guarding condition) |
| Sending | **C7:** external task `pega-send-correspondence`. **C8:** job worker, same type. A Node worker renders with React and sends over SMTP. On C8 the Email connector can be used instead. |

**Fidelity is proven, not assumed.** For each template, (A) the parsed template re-serialises to the stored HTML, and
(B) React's rendered output equals an independent rendering with the same values, with each condition both true
and false. Result: **7/7 exact** on HSBCPaym, plus the complex fixture template.

### Reports: React charts and tables
| Pega | Becomes |
|---|---|
| Report Definition (columns, `@@pxDay` etc., COUNT/SUM/AVG..., group-by, filters, "Last 7 Days", parameters, sort) | `specs/<Report>.json` + one SQL query (`reports.sql.json`) |
| Chart type (Column, Bar, Line, Area, Pie/Donut, Funnel, Gauge, Combo, Scatter...) | Recharts component (`ReportChart.jsx`), with stacking and series-per-value |
| Insight / dashboard landing page | `ReportView` / `dashboards/<Page>.jsx` |
| Data page backed by a report | `GET /api/datapages/D_...`, which SurveyJS dropdowns also use |
| Where the data comes from | A reporting table per case type, filled from Camunda (C7 History API / C8 v2 search API sync scripts). Camunda does not keep queryable business data. |

### Portals: role-based React shell
| Pega | Becomes |
|---|---|
| Portal + navigation | React routes per portal (`PortalApp.jsx`), guarded by role (`RoleGate`) |
| Access group / persona | role + default portal after login (design-time studios are excluded) |
| "My work", work queues | `TaskInbox`: tasks assigned to me + my groups' tasks (C7 and C8) |
| "Create case" | `CreateCase`, which starts the process and records the creator |
| Operators, work groups, roles | `identity/camunda7.json` (groups + authorizations) and `camunda8.json` (roles, groups, authorizations) + seed scripts. No passwords, ever. |

---

## 3. Results on the real HSBCPaym RAP (about 35 seconds, one command)

| Feature | Output |
|---|---|
| Questionnaire | 5 SurveyJS forms, 27 fields, 4 wired to user tasks (Maker / Checker queues, case creator) |
| Correspondence | 7 templates (7/7 exact), 5 send points with recipient (`EmailId`), subject and trigger resolved |
| Reports | 8 reports (2 charts, 6 tables), 12 data pages (5 report-backed), 1 dashboard |
| Portals | 2 portals, 9 nav items, 2 roles, 2 work queues (out of 137 work queues in the export, the rest belong to other apps) |

**Defects in the Pega app itself.** These were found by generic rules, not hard-coded. The business must decide
whether to fix or keep each one:
1. Mail step `CheckerMail` #6 sends **DetailsMismatch** when the outcome is **Valid**. It is a copy/paste guard; the
   report names the intended guard and subject.
2. Scheduled activity `DailyRemainder` sets a subject but never sends, and its scheduler is disabled. The
   `DailyStatus` mail is never sent today.
3. Claim intake routes work to one hard-coded person (an e-mail address), not to a queue.
4. Every Pega chart in this app is defined but **disabled**. React respects that by default (table view);
   `chartMode="always"` shows them.

---

## 4. Evidence (tests)
`python tests/run_tests.py --rap <zip> --node-modules <dir>` gives **229 checks, 229 passed** (at hand-over). It covers:
- a synthetic Pega app covering everything the real export lacks: dropdown, checkbox, date, number, required-if,
  embedded page, legacy grid, PegaQ pages and matrix, mail conditionals, loops and fragments, SUM/stacked/donut
  reports, relative dates, grouped filter logic, role portal with a design-time studio;
- BPMN validity per engine. C7 files use only `camunda:` attributes, C8 files only `zeebe:` attributes, and no Camunda
  Forms appear anywhere;
- that no passwords, hashes or encrypted values appear in any output;
- every generated React file compiles. Every form loads in real SurveyJS and its conditions behave (e.g. adult/child
  visibility). Every chart draws SVG marks. Portals allow and deny by role. Camunda 7/8 request shapes are correct.
  The mail worker renders.

Without Node the Python-only checks (140) also all pass.

---

## 5. What is NOT verified: say this to stakeholders
| Item | Why | What to do |
|---|---|---|
| **Pega Survey (PegaQ) property names** | HSBCPaym has no PegaQ rules; Pega docs describe the screens, not the stored names | Converter uses alias tables and writes `pegaq_discovery.json` (seen vs understood). On the first real PegaQ export, add the names it lists. |
| Camunda 8 REST paths / 8.8 permission names | Written from knowledge, not run against a live cluster | Check against your cluster's API reference. 8.5 and older use the Tasklist v1 API. |
| SurveyJS dropdown rendering in Node | The widget needs a browser DOM | Model and logic are tested; render it in the browser. |
| Display formats (dates/amounts in mails) | Pega format rules are not in the template | Agree on formats once in `fmt()`. |
| Report privileges, row-level security | Not generated | Enforce in the report API. |
| SLA durations, theme/CSS | Only rule names exist in the export | Ask the business. |
| Process flow (BPMN of the whole case) | Another team's scope | These skills emit the user-task / send-task snippets they paste in. |

---

## 6. Compared with the earlier package (`pega-to-camunda-skills`)
- Camunda 7 **and** 8 support, where it was 8-only before.
- No application names hard-coded. The earlier code had `'EMPO' in name`, `DEFAULT@TRUVIQ` and `ThankYou_English`. Scope
  now comes from the application's own ruleset list.
- New features:
  - Pega Survey question pages and legacy sections;
  - dropdowns, checkboxes, dates and conditional required fields;
  - mail conditionals, loops and fragments as real React components, where before they were HTML strings;
  - SQL and an API for reports, plus Camunda data sync;
  - identity seeding;
  - a portal app.
- One script per feature instead of one combined `build_models.py`, matching how your team split the work.

## 7. Run it
```bash
python skills/pega-ui-foundation/scripts/run_ui_migration.py <RAP.zip> out --camunda both --node-modules <dir>
```
Then read `out/MIGRATION_REPORT.md`. Its findings are graded **error** (not converted), **defect** (bug in Pega),
**warning** (assumption to confirm) and **info**.
