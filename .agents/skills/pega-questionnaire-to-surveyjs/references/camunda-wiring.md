# Wiring a SurveyJS form to a Camunda user task

Pega: flow **assignment** (who) + **flow action** (which form, post-submit activity) + SLA.
Camunda: one user task carrying a custom form reference that only the React app understands.

## Camunda 7
```xml
<bpmn:userTask id="task_MakerReview" name="Maker Review"
    camunda:formKey="surveyjs:MakerReview" camunda:candidateGroups="maker-hsbc" />
```
React: `GET /engine-rest/task?candidateGroups=maker-hsbc` -> `task.formKey` -> `formFor(formKey)` ->
`GET /task/{id}/variables` -> render -> `POST /task/{id}/complete` with typed variables (`camundaClient.js` does the typing:
String / Integer / Long / Double / Boolean / Json).

## Camunda 8
```xml
<bpmn:userTask id="task_MakerReview" name="Maker Review">
  <bpmn:extensionElements>
    <zeebe:userTask />
    <zeebe:formDefinition externalReference="surveyjs:MakerReview" />
    <zeebe:assignmentDefinition candidateGroups="maker-hsbc" />
  </bpmn:extensionElements>
</bpmn:userTask>
```
React: `POST /v2/user-tasks/search {filter:{state:"CREATED", candidateGroup}}` -> `externalFormReference` ->
`POST /v2/user-tasks/{key}/variables/search` -> render -> `POST /v2/user-tasks/{key}/completion {variables}`.
Tasklist does not use candidate groups for visibility - the React inbox filters by the user's groups.

## Variables
Pega property `.Foo` -> variable `Foo` (same name, so conditions, mail merge fields and reports line up).
Embedded page `.Address.City` -> variable `Address` = `{ City }` (SurveyJS question `Address.City`; `toSurveyData`/`fromSurveyData`).

## After submit / routing / SLA
| Pega | Camunda |
|---|---|
| flow action `pyLocalActionActivity` (post-submit) | service task right after the user task (e.g. send mail - correspondence skill) |
| work basket routing | `candidateGroups` = slug of the work basket (`Maker@hsbc` -> `maker-hsbc`) |
| route to `.pxCreateOperator` | `assignee` = `pxCreateOperator` variable (set when the case starts - `CreateCase.jsx`) |
| route to a literal operator | **defect** - use a group or the creator |
| SLA rule | boundary timer event; durations are usually not in the export - ask the business |
| approval sub-process (`pyApprovalSection`) | user task with that view's form |
