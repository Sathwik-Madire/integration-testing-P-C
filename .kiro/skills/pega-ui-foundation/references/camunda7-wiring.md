# Pega UI Camunda 7.24 wiring guide

Use only when building or verifying Camunda 7 outputs (`--camunda 7`).

- **BPMN extensions:** `xmlns:camunda="http://camunda.org/schema/1.0/bpmn"`, `modeler:executionPlatform="Camunda Platform"`.
- **User tasks & SurveyJS:** `camunda:formKey="surveyjs:<FormId>"`, `camunda:candidateGroups`, `camunda:assignee="${pxCreateOperator}"`. Never use `zeebe:` elements or `externalReference`.
- **Expressions:** JUEL (`${ValidationOutcome == 'Valid'}`), single-quoted strings; `S(...)` requires Spin enabled.
- **External workers (`correspondence`):** `camunda:type="external" camunda:topic="..."`, `<camunda:inputOutput><camunda:inputParameter>` parameters; run with `assets/worker/c7-worker.mjs`.
- **REST & task completion (`portals`, `questionnaires`):** `/engine-rest/task`, typed variables (`String`, `Integer`, `Long`, `Double`, `Boolean`, `Json`) via `camundaClient.js`.
- **Identity & reporting (`portals`, `reports`):** `seed-camunda7.mjs` (`/group/create`, `/authorization/create`) and `sync-camunda7.mjs` (History REST `/history/process-instance`, `/history/variable-instance`).
