# Pega approvals → Camunda 7.24: mapping reference

Legend: ✔ seen in a real export (`CheckerDecision_Flow`, `RiskDecision`, `ComplianceDecision_Flow`) · 📖 documented for Camunda 7.24 · ◐ assumed or not verified.

## 1. Stored fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pxObjClass = Rule-Obj-Flow` ✔ | the flow | other → exit 1 |
| shape `pyModelProcess/pyShapes/*` with `pxObjClass = Data-MO-Activity-SubProcess` ✔ | a subprocess shape | candidate approval |
| `pyImplementation = pxApproval`, `pyRuleParamsStreamName = pzApprovalFlowWrapper` ✔ | an approval | one process; one of them alone → exit 1 |
| `pyMOName` ✔ | the shape name | process id `Approval_<Flow>_<Shape>`, task name |
| `pyCallParams/StepApprovalType` ✔ (`pzRuleParamsHolder/pyStepApprovalType`) | `Simple` / `Cascading` | the process pattern; other → exit 1 |
| `ApproverType = WorkBasket` ✔, `OperatorID` / `pyWorkBasketToAssign` ✔ | the work basket | candidate group `Checker@hsbc` → `Checker_hsbc`; other approver types → exit 1 |
| `ApprovalType = AuthorityMatrix` ✔, `DecisionTableName` ✔ | the approver list | business rule task calling the decision (decision id = the table name cleaned); other types → exit 1; table not in the export → exit 1 |
| `ApproverListPage`, `ApproverNameProperty` ✔ | the Pega page list and property | recorded in the report; the loop variable is `approverList` |
| `ApprovalAction = Continue` ✔, `RejectionAction = UpdateStatus` ✔ | actions | other values → exit 1 |
| `RejectionStatus` ✔, `RejectionMetaData` ✔ (`pyRejectStatus`), `ApprovalStatus` | statuses | variables `rejectionStatus`, `rejectionMetaData`, `approvalStatus` |
| `pyApprovalSectionName` ✔ | the screen | form id (cleaned); missing → exit 1 |
| `ApprovalSLA` ✔, `pySLAType` | the SLA rule; `Never` = none | the SLA is read from `Rule-Obj-ServiceLevel`: `pyEscalations/Goal`, `Deadline`, `Late` (`pyDays`, `pyHours`, `pyMinutes`, `pySeconds`, `pyInBusinessDays`) |
| `EmailApproval`, `PushNotificationIsEnabled`, `pyIsMobileApproval` ✔ (false) | not converted | `true` → review item |
| `pyOperatorToAssign` ✔ | default operator | the assignee when the approver list is empty |
| Decision shape `Data-MO-Gateway-Decision` → approval connector ✔ | routing | `routing` in the report (`pyExpression` translated to FEEL and JUEL; the connector name `true` / `false`) |
| `Data-MO-Container-SplitJoin` ✔ | parallel approvals | a note |
| subprocess shape whose `pyImplementation` names a flow with approvals ✔ | a call to an approval flow | `flowCalls` in the report |

## 2. The generated process (Camunda 7.24)
| Element | Content |
|---|---|
| `Approval` (user task) | `camunda:candidateGroups` (or `camunda:assignee` in a cascade), `camunda:formRef` / `camunda:formRefBinding` |
| `Gateway_Approved` / `Gateway_Outcome` | approve: `${approvalOutcome == 'approve'}` (JUEL) ; default flow = reject |
| `Task_Approved` | output parameters `approvalResult` = `${'approved'}` (and `approvalStatus`) |
| `Task_Rejected` | output parameters `approvalResult` = `${'rejected'}`, `rejectionStatus`, `rejectionMetaData` |
| `Task_Approvers` (cascading) | `camunda:decisionRef="RefundApprovalMatrix" camunda:mapDecisionResult="collectEntries" camunda:resultVariable="approverList"` (a `List` of approver names) |
| `Task_Init`, `Task_Next` | `level` = 0 / `level` + 1 |
| `Gateway_Any` | no approver: `${approverList.size() == 0}` |
| `Gateway_More` | more: `${level < approverList.size()}` ; default = done (approved) |
| the form | `<Section>.form`: radio `approvalOutcome`, text area `approvalComment`; `schemaVersion` 16 (◐) |

## 3. Not converted (designed in `docs/pega-approvals-to-camunda.md`)
| Pega | Camunda |
|---|---|
| Operator / manager approver types | assignee, or a lookup of the manager (needs org data) |
| Reporting Structure cascade | a lookup of the manager chain, then the same loop |
| email approval | email connector and a message on the reply |
| push / mobile approval | none |
| SLA escalations (urgency, Late repeat) | timer boundary events, by hand |
| business calendar | none (calendar time is used) |
| approval history, reassignment, delegation screens | Tasklist / Cockpit / Operate features |

## 4. Exit codes
| Code | Situations |
|---|---|
| 2 | AP-R1 groups (and AP-R10 authorizations on 8.9) · AP-R3 authority matrix · AP-R4 form · AP-R5 SLA · AP-R7 rejection mapping · AP-R8 default operator · AP-R9 behaviour not confirmed · AP-R12 empty approver list · email / push approval on · SLA rule missing or on business days |
| 3 | no approval shape in the flow |
| 1 | not readable / not a flow · `--export-dir` missing · StepApprovalType not Simple / Cascading · approver type not WorkBasket · ApprovalType not AuthorityMatrix · actions other than Continue / UpdateStatus · no section · no work basket / no decision table name / decision table not in the export · an approval-like shape that is not pxApproval + pzApprovalFlowWrapper · generated file invalid |
