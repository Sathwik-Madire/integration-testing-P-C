# Recorded runs (examples, not instructions)

## Contents
- 1. Loan sample, end to end
- 2. Lint after the gate is green
- 3. Invoice sample: what stops and why
- 4. Clean sample

Records of tool output from runs on a copy of each sample (workspace in an empty temp dir, builtin converter). Counts and ids are illustrative and change with the tools. `<ws>` = the workspace, `<P>` = `<ws>/<slug>`.

## 1. Loan sample, end to end (`.claude/skills/migrate-pipeline/scripts/samples/c7-loan-springboot`)

```
python .claude/skills/c7-assessment/scripts/c7_inventory.py --source <copy-of-sample> --workspace <ws>
```
```
  processes: loan-origination | flow elements: 20 | job types: 3
  findings: {'TASK': 19, 'INFO': 8, 'REVIEW': 15, 'BLOCKER': 1}
SLUG=loan-origination-camunda-7
```
```
python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project <P> --converter builtin
```
```
Converted 2 model(s) with the builtin-converter (target 8.9).
  findings: {'TASK': 8, 'REVIEW': 12, 'INFO': 3, 'BLOCKER': 1}
  job types: ['auditExecutionListener', 'creditScoreDelegate', 'fraud-check', 'notifyApplicantDelegate', 'reviewCompleteListener']
```
```
python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>
```
```
ERROR MESSAGE_SUBSCRIPTION  resources/loan-origination.bpmn  Event_DocumentsReceived  message 'DocumentsReceived' needs exactly one zeebe:subscription with a correlationKey
ERROR CONDITIONAL_FLOW      resources/loan-origination.bpmn  Flow_ReviewApproved       conditional flow leaves userTask 'Task_ReviewLoan'; only gateways may have conditions
ERROR CONDITIONAL_FLOW      resources/loan-origination.bpmn  Flow_ReviewDeclined       conditional flow leaves userTask 'Task_ReviewLoan'; only gateways may have conditions
Migration quality gate: FAILED (3 error(s), 0 warning(s))
```

Mechanical fixes (each is one `fix_models.py` command):
```
python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project <P> insert-gateways
  loan-origination.bpmn: inserted gateway Task_ReviewLoan -> Gateway_ReviewLoan_Outcome
python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project <P> set-correlation --message DocumentsReceived --key "=businessKey"
  correlationKey of 'DocumentsReceived' set to =businessKey
python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project <P> map-error-variables --error LOAN_REJECTED --vars creditScore,creditCheckedAt,reviewSla
  mapped creditScore,creditCheckedAt,reviewSla on 1 catch event(s) for error 'LOAN_REJECTED': loan-origination.bpmn:Event_LoanRejected
python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>
Migration quality gate: PASSED (0 error(s), 0 warning(s))
```

Before (C7, `src/main/resources/loan-origination.bpmn`) and after (`resources/loan-origination.bpmn`):

| Element | C7 | C8 produced |
|---|---|---|
| process | `camunda:versionTag="1.0.0"`, `camunda:historyTimeToLive="P30D"`, `camunda:jobPriority="10"`; `<camunda:executionListener class="...AuditExecutionListener" event="start"/>` | `<zeebe:versionTag value="1.0.0"/>`; `<zeebe:executionListener eventType="start" retries="3" type="auditExecutionListener"/>` (start and end) |
| `Task_CreditScore` | `camunda:delegateExpression="${creditScoreDelegate}" asyncBefore` + `failedJobRetryTimeCycle R2/PT1M` | `<zeebe:taskDefinition type="creditScoreDelegate" retries="2"/>` |
| `Task_FraudCheck` | `camunda:type="external" topic="fraud-check"` | `<zeebe:taskDefinition type="fraud-check" retries="3"/>` |
| `Task_EvaluateRisk` | `decisionRef="loan-risk" mapDecisionResult="singleResult"` | `<zeebe:calledDecision decisionId="loan-risk" resultVariable="riskResult"/>` |
| `Task_NotifyApproved` | `camunda:class=...NotifyApplicantDelegate` + `<camunda:field name="notificationType"><camunda:string>APPROVED</...>` | taskDefinition `notifyApplicantDelegate`, header `c7Class`, `<zeebe:input source="=&quot;APPROVED&quot;" target="notificationType"/>` |
| `Task_ReviewLoan` | `formKey="embedded:app:forms/review-loan.html"`, `candidateGroups`, `taskListener event="complete"` | `<zeebe:userTask/>`, `<zeebe:assignmentDefinition candidateGroups="loan-officers"/>`, `<zeebe:taskListener eventType="completing" type="reviewCompleteListener" retries="3"/>`; form NOT linked (BLOCKER, decision for the user) |
| timer | `${reviewSla}` | `<bpmn:timeDuration ...>=reviewSla</bpmn:timeDuration>` |
| conditions | `${riskResult.riskLevel == 'LOW' && loanAmount <= 10000}`, `${!approved}` | `=riskResult.riskLevel = "LOW" and loanAmount <= 10000`, `=not(approved)` |
| message | (none) | `<zeebe:subscription correlationKey="=businessKey"/>` on `bpmn:message` (set by `set-correlation`; `=businessKey` is a proposal the user confirms) |

