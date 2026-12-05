# Enterprise Loan Lifecycle Platform: Design (Scope B)

Source: `Enterprise_Loan_Lifecycle_Management_BRD.md` (BRD). Date: 2026-11-13.

## Intent and why
Turn the BRD into a **working Camunda 7.23 application that runs end to end on H2**: executable BPMN/DMN/forms authored with the `camunda7` skill, plus a Spring Boot app with the delegates, integration layer and tests that make them run. The BRD's final outcome is "a working enterprise application rather than a collection of isolated workflow diagrams".

## Goals
- Main process `loan-lifecycle` plus the 16 BRD subprocesses as separate BPMN files wired by call activities.
- 8 DMN tables (BRD 7.6): customer eligibility, document completeness, credit risk class, DTI eligibility, LTV eligibility, approval routing, interest rate, exception classification.
- Java delegates for every service step; mock integrations behind interfaces (identity, credit bureau, document processing, banking data, fraud, notification, e-signature, payment, core banking).
- Shared integration component: retry policy, idempotency key, correlation id, error classification (temporary vs permanent), audit log, timeout reconciliation (check real status before retry).
- Camunda Forms (`.form`, `formRef`) on every user task; candidate groups = the BRD's 12 roles.
- Tests: unit (DTI, LTV, schedule, idempotency), workflow tests per process, and end-to-end scenarios AC-001 to AC-013.
- All 4 products (personal, home, business, vehicle) via product-specific DMN/config, no change to the core lifecycle.

## Non-goals (this build)
Customer portal, management dashboard, administration portal; real external providers; production DB; real auth beyond Camunda's built-in users/groups; Camunda 8 / `zeebe:` anything.
Tasklist and Cockpit act as the employee workspace and ops dashboard.

## Anti-goals
- A process that passes lint but hangs at an unimplemented stub. After implementation no stub markers remain.
- Hardcoded approval thresholds in Java or in BPMN conditions (BRD 7.5). They live in DMN.
- An escalation that silently approves, rejects or completes a task (BRD 9.3).
- Duplicate financial transactions on retry.

## Constraints
- Camunda 7.23.0, Spring Boot starter, H2 for dev/demo only; separate dev profile.
- Skill rules: never hand-write DI (use `layout`); never drop `camunda:` extensions; set `isExecutable` and `historyTimeToLive`; JUEL in BPMN, FEEL only in DMN; every file passes `validate` and `lint`.
- Skill requires `npm install` in `skills/camunda7`; conventions + catalog confirmed before authoring.

## Approaches considered
1. **Delegates + call activities + Camunda Forms (chosen by the user).** Simple, testable, one deployable. Cost: delegates are transactional, so slow integrations need `asyncBefore` and retry config.
2. External tasks/workers for every integration: best decoupling (BRD 12.2), but about 15 workers plus polling is excessive for a demo.
3. Hybrid (delegates plus external tasks for async integrations): more faithful, but two execution styles to build and debug.

## Decisions (as decided)
- Approach 1 (user choice). Scope B (user choice).
- Spring Boot + Camunda 7.23 + H2, Tasklist/Cockpit as the UI, mock integrations with failure switches (my call; user did not object).

## Builder's calls (mine, to be checked)
- Build order: catalog, then DMN, then subprocesses (leaf first), then main process, then Java app, then tests.
- Catalog written from the BRD and confirmed with the user before authoring BPMN.
- Mock integrations are deterministic from input (e.g. NIC/amount patterns) plus a runtime fault-injection flag, so each AC is reproducible.
- Domain data (24 entities in BRD 11): only the entities the flow needs are persisted as JPA tables (customer, application, loan account, schedule, payment, integration transaction, audit record); the rest stay process variables. Flyway migrations.
- Approval authority is enforced in a delegate/listener checking the approver's group against the DMN-selected level; the attempt is rejected and audited (AC-011).
- SLA: timer boundary events with configurable ISO durations from config; first reminder, then escalation to a manager group, plus an SLA-breach audit record.
- Multi-level approval: a loop of user tasks driven by the routing DMN's list of levels.
- Project layout: `loan-platform/` (Maven) beside the skill: `src/main/resources/{bpmn,dmn,forms}`, `src/main/java`, `src/test/java`; plus `<process>-activities-spec.md` if anything is stubbed.

## Further builder's calls (from the builder check; all mine, mark as such)
- **Subprocesses:** the BRD names exactly 16 (Process 1-16, section 5.2). Each is its own BPMN, invoked by a call activity from `loan-lifecycle`. Processes 13-16 (repayment, collections, restructuring, closure) are also call activities, but the repayment schedule is driven by short, configurable timer durations, so a demo run finishes in seconds.
- **Collateral/product variation:** core lifecycle stages are unchanged. Home and vehicle add a conditional collateral/valuation step (gateway on product); the other product differences (thresholds, documents, rates) are DMN rows and config.
- **Time:** all SLA/instalment timers take ISO durations from config (short in dev). Tests advance time with `ClockUtil` and execute jobs, so AC-007, AC-009, AC-010 are deterministic.
- **Demo/test flow:** scenarios are automated tests that complete tasks through the engine API. For manual use, the app seeds demo users and groups for the 12 roles and ships a short runbook for Tasklist/Cockpit.
- **Segregation of duties:** a task listener on `complete` reads the authenticated user, checks group membership against the DMN-selected level, rejects and audits a violation (AC-011). The same user may not approve their own application or approve at two levels of one application.
- **Escalation:** a non-interrupting timer sends a reminder, then adds the manager group as a candidate and records an SLA breach. The task stays open and is never auto-completed.
- **Reconciliation/idempotency:** persisted idempotency keys for all integrations. A status-query reconcile path for payment, disbursement and core banking. Camunda job retries handle temporary failures; Java classifies errors and throws `BpmnError` for permanent ones. A timeout checks the real transaction status before any retry.
- **Persistence:** JPA for customer, application, loan account, schedule, payment, integration transaction, audit record, plus document and approval records. Everything else is JSON process variables.
- **Catalog checkpoint:** I write the catalog from the BRD and show you a summary before authoring BPMN.
- **Environment (checked):** Java 21, Maven 3.9, Node 24, Docker are installed. Smoke-deploy runs against the embedded Spring Boot engine's REST once the app exists; before that, each BPMN is checked with `validate`, `lint` and a workflow test.

## Left to the builder
Exact variable names (from the catalog), DMN thresholds (illustrative, configurable), package names, form field details, mock-provider internals, test fixtures.

## Risks
Large surface (about 17 BPMNs, 8 DMNs, about 30 delegates). Mitigation: leaf-first build, `validate`/`lint`/smoke-deploy at each step, and a workflow test per subprocess before the main process.
