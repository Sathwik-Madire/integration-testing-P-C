# Pega UI Camunda 8 wiring guide

Use only when building or verifying Camunda 8 outputs (`--camunda 8`).

- **BPMN extensions:** `xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"`, `modeler:executionPlatform="Camunda Cloud"`.
- **User tasks & SurveyJS:** `<zeebe:userTask/>` + `<zeebe:formDefinition externalReference="surveyjs:<FormId>"/>` (`8.5+`), `<zeebe:assignmentDefinition candidateGroups="..." assignee="=pxCreateOperator"/>`. Never emit `camunda:` attributes or JUEL `${...}`.
- **Expressions:** FEEL (`=ValidationOutcome = "Valid"`), leading `=`, double-quoted strings, 1-based list indices (`List[1].X`).
- **Job workers (`correspondence`):** `<zeebe:taskDefinition type="..." retries="3"/>`, `<zeebe:taskHeaders><zeebe:header>`; run with `assets/worker/c8-worker.mjs` (`@camunda8/sdk`).
- **REST & task completion (`portals`, `questionnaires`):** `POST /v2/user-tasks/search` (React inbox filters by candidate group), `POST /v2/user-tasks/{key}/completion` with plain JSON values.
- **Identity & reporting (`portals`, `reports`):** `seed-camunda8.mjs` (`/v2/roles`, `/v2/groups`, `/v2/authorizations`, `8.8+`) and `sync-camunda8.mjs` (`POST /v2/process-instances/search`, `/v2/variables/search`).
