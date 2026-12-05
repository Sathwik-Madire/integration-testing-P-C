# Sample: Loan Origination (Camunda 7.24 Spring Boot)

A complete Camunda 7.24 Spring Boot process application used as input for the C7 → C8 migration
pipeline (models **and** code). Package `com.acme.loan`, Java 17, Spring Boot 3.5.

```
pom.xml
src/main/java/com/acme/loan/
  LoanApplication.java                 @SpringBootApplication @EnableProcessApplication
  delegate/CreditScoreDelegate.java    JavaDelegate @Component("creditScoreDelegate"), throws BpmnError
  delegate/NotifyApplicantDelegate.java JavaDelegate via camunda:class, field injection
  external/FraudCheckHandler.java      @ExternalTaskSubscription("fraud-check") ExternalTaskHandler
  listener/ReviewCompleteListener.java TaskListener (complete)
  listener/AuditExecutionListener.java ExecutionListener (process start/end, end event)
  web/LoanController.java              REST: start, correlate message, task query, claim, complete
src/main/resources/
  application.yaml                     camunda.bpm.* (admin user, generic properties, job execution, client)
  META-INF/processes.xml               process archive
  loan-origination.bpmn                process loan-origination
  loan-risk.dmn                        decision loan-risk (UNIQUE)
  forms/review-loan.html               embedded Tasklist form
src/test/java/com/acme/loan/
  LoanOriginationProcessTest.java      ProcessEngineExtension + camunda-bpm-assert + Mocks + c7-mockito
  LoanRiskDecisionTest.java            standalone DmnEngine test
src/test/resources/camunda.cfg.xml     in-memory engine with MockExpressionManager
```

Run (Camunda 7): `mvn spring-boot:run`, then Cockpit/Tasklist at http://localhost:8080 (demo/demo).

```
POST /api/loans                       {"businessKey":"LOAN-1","applicantName":"Ada","applicantEmail":"ada@example.com","loanAmount":25000,"employmentType":"EMPLOYED"}
GET  /api/loans/tasks
POST /api/loans/tasks/{taskId}/complete {"approved":true,"offeredRate":4.9}
POST /api/loans/LOAN-1/documents?documentCount=3
```

## Process walk-through

1. **Loan requested** — none start event with a generated form (`camunda:formData`: string/long/enum/boolean, `required`, `min`, `max`, `maxlength`).
2. **Risk assessment** (embedded subprocess):
   - *Calculate credit score* — `camunda:delegateExpression="${creditScoreDelegate}"`, `asyncBefore`, `failedJobRetryTimeCycle R2/PT1M`; throws `BpmnError("LOAN_REJECTED")` below score 400; sets `reviewSla`.
   - *Check for fraud* — external task, topic `fraud-check` (`FraudCheckHandler`; may also `handleBpmnError`).
   - *Evaluate risk* — business rule task → DMN `loan-risk`, `resultVariable="riskResult"`, `mapDecisionResult="singleResult"` (a map with `riskLevel`, `maxInterestRate`).
   - gateway `${riskResult.riskLevel == 'HIGH'}` → **error end event** `LOAN_REJECTED`; default → end.
3. Error **boundary** `LOAN_REJECTED` on the subprocess catches both the delegate's `BpmnError`, the external worker's BPMN error and the error end event → *Notify applicant (declined)*.
4. Gateway `${riskResult.riskLevel == 'LOW' && loanAmount <= 10000}` skips review; default → **Review loan** (`candidateGroups="loan-officers"`, `formKey="embedded:app:forms/review-loan.html"`, task listener `class` on `complete`), with an interrupting **timer boundary** `${reviewSla}`.
5. Review leaves through **conditional sequence flows directly on the task** (`${approved}` / `${!approved}`).
6. **Documents received** — message catch `DocumentsReceived`, correlated from `LoanController` with `createMessageCorrelation("DocumentsReceived").processInstanceBusinessKey(...)`.
7. *Notify applicant (approved/declined)* — same `camunda:class` with different `camunda:field notificationType`.
8. Process-level `start`/`end` execution listeners and an `end` listener on *Loan approved* (`AuditExecutionListener`).

