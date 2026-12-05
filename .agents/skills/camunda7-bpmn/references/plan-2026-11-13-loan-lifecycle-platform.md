# Enterprise Loan Lifecycle Platform Implementation Plan

## Contents

- [Global Constraints](#global-constraints)
- [Review Focus](#review-focus)


> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Camunda 7.23 Spring Boot app (H2) that runs the BRD's loan lifecycle end to end: 1 main + 16 subprocess BPMNs, 8 DMNs, forms, delegates, mock integrations, and tests for AC-001..AC-013.

**Architecture:** `loan-lifecycle` calls 16 subprocess BPMNs via call activities. Every service step is a `@Component` JavaDelegate bound by `camunda:delegateExpression`. All external calls go through one `IntegrationClient` (idempotency, retry classification, reconcile, audit) onto mock providers with fault injection. Thresholds and routing live in DMN. BPMN is authored with the `camunda7` skill (`camunda-tool.mjs`), never with hand-written DI.

**Tech Stack:** Java 21, Maven 3.9, Spring Boot + `camunda-bpm-spring-boot-starter-webapp` 7.23.0 (Boot version per `skills/camunda7/references/spring-boot-setup.md`), H2, Flyway, Spring Data JPA, JUnit 5 + `camunda-bpm-assert`, Node 24 for the skill tool.

**Spec:** `docs/superpowers/specs/2026-11-13-loan-lifecycle-design.md` (BRD: `Enterprise_Loan_Lifecycle_Management_BRD.md`)

## Global Constraints
- Camunda Platform 7.23.0 only: `camunda:` namespace, never `zeebe:`; JUEL in BPMN, FEEL only in DMN.
- Every process `isExecutable="true"` with `camunda:historyTimeToLive="P30D"`; DMN decisions too.
- Never hand-write `bpmndi:`; run `layout` (add `--rebuild` after structural change). Never round-trip BPMN through plain bpmn-moddle.
- Every file passes `node skills/camunda7/scripts/camunda-tool.mjs validate` and `lint` with exit 0, and no `stub`/`formStub` properties remain at the end.
- Every user task has a candidate group (one of the 12 BRD roles) and a `camunda:formRef` to a `.form`.
- No approval thresholds in Java or BPMN conditions; they come from DMN (`approval-routing`).
- All timers are ISO durations read from config (`loan.timers.*`), short in the `dev` profile.
- H2 only under the `dev` profile; no production DB assumed.
- Project root `loan-platform/` (Maven); package `com.acme.loan`; resources in `src/main/resources/{processes,dmn,forms}`.
- The directory is not a git repo. Checkpoints use the verification commands; commit only if the user runs `git init`.

## Review Focus
1. Same customer/application submitted twice concurrently: exactly one proceeds, the other goes to duplicate investigation (BRD 13).
2. Payment commits at the provider but the job then fails or times out: retry must reconcile, not re-pay (AC-013).
3. A mid-flow resubmission after "returned for correction" (AC-002) must resume, not restart and re-create the customer/application.
4. Approver is also the applicant, or sits at two levels: rejected and audited (AC-011, FR-029).
5. Loan amount exactly on a DMN threshold boundary, and DTI/LTV with zero income or zero asset value (divide by zero): defined result, no exception.

---

### Task 1: App scaffold, dev profile, demo identities
**Files:** Create `loan-platform/pom.xml`, `LoanPlatformApplication.java`, `application.yaml`, `application-dev.yaml`, `DemoIdentitySeeder.java`; Test `ContextLoadsTest.java`
**Interfaces:** Produces: running engine; groups = 12 BRD roles (ids `customer`, `loan-processing-officer`, `verification-officer`, `credit-analyst`, `risk-manager`, `underwriting-manager`, `branch-manager`, `finance-officer`, `collections-officer`, `compliance-officer`, `system-admin`, `operations-manager`); demo user per role named after the group; config keys `loan.timers.*`.
- [ ] Run `npm install --prefix skills/camunda7`; run `npm test` there. Expected: all pass.
- [ ] Write `ContextLoadsTest.contextLoads_andSeedsAllTwelveGroups()` asserting `identityService.createGroupQuery().count() == 12` and `engine.getName()` non-null.
- [ ] Run it; expected FAIL (no project). Create the pom/app per `references/spring-boot-setup.md`; seed users/groups idempotently (`ApplicationRunner`).
- [ ] Run `mvn -f loan-platform test`; expected PASS.

### Task 2: Catalog and conventions (checkpoint with user)
**Files:** Create `loan-platform/catalog/loan-catalog.json` (schema: `skills/camunda7/assets/catalog.template.json`)
**Interfaces:** Produces: the single source of names used by all later tasks: `activities` (delegate bean names, e.g. `${dtiCalculatorDelegate}`), `forms`, `variables`, `messages`, `errors`, `decisions` (the 8 DMN ids), `roles`, `conventions`.
- [ ] Derive from the BRD: every service step of Processes 1-16 as an activity with inputs/outputs/error codes; every user task as a form; the 8 DMN ids; the 12 roles; conventions = Camunda Forms `formRef`, delegates, JUEL, `asyncBefore` on integration calls, HTTL `P30D`, `failedJobRetryTimeCycle` `R3/PT10S`.
- [ ] Add `catalog/README.md` listing naming rules (`kebab-case` process ids, camelCase beans/variables).
- [ ] **Stop and show the user a summary (activity/form/decision counts and the conventions) and wait for confirmation.**

### Task 3: Business rules as DMN
**Files:** Create 8 files in `src/main/resources/dmn/`: `customer-eligibility`, `document-completeness`, `credit-risk-class`, `dti-eligibility`, `ltv-eligibility`, `approval-routing`, `interest-rate`, `exception-classification` (.dmn, `decisionKey` = file name); Test `DmnDecisionTest.java`
**Interfaces:** Produces: decisions with outputs, e.g. `approval-routing(amount, product, riskClass, recommendation) -> levels: List<String>` (group ids in order, e.g. `["credit-analyst","branch-manager"]`); `credit-risk-class(score, dtiPct, fraudScore) -> riskClass ∈ LOW|MEDIUM|HIGH|CRITICAL`; `dti-eligibility(product, dtiPct) -> eligible`; `ltv-eligibility(product, ltvPct) -> eligible`; `interest-rate(product, riskClass, tenureMonths) -> annualRatePct`; `document-completeness(product, employmentType, presentDocs) -> missingDocs`. Use `COLLECT`/`FIRST` hit policy as appropriate. Thresholds illustrative.
- [ ] Write tests: `approvalRouting_amountOnThreshold_usesHigherLevel`, `approvalRouting_highRisk_addsRiskManager`, `dtiEligibility_atBoundary_isDefined`, `documentCompleteness_homeLoanWithoutPropertyDoc_listsMissing`, one per remaining table, using `DmnEngine`/`DecisionService`.
- [ ] Run; FAIL. Author DMNs from `assets/decision.template.dmn` and `references/forms-and-dmn.md`. Run; PASS.

### Task 4: Persistence and audit
**Files:** Create `db/migration/V1__loan_schema.sql`, entities + repositories under `com.acme.loan.domain` for `Customer, LoanApplication, LoanAccount, RepaymentInstalment, PaymentTransaction, IntegrationTransaction, AuditRecord, ApplicationDocument, ApprovalRecord`, `AuditService.java`; Test `AuditServiceTest.java`, `ApplicationRepositoryTest.java`
**Interfaces:** Produces: `AuditService.record(String businessKey, String actor, String action, String detailJson): AuditRecord` (append-only; no update/delete method); `LoanApplicationRepository.existsActiveByCustomerRefAndProduct(String customerRef, String product): boolean`; unique constraints on `customerRef`, `applicationRef`.
- [ ] Tests: `audit_isAppendOnly`, `duplicateApplicationRef_rejectedByConstraint`. Run FAIL; implement; run PASS.

### Task 5: Integration framework and mock providers
**Files:** Create under `com.acme.loan.integration`: `IntegrationClient`, `IdempotencyStore`, `IntegrationException` (`kind`: TEMPORARY, PERMANENT, AUTH, INVALID_RESPONSE, UNAVAILABLE, TIMEOUT), `ProviderPort` interfaces + `Mock*` for the 9 BRD integration categories, `FaultInjection` (runtime flags per provider+operation); Test `IntegrationClientTest.java`
**Interfaces:** Produces: `<R> R IntegrationClient.call(String provider, String operation, String idempotencyKey, String correlationId, Supplier<R> action, Supplier<Optional<R>> reconcile)`; behaviour: same key returns the stored result without re-invoking `action`; on TIMEOUT calls `reconcile` first and returns its result if present; TEMPORARY/UNAVAILABLE/TIMEOUT rethrown as `RuntimeException` (so job retries apply); PERMANENT/AUTH/INVALID_RESPONSE thrown as `BpmnError("INTEGRATION_" + kind)`; every call writes an `IntegrationTransaction` + `AuditRecord`.
- [ ] Tests: `sameIdempotencyKey_invokesProviderOnce`, `timeoutAfterCommit_reconcilesInsteadOfRetrying`, `permanentFailure_throwsBpmnError`, `temporaryFailure_throwsRetryable`, `concurrentSameKey_invokesOnce` (Review Focus 2). Run FAIL; implement; PASS.

### Task 6: Calculators
**Files:** Create `CalculationService` (`dti`, `ltv`, `schedule`), `dtiCalculatorDelegate`, `ltvCalculatorDelegate`, `scheduleGeneratorDelegate`; Test `CalculationServiceTest.java`
**Interfaces:** Produces: `BigDecimal dti(BigDecimal monthlyDebt, BigDecimal grossMonthlyIncome)` = debt/income×100, scale 2, returns `new BigDecimal("999.99")` when income ≤ 0; `BigDecimal ltv(BigDecimal loan, BigDecimal assetValue)` likewise; `List<Instalment> schedule(BigDecimal principal, BigDecimal annualRatePct, int months, LocalDate first)` (reducing-balance, last instalment clears balance exactly).
- [ ] Tests: `dti_matchesBrdFormula` (e.g. 2000/10000 → 20.00), `dti_zeroIncome_isCappedNotException`, `ltv_zeroAssetValue_isCapped`, `schedule_sumsToPrincipalPlusInterest_lastClearsBalance`. FAIL; implement; PASS.

### Task 7: Subprocesses 1-4 (onboarding, intake, documents, due diligence)
**Files:** `processes/customer-onboarding.bpmn`, `loan-application-intake.bpmn`, `document-verification.bpmn`, `customer-due-diligence.bpmn`; delegates under `com.acme.loan.delegate`; forms in `forms/`; Test `Subprocess1to4Test.java`
**Interfaces:** Each takes/returns variables from the catalog. Outcomes as variable `outcome` ∈ {ACCEPTED, RETURNED, REJECTED, ESCALATED} (intake), {VERIFIED, PENDING, INFO_REQUIRED, REJECTED, COMPLIANCE_REVIEW} (CDD). Duplicate customer/application → user task for `loan-processing-officer`. Missing docs → `Return for correction` user task for `customer`, then loops back (AC-002, Review Focus 3).
- [ ] Per process: write the workflow test (`@Deployment`, `ProcessEngineTests`) first, covering happy path and the BRD exception row; FAIL.
- [ ] Author BPMN with the skill loop (semantics+`camunda:` → `layout` → `validate` → `lint`); implement delegates; test PASS; `lint` exit 0.

### Task 8: Subprocesses 5-7 (credit, income/financial, fraud/risk)
**Files:** `credit-bureau-assessment.bpmn`, `income-financial-assessment.bpmn`, `fraud-risk-assessment.bpmn`, delegates, forms, `Subprocess5to7Test.java`
**Interfaces:** Credit delegates call `IntegrationClient` with key `"credit:" + applicationRef`; produce `creditScore, dtiPct, creditOutcome`. Fraud produces `fraudScore, riskClass` (via `credit-risk-class`); HIGH/CRITICAL → `risk-manager` investigation task (AC-004). Credit service unavailable → job retries then incident/suspend (AC-003).
- [ ] Tests: `creditUnavailable_retriesThenSucceeds_singleBureauRequest` (AC-003), `highRisk_routesToRiskReview` (AC-004). FAIL; author per skill loop; PASS.

### Task 9: Underwriting and multi-level approval with SoD and SLA
**Files:** `loan-underwriting.bpmn`, `multi-level-approval.bpmn`, `ApprovalAuthorityListener.java`, `SlaEscalationDelegate.java`, forms, `ApprovalTest.java`
**Interfaces:** Underwriting outputs `recommendation` ∈ {APPROVE, REJECT, CONDITIONAL, MORE_INFO, ESCALATE}. Approval evaluates `approval-routing` → multi-instance sequential over `levels`; `ApprovalAuthorityListener implements TaskListener` on `complete`: reads `Authentication` user, rejects (throws `BpmnError("UNAUTHORIZED_APPROVAL")` and audits) if user not in the level's group, equals the applicant, or already approved at another level. Rejection requires `rejectionReason`. Non-interrupting timer boundary: reminder, then add manager group as candidate + audit `SLA_BREACH`; task stays open.
- [ ] Tests: `amountAboveFirstLevel_routesToNextLevel` (AC-005), `rejection_recordsReason` (AC-006), `approvalOverdue_escalatesWithoutCompleting` (AC-007, uses `ClockUtil`), `wrongGroupApprover_rejectedAndAudited` (AC-011), `selfApproval_rejected` (Review Focus 4). FAIL; author; PASS.

### Task 10: Offer, agreement, disbursement (processes 10-12)
**Files:** `loan-offer-management.bpmn`, `agreement-management.bpmn`, `loan-disbursement.bpmn`, delegates, forms, `OfferToDisbursementTest.java`
**Interfaces:** Offer expiry = timer boundary `loan.timers.offerExpiry`; revised offer needs approval. Disbursement idempotency key `"disb:" + loanAccountId`; reconcile via payment-provider `status(txnRef)`; temporary failure → controlled retry, then `finance-officer` manual-resolution task (AC-008, AC-013).
- [ ] Tests: `disbursementTemporaryFailure_retriesWithoutDuplicate` (AC-008), `paymentTimeout_checksStatusBeforeRetry` (AC-013), `offerExpires_closesApplication`, `agreementNotSigned_requestsCompletion`. FAIL; author; PASS.

### Task 11: Servicing: repayment, collections, restructuring, closure (13-16)
**Files:** `repayment-management.bpmn`, `delinquency-collections.bpmn`, `loan-restructuring.bpmn`, `loan-closure.bpmn`, delegates, forms, `ServicingTest.java`
**Interfaces:** Repayment loop over instalments driven by `loan.timers.instalment`; failed payment → `delinquency-collections` call activity (AC-009); final settlement + zero balance → closure (AC-010); closure refuses a non-zero balance.
- [ ] Tests: `failedRepayment_startsCollections` (AC-009), `fullRepayment_closesLoan` (AC-010), `closureWithOutstandingBalance_refused`. FAIL; author; PASS.

### Task 12: Main process `loan-lifecycle`
**Files:** `processes/loan-lifecycle.bpmn`, `forms/`, `MainProcessTest.java`
**Interfaces:** Call activities to all 16 subprocesses by process id with `camunda:in`/`out` mappings; parallel gateway runs credit, identity (CDD) and income assessment, joined before underwriting (AC-012); collateral/valuation step only for home/vehicle (conditional gateway with default flow); any `INTEGRATION_*` BpmnError or unresolved critical exception ends in an exception state, never "completed" (BRD 13).
- [ ] Tests: `underwriting_waitsForAllThreeVerifications` (AC-012), `homeLoan_includesCollateralStep`, `personalLoan_skipsCollateralStep`, `criticalException_neverCompletesSuccessfully`. FAIL; author; PASS.
- [ ] Run `layout`, `validate`, `lint` on every `.bpmn`; all exit 0 with no stubs. Run `camunda-tool.mjs smoke http://localhost:8080/engine-rest <files> --cleanup` against the running app (`mvn spring-boot:run -Dspring-boot.run.profiles=dev`); expect no incidents.

### Task 13: End-to-end scenarios
**Files:** `src/test/java/com/acme/loan/e2e/AcceptanceScenariosTest.java`, `TestTaskDriver.java`
**Interfaces:** `TestTaskDriver.complete(String taskDefKey, String asUser, Map<String,Object> vars)` authenticates as the user and completes the task.
- [ ] One test per AC-001..AC-013 named `acNNN_<slug>`, each asserting the final state and audit records (e.g. AC-001 ends `DISBURSED` with audit entries for submission, verifications, decisions, approvals, disbursement). Run `mvn -f loan-platform verify`; expected all pass.

### Task 14: Docs and handoff
**Files:** `loan-platform/README.md` (run, profiles, demo users, Tasklist/Cockpit runbook, how to inject faults), `docs/DEPLOYMENT.md`, `docs/OPERATIONS.md`
- [ ] Document run/deploy/monitoring; confirm `grep -r "stub" loan-platform/src/main/resources/processes` returns nothing.
- [ ] Final report in the skill's format: Done / Needs you / Watch out, stating which checks were actually executed.
