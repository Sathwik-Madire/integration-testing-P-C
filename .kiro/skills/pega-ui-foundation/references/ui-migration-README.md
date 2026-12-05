# pega-ui-migration-skills

Agent Skills (agentskills.io format) that migrate the **user-facing** features of a Pega application to
**React + SurveyJS** on **Camunda 7 or Camunda 8**: questionnaires/forms, correspondence (e-mails), reports/charts,
role-based portals. Code does the conversion; the SKILL.md files tell an agent which script to run and how to read the result.

```
INTEGRATION_GUIDE.md                  FOR THE INTEGRATOR: data flow, usage, Camunda 7 vs 8, conventions, merge checklist
skills/
  pega-ui-foundation/                 START HERE - run_ui_migration.py (one command), pega_zip_parser.py (fixed), pegaxml.py, bpmn.py
  pega-questionnaire-to-surveyjs/     PegaQ question pages, Constellation views, legacy sections -> SurveyJS + user tasks
  pega-correspondence-to-react-email/ Rule-Obj-Corr -> React e-mail components + C7/C8 send workers (fidelity-tested)
  pega-reports-to-react-charts/       report definitions / insights -> Recharts + SQL + report API + Camunda data sync
  pega-portals-to-react/              portals / personas / access groups -> React portal + C7/C8 identity seeds
tests/                                fixture Pega app + 188 end-to-end checks (Python + Node) + robustness tests
reference-output/HSBCPaym/            exact output for the reference export (MIGRATION_REPORT.md first)
REPORT.md                             what was built, how it maps, what is verified, what is not
```

## Design principle (mandatory)
Anything that cannot be mapped with certainty is **flagged or stops the run** - nothing is guessed silently and no business logic, API
contract, configuration or dependency is invented. Every flag names the rule, the field/method and the exact reason.
Exit codes: **0** converted, nothing to review | **1** error / unsupported / unrecognised structure | **2** human review required |
**3** nothing to convert. On 1 and 2 no converted file is written unless `--allow-review` is passed (the exit code never changes).
Catalogue: `skills/pega-ui-foundation/references/review-flags.md`.

## Use
```bash
python skills/pega-ui-foundation/scripts/run_ui_migration.py <RAP.zip> out --camunda both [--node-modules <dir>]
```
Install for an agent: copy the five `skills/*` folders into your skills directory unchanged (feature skills import
`../pega-ui-foundation/scripts`). Python 3.9+ standard library only; Node 18+ only for the e-mail fidelity test and workers.

## Test
```bash
python tests/run_tests.py --rap <HSBCPaym.zip>                       # Python checks
python tests/run_tests.py --rap <HSBCPaym.zip> --node-modules <dir>  # + React/SurveyJS/Recharts runtime checks (188 total)
python tests/robustness_tests.py <any RAP.zip>                       # nested zip, renamed/split jars, corrupted record/file,
                                                                     # missing contents.txt, odd rule shapes, non-RAP zip
```
`<dir>` needs: react@18 react-dom@18 react-router-dom@6 survey-core@2 survey-react-ui@2 recharts@2 esbuild express pg.

Tested on 4 different Pega exports: HSBCPaym, BankProc, Loan Management, USBank.