## Migration coverage (references: `.claude/standards/migration.md`)

| Feature | Standard row | Expected outcome |
|---|---|---|
| `camunda:versionTag`, `historyTimeToLive="P30D"`, `jobPriority` on process | §5.1 | versionTag kept (8.6+), others removed INFO |
| generated start form | §5.9 generated | `form-generated` TASK |
| embedded subprocess | §4 | kept |
| `delegateExpression="${creditScoreDelegate}"` | §3 | job type `creditScoreDelegate` |
| `asyncBefore` + `failedJobRetryTimeCycle R2/PT1M` | §5.1 | removed / `retries="2"` REVIEW |
| `throw new BpmnError(...)` in delegate | §6 | `CamundaError.bpmnError(...)` |
| `execution.setVariable`, `getProcessBusinessKey()` | §6 | output map; `business-key` |
| external task `fraud-check` + `@ExternalTaskSubscription` handler, `complete`/`handleFailure`/`handleBpmnError` | §3 external, §6 | job type `fraud-check`, `@JobWorker` |
| DMN `loan-risk` UNIQUE, two outputs, `integer`/`long`/`double` typeRefs | §5.6 | `zeebe:calledDecision`, `dmn-type` REVIEW |
| `mapDecisionResult="singleResult"` + gateway reading `riskResult.riskLevel` | §5.6 | `decision-result-mapping` REVIEW (context result) |
| JUEL `==`, `&&`, `<=`, map property access | §5.2 | FEEL `=`, `and`, `<=`, `riskResult.riskLevel` |
| error end event + error boundary on subprocess | §4 error events | kept (static code `LOAN_REJECTED`) |
| user task literal `candidateGroups`, embedded `formKey` | §5.5, §5.9 | `zeebe:assignmentDefinition`; `form-embedded` BLOCKER |
| task listener `class` on `complete` | §5.5 | `completing` listener (8.8+) |
| interrupting timer boundary with JUEL `${reviewSla}` | §5.10 | FEEL `=reviewSla`, `timer` REVIEW |
| conditional sequence flows leaving a user task | §4 | `conditional-flow` TASK (insert gateway) |
| message catch `DocumentsReceived` correlated by business key | §5.10 | correlation key from controller (`business-key` / key variable) |
| `camunda:class` used twice with different `camunda:field` | §3 collision note, §5.3 | same job type `notifyApplicantDelegate`; field → ioMapping, `field-injection` REVIEW |
| process-level and end-event execution listeners (`class`) | §5.11 | `zeebe:executionListener` (8.6+) |
| `RuntimeService.startProcessInstanceByKey(key, businessKey, vars)` | §6 | `newCreateInstanceCommand` + business id/variable |
| `createMessageCorrelation(...).processInstanceBusinessKey(...).correlate()/correlateWithResult()` | §6 | `newCorrelateMessageCommand` with correlation key |
| `taskService.createTaskQuery()...list()`, `claim`, `complete` | §6 | user task search / assign / complete; eventual consistency open item |
| `processInstanceId` returned to REST clients | §6 | becomes `processInstanceKey` (long) |
| `camunda.bpm.*` config incl. `generic-properties`, `job-execution`, `client.*` | §6 | `camunda.client.*` |
| Spin JSON (`defaultSerializationFormat: application/json`) | §6 | JSON only |
| `@EnableProcessApplication` + `processes.xml` | §6 | deployment via `@Deployment`/auto-deploy in C8 |
| `ProcessEngineExtension`, `@Deployment`, `BpmnAwareTests` (`isWaitingAt`, `execute(job())`, `complete(task())`, `complete(externalTask())`), `Mocks.register`, c7-mockito `registerJavaDelegateMock` | §6 tests | `test-migration` → CPT (8.9+) |
| `DmnEngine` unit test | §6 tests | `test-migration` |

Note on dependencies: the classic `org.camunda.bpm.extension.mockito:camunda-bpm-mockito` is continued as
`io.holunda.c7:c7-mockito` (same `org.camunda.community.mockito` API), which is what the pom uses.