Caveats seen in this run: (a) `insert-gateways` re-routes edges but the waypoints of `Flow_ReviewApproved` / `Flow_ReviewDeclined` are approximate, so open the file in the modeler or `.claude/skills/view-process/scripts/viewer/serve.js` and tidy the layout; (b) after the fix commands, `migration_query.py unresolved` still lists the related findings (C0013/C0019/C0020), so record `findingResolutions[]` yourself (the pack's acceptance record, not imported); (c) `convert_forms.py generate` leaves 2 forms undecided (generated start form needs acceptance, embedded `review-loan.html` is the BLOCKER).

## 2. Lint after the gate is green (same loan run)

```
python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P> --lint
  Start_RiskAssessment#name        error    Element is missing label/name         label-required
  Gateway_ReviewLoan_Outcome#name  error    Element is missing label/name         label-required
  Gateway_ReviewLoan_Outcome       warning  Element overlaps with other element   no-overlapping-elements
  Task_ReviewLoan#                 warning  <bpmn:UserTask> must have one extension element of type <zeebe:FormDefinition>
Migration quality gate: FAILED (1 error(s), 0 warning(s))
```
The gate is 0/0 without `--lint`; with `--lint` the linter result is added as one `BPMNLINT` error. Meaning: the inserted gateway has no name (a label the C7 file also lacked on `Start_RiskAssessment`), and the user task has no form yet (resolved by Stage 3). Fix by adding a `name` only where the user agrees; never rename ids. See `bpmn-lint.md`.

## 3. Invoice sample: what stops and why (sample from the originating pack, not in this repo; output not reproduced here)

```
python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project <P> --converter builtin
  Converted 4 model(s) with the builtin-converter (target 8.9).
  findings: {'REVIEW': 24, 'INFO': 13, 'TASK': 17, 'BLOCKER': 1}
python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>
  ERROR MESSAGE_SUBSCRIPTION  resources/invoice-approval.bpmn  Event_PaymentConfirmed  message 'PaymentConfirmed' needs exactly one zeebe:subscription with a correlationKey
  ERROR DMN_HIT_POLICY        resources/invoice-priority.dmn   invoice-priority        hit policy PRIORITY is not supported
  Migration quality gate: FAILED (2 error(s), 0 warning(s))
```
Nothing here is auto-fixed, because each error needs a human decision:

| Stop | Finding | Why it is a decision | Proposal to put to the user |
|---|---|---|---|
| `PaymentConfirmed` correlation key | `C0036 message-correlation` ("derive from C7 context") | the C7 sender's key is not in the models; guessing would route messages to the wrong instance | find the sender's `correlateMessage` call; if it used the business key, `fix_models.py set-correlation --message PaymentConfirmed --key "=<expr>"`; else open item |
| `invoice-priority` hit policy | `F0047/C0049 dmn-hit-policy` | C8 has no PRIORITY; the output order `"urgent","high","normal"` decides who wins | `FIRST` with rules sorted by that output order (rule `Rule_Overdue` -> "urgent" must precede `Rule_VeryLarge` -> "high") — user confirms; see `c7-dmn-conversion` |
| `approve-invoice.html` embedded form | `F0018/C0014 form-embedded` BLOCKER | UI technology change | rebuilt `.form` or `external` (`c7-forms-migration`) |
| `${mailService.sendReminder(execution)}`, `${auditLogger.invoiceCompleted(execution)}`, `${dateTime().plusDays(3).toDate()}` | `juel-method-call` | bean calls have no FEEL form | worker or listener job; `juel-to-feel` |
| groovy/javascript script tasks, groovy I/O mappings | `script-to-worker`, `input-output-complex` | scripts become job types `script-invoice-approval-Task_*` | worker, or FEEL if the script is a pure expression (`amount <= 50000`) |
| start listener on start event, `take` listener | `execution-listener-unsupported` | not supported at 8.9 | move logic into the first task's start listener or a worker |
| `Call_ArchiveDocuments` business key | `business-key` | propagation needs 8.10 | pass `businessKey` as a variable |

Elements converted mechanically in the same run (all in `resources/invoice-approval.bpmn`): `<zeebe:calledDecision decisionId="invoice-classification" resultVariable="approverGroups"/>`, `<zeebe:calledElement processId="archive-documents" propagateAllChildVariables="true" propagateAllParentVariables="false"/>` with two `zeebe:input`, `<zeebe:loopCharacteristics inputCollection="=invoice.lineItems" inputElement="lineItem"/>` on a multi-instance service task, `<zeebe:assignmentDefinition assignee="=starter"/>`, `<zeebe:priorityDefinition priority="60"/>`, and the connector task `http-connector` with `c7ConnectorId` header (review against the REST connector, `camunda-connectors`).

Forms in the same run (Stage 3): after marking bindings accepted (generated, relinked `archive-review`) and deciding the embedded form as `external`, `convert_forms.py link` printed `Linked forms in 2 BPMN file(s).` and wrote `<zeebe:formDefinition formId="archive-review" bindingType="deployment"/>`, `formId="c7-generated-invoice-approval-startevent-invoicereceived"` and `<zeebe:formDefinition externalReference="https://forms.example.invalid/approve-invoice"/>`. The gate still reported the same 2 decisions, so forms did not mask them.

## 4. Clean sample (sample from the originating pack, not in this repo; output not reproduced here)

Inventory `{'TASK': 2, 'REVIEW': 7, 'INFO': 1}`; builtin conversion findings `{'REVIEW': 5, 'INFO': 1}`; gate `PASSED (0 error(s), 0 warning(s))` with nothing to fix. Remaining work is code-side: 2 `transaction-boundary` TASK findings (confirm the delegates did not rely on the C7 transaction) and the 2 workers (`checkLeaveBalanceDelegate`, `notifyEmployeeDelegate`). A green gate here means the models are structurally deployable; it says nothing about worker behaviour.
