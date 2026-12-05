---
name: pega-correspondence-to-react-email
description: Converts Pega correspondence (Rule-Obj-Corr e-mail/SMS templates, Rule-Corr-Fragment includes) into React components with the same content and the merge fields as props, finds where and when each mail is sent (activities, flow shapes, flow-action submit, job schedulers, queues) and generates Camunda 7 external-task / Camunda 8 job-worker send steps plus a Node worker. Use for any Pega mail, notification or correspondence template migration.
license: Proprietary
compatibility: Python 3.9+. Fidelity test and worker need Node 18+ with react, react-dom, esbuild. Uses .claude/skills/pega-ui-foundation/scripts.
metadata:
  version: "1.0.0"
---

# Pega correspondence -> React e-mail components + Camunda send steps

## Run
```bash
python .claude/skills/pega-correspondence-to-react-email/scripts/convert_correspondence.py <xml_out> <out> --camunda 7|8|both --verify --node-modules <dir>
```
`--verify` proves every component renders exactly the Pega template (see Fidelity). Without Node only the parse round-trip runs.

## Output (`<out>/correspondence/`)
| File | Use |
|---|---|
| `emails/<Name>.jsx` | React component `({ data, params, when })` - JSX tree = stored Pega HTML |
| `emails/fragments/*.jsx` | `pega:include` fragments |
| `emails/index.js` | `EMAILS` registry + `subjectFor(id, data, params, sendId)` |
| `emails/conditions.js` | Pega When rules as JS (used by `pega:when test=`) |
| `original/<Name>.html` | stored body byte-exact (diff / audit) |
| `correspondence.json` | templates, **send sites** (recipient, subject, account, guard When, triggers), notifications, mail accounts (no secrets) |
| `camunda7/`, `camunda8/` | send-task fragment (guards as JUEL / FEEL) + one demo `.bpmn` per send + timer process per active schedule |
| `worker/` | `renderEmail.mjs`, `c7-worker.mjs`, `c8-worker.mjs`, `mailer.mjs`, `build-emails.mjs`, `package.json` |
| `fidelity_report.json`, `issues.json` | proof + findings |

## Template constructs (all converted, none retyped)
`<pega:reference>` / `<p:r>` / `<<.X>>` / `{.X}` -> `{fmt(get(d,"X"))}` · `pega:when`/`otherwise` -> ternary · `pega:forEach` -> `.map` ·
`pega:withEmbedded` -> page scope · `pega:include` -> component · `<style>` kept exact. Dropped and reported: HTML comments,
`<script>`, `on*` handlers, unknown `pega:*` tags. Details: `references/template-conversion.md`.

## Fidelity (why "same content" is guaranteed)
For every template: (A) parsed tree re-serialised == stored HTML; (B) React `renderToStaticMarkup` == independent Python
rendering with the same sample values, for every When true and false. Reference export: 7/7 exact.

## Sending
Worker topic / job type `pega-send-correspondence`; params `template`, `sendId`, `to | toVariable | toPartyRole`, `account`.
```bash
cd worker && npm install && npm run build && npm run start:c7   # or start:c8 ; MAIL_DRY_RUN=true for tests
```
C8 alternative: `RENDER_ONLY=true` -> worker returns `mailSubject`/`mailHtml`, then use the Camunda Email connector.
SMTP per Pega account via env (`SMTP_<ACCOUNT>_HOST` ...). Pega passwords are encrypted - never migrate them.

## Report these (issues.json **defect**)
- `send-guard-mismatch`: a send step guarded by another template's When (copy/paste) - shows the probable intended guard + subject.
- `scheduled-activity-sends-nothing`: scheduled activity sets a subject but never sends.
- also `scheduler-disabled`, `template-never-sent`, `empty-template` - say which mails are not live today.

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

Never guessed here: unresolved recipients (`recipient-unresolved`, `party-role-assumed`); untranslatable guards/subjects/When rules
(`guard-not-translated`, `subject-not-translated`, `when-not-translated`); mail value formats (`merge-field-format-assumed`); dropped template
content (`template-markup`); Pega notifications (`notification-not-implemented`); defects in the Pega mail logic (`send-guard-mismatch`,
`scheduled-activity-sends-nothing`) are reported, never silently "fixed". A fidelity failure is exit 1. Empty/placeholder templates are info
(and exit 3 when nothing else exists).

## Camunda 7 vs Camunda 8 - what differs for e-mail (apply the column that matches the target)
The React components, subjects, recipients and fidelity test are identical. Only the send step and its worker differ.

| | Camunda 7 | Camunda 8 |
|---|---|---|
| Send step | `<bpmn:serviceTask camunda:type="external" camunda:topic="pega-send-correspondence">` | `<zeebe:taskDefinition type="pega-send-correspondence" retries="3"/>` |
| Parameters (template, sendId, to, account) | `<camunda:inputParameter name="template">..` | `<zeebe:header key="template" value=".."/>` |
| Worker | `worker/c7-worker.mjs` (`camunda-external-task-client-js`, `npm run start:c7`) | `worker/c8-worker.mjs` (`@camunda8/sdk`, `npm run start:c8`) |
| Guard (Pega step precondition / When) | JUEL in a conditional flow / gateway | FEEL in an exclusive gateway placed BEFORE the send task |
| Alternative sender | none (SMTP in the worker) | `RENDER_ONLY=true`, then the Camunda Email connector sends `mailSubject` / `mailHtml` |
| Variables the worker reads | `task.variables.getAll()` | `job.variables` (plain JSON) |

Rules for the implementing agent:
- Pass `--camunda 7|8` as decided with the user. The same `correspondence.json` serves both.
- Guards are in `send-tasks.fragment.xml` as comments above each task, already in the right language for that folder; implement them as gateway conditions.
- Do not retype template text: re-run the converter. Do not change `pega-send-correspondence` without changing the worker.
- Written next to the output: `correspondence/CAMUNDA_NOTES.md`.

## Checklist
- [ ] `fidelity_report.json` failed = 0
- [ ] every send site mapped to a BPMN step for the chosen version; guards confirmed with the business
- [ ] defects decided (fix or keep Pega behaviour) - never silently "fixed"
- [ ] SMTP accounts configured via secrets; `fmt()` formatting (dates/amounts) agreed
