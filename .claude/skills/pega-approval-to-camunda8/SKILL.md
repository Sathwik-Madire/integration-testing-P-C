---
name: pega-approval-to-camunda8
description: Convert the approvals of a Pega flow (Rule-Obj-Flow subprocess shapes with pyImplementation pxApproval and pzApprovalFlowWrapper: Simple / single approval by a work basket, Cascading approval from an authority-matrix decision table) into Camunda 8.9 (Zeebe) BPMN processes with user tasks, a Camunda Form and an approver-list decision call, pinned to Camunda 8.9 only. Use this skill when the user wants to migrate, map or convert Pega approvals, Approve / Reject steps, cascading approvals, approval chains, authority matrix approvals or the Pega approval flow wrapper to Camunda 8.9, Zeebe, Tasklist, Operate, user tasks or BPMN, asks how a Pega single or cascading approval is identified in the XML, or hands you flow XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Obj-Flow). For the authority matrix decision table use the pega-decision-table skills; for a Camunda 7.24 target use pega-approval-to-camunda7.
license: Proprietary
---

# Pega approvals → Camunda 8.9

A Pega approval asks a person (or a chain of people) to approve or reject a case. **Approvals are not DMN**: they wait for people, so each approval becomes a **BPMN process with user tasks** (a decision table only supplies the *list of approvers* in a cascading approval). This skill is **pinned to Camunda 8.9**: it writes only the elements and attributes that are documented for that version and refuses nothing silently.

## Deterministic: when to use the script and when not
**Use the script for everything below. It is deterministic: the same flow XML always gives the same files, and it never guesses.**

| Task | Use |
|---|---|
| Find the approvals in a flow; single or cascading; every stored setting | `scripts/convert_approval.py` (detection is a fixed rule: `pyImplementation = pxApproval` **and** `pyRuleParamsStreamName = pzApprovalFlowWrapper`) |
| Write the process, the form, the call snippet, the routing in front of the approval | the script |
| The approver list of a cascading approval | the **pega-decision-table** skill converts `DecisionTableName` (the authority matrix); the script only calls it |
| The approval **screen** (the Pega section) | a person (the script writes a minimal Camunda Form) |
| Groups, users, authorizations, the work status, the alternate stage | a person, from the review items |
| Anything the script stops on (exit 1) | **do not guess**: ask for a Pega export with that setting, then extend the script (Step 5) |

## Step 1: get the XML
The flow rule (`Rule-Obj-Flow`, Pega "View XML" or `extract_pega_rap.py` output) **and the export folder**: the script reads the authority-matrix decision table (`decision_tables/` or `other/Rule-Decision...`), the SLA rule (`other/Rule-Obj-ServiceLevel`) and the other flows (`other/Rule-Obj-Flow`). `pxObjClass` must be `Rule-Obj-Flow`.

## Step 2: run the converter
```
python scripts/convert_approval.py FLOW.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_approval.py --summary EXTRACTED_FOLDER        # every flow: how many approvals, single / cascading, exit code
```
Options: `--ack groups,decision,form,sla,rejection,behaviour` (or `all`), `--platform-version V` (default 8.9.0), `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review (only after `--ack`) | wire it (Step 4) |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, re-run with `--allow-review` |
| **3** | the flow has no approval shape (a flow that only *calls* approval flows, like `MakerReview_Flow`, is exit 3; the report lists `flowCalls`) | convert the called flows instead |
| **1** | an approval setting never seen in a real export, an approval-like shape, a missing decision table (JSON `error` says what) | **do not guess**: Step 5 |

A first conversion of a real approval ends with exit **2**: the groups, the form, the rejection mapping and the unconfirmed Pega behaviour need a person. `--ack` accepts a group once it is done.

## How an approval is identified (exact)
| XML field | Meaning |
|---|---|
| shape `pxObjClass = Data-MO-Activity-SubProcess` | a subprocess shape of the flow |
| `pyImplementation = pxApproval` **and** `pyRuleParamsStreamName = pzApprovalFlowWrapper` | **it is an approval**. One without the other, or a use case named "…Approval…", is an approval-like shape: exit 1 |
| `StepApprovalType` (in `pyCallParams`; `pyStepApprovalType` in `pzRuleParamsHolder`) | `Simple` (single) or `Cascading` |
| Simple: `ApproverType = WorkBasket`, `OperatorID` / `pyWorkBasketToAssign` | the work basket |
| Cascading: `ApprovalType = AuthorityMatrix`, `DecisionTableName` | the decision table that returns the approvers |
| `ApprovalAction = Continue`, `RejectionAction = UpdateStatus`, `RejectionStatus`, `RejectionMetaData`, `ApprovalStatus` | what happens after the decision |
| `pyApprovalSectionName` | the screen |
| `ApprovalSLA`, `pySLAType` | the service level (`Never` = none) |
| `EmailApproval`, `PushNotificationIsEnabled`, `pyIsMobileApproval`, `pyOperatorToAssign` | not converted / default operator |

## What the script writes (Camunda 8.9)
| Pega | Camunda 8.9 |
|---|---|
| Simple approval | process `Approval_<Flow>_<Shape>`: start → **user task** → "approved?" gateway → `approvalResult = "approved"` end, or (default flow) `approvalResult = "rejected"` end |
| work basket `Checker@hsbc` | `<zeebe:assignmentDefinition candidateGroups="Checker_hsbc" />` (group **IDs**; 8.9 shows tasks by **authorization**, not by candidate group) |
| approval screen | a minimal **Camunda Form** `<Section>.form` (`approvalOutcome` approve / reject, `approvalComment`) linked `<zeebe:formDefinition formId="Section" bindingType="deployment" />` |
| outcome | gateway condition `= approvalOutcome = "approve"` (FEEL) |
| Cascading, Authority Matrix | start → **business rule task** `<zeebe:calledDecision decisionId="RefundApprovalMatrix" resultVariable="approverList" />` → `level = 0` → "any approver?" → loop: "more approvers?" → user task `<zeebe:assignmentDefinition assignee="=approverList[level + 1]" />` (FEEL lists are 1-based) → "approved?" → `level + 1` → back; no more = approved; reject = rejected |
| empty approver list | the default operator (`pyOperatorToAssign`) decides; **without one the process fails closed and ends rejected** (review item AP-R12) |
| `ApprovalSLA` | `<zeebe:taskSchedule dueDate="= now() + duration(&#34;PT2H&#34;)" followUpDate="= now() + duration(&#34;PT1H&#34;)" />`: the SLA **deadline** is the due date and the **goal** the follow-up date; escalations are not converted |
| the Decision shape before the approval (`.Amount > 1000`) | **not generated**: the report's `routing` has the FEEL and JUEL condition, the true / false targets, for the gateway in the calling process |
| rejection | variables `rejectionStatus`, `rejectionMetaData` and `approvalResult = "rejected"`: the caller sets the work status and routes to the alternate stage |
| calling an approval | the report's `approvals[].callActivity` (a call activity, `<zeebe:calledElement processId="Approval_…" propagateAllChildVariables="true" />`); the caller branches on `approvalResult` |

## Review items and the answer to each
| Review item | What to do |
|---|---|
| AP-R1 / AP-R10 work baskets become candidate groups | create the groups (IDs as listed) and the authorizations that make the tasks visible in Tasklist (Admin) |
| AP-R3 the authority matrix | convert the decision table with the decision-table skill, keep the decision id; the 8.9 documentation does not state the result shape of a single-output RULE ORDER decision: check that `approverList` is a list of names |
| AP-R4 the form is minimal | build the real form from the Pega section |
| AP-R5 SLA | the deadline and goal became the due and follow-up dates; convert the escalations by hand; business days are not supported |
| AP-R7 rejection | set the work status and route to the alternate stage in the calling process |
| AP-R8 default operator | the user must exist |
| AP-R9 Pega behaviour not confirmed | run the test cases of `docs/pega-approvals-to-camunda.md` §7 in Pega and compare |
| AP-R12 empty approver list | confirm the assumed behaviour |
| email approval, push / mobile approval | not converted |

## Step 4: wire it in
Deploy the process(es) and the `.form` file(s) **together** (the form is bound at deployment). In the calling process put the call activity of the report where the Pega flow had the approval shape and a gateway on `approvalResult`; add the routing decision from `routing` in front. Variables the approval needs: `Amount` (or whatever the matrix reads) and, in a cascading approval, nothing else; it ends with `approvalResult`.

## Step 5: what the script refuses (exit 1) and how to extend it
Never seen in a real export, so **never generated**: `StepApprovalType` other than Simple / Cascading; **Simple** with an approver type other than `WorkBasket` (an Operator, the reporting manager, the work group manager, the cost center manager); **Cascading** with `ApprovalType` other than `AuthorityMatrix` (the **Reporting Structure**, `LevelsOfApproval`, `WhenRules`); an approval action other than `Continue` or a rejection action other than `UpdateStatus`; no section; an authority matrix whose decision table is not in the export; an approval-like shape that is not `pxApproval` / `pzApprovalFlowWrapper` (an approval step of the case type, an Approve / Reject flow action on an assignment). Ask for an export with the setting, read how Pega stores it, add it to `read_approval()` and a test. The designed handling is in `docs/pega-approvals-to-camunda.md`.

## Gotchas
- **Camunda 8.9 only.** Other versions have different attributes (job-worker user tasks are deprecated since 8.8, `formKey` is for job-worker tasks only, Tasklist V1 is deprecated; use **8.9.10 or later**).
- FEEL lists are **1-based**, Java lists **0-based**: the script already uses the right index for 8.9.
- The Pega approval logic lives in `pzApprovalFlowWrapper`, which is **not in the export**: the mapping is exact for the stored settings, but equivalence with Pega's behaviour needs the Pega test cases (AP-R9).
- A flow that calls approval flows (`MakerReview_Flow` calls `RiskDecision` and `ComplianceDecision_Flow`, inside a Split Join) has **no approval of its own**: convert the called flows; the Split Join becomes a parallel gateway in the calling process.
- **Camunda 8.9.** Use patch **8.9.10 or later** (8.9.7 to 8.9.9 had a candidate-group visibility problem in Tasklist V1). Tasklist V2 shows tasks by **authorization**: create the group and its authorizations, or nobody sees the task.
- Camunda 8.9 adds conditional events; the approval skill does not use them.

## Verified and unverified
Verified on the real flows of the export: `CheckerDecision_Flow` (a Cascading approval with the authority matrix `RefundApprovalMatrix` and a Simple one for `Checker@hsbc` with the SLA `CheckerSLA`), `RiskDecision` and `ComplianceDecision_Flow` (Simple, work baskets `Risk@hsbc`, `Compliance@hsbc`). The element and attribute names for 8.9 come from the Camunda documentation (researched 2026-12-02); the generated files were checked for structure but **not deployed to an engine**. Not verified in the documentation: `modeler:executionPlatformVersion` 8.9.0 (assumed), `zeebe:ioMapping` on a user task (generated in the standard form), the result shape of a single-output RULE ORDER decision, the form `schemaVersion`.

## Reference
`references/mapping.md`: stored fields, mapping, exit codes. Design: `docs/pega-approvals-to-camunda.md` (§6A has the version research).

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Obj-Flow` approval shapes (`pyImplementation = pxApproval` and `pyRuleParamsStreamName = pzApprovalFlowWrapper`, Simple or Cascading) into Camunda 8.9 BPMN processes + minimal `.form` + routing snippets. Do **not** use for the authority-matrix decision table itself (`pega-decision-table-to-dmn-camunda8`) or Camunda 7.24 (`pega-approval-to-camunda7`).
- **Upstream skills (inputs, prerequisites & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Obj-Flow`, `Rule-Obj-ServiceLevel`, and authority-matrix decision tables (`--export-dir`).
  - **Hard prerequisite (for Cascading approvals):** `pega-decision-table-to-dmn-camunda8` — must convert `DecisionTableName` (e.g. `RefundApprovalMatrix`) into the DMN decision id called by `Task_Approvers` (`AP-R3`).
  - Invoked by `pega-alternate-stage-to-camunda8` (approvals inside stage flows), `pega-spinoff-to-camunda8` (detects approvals to select Option P), and `pega-camunda8-e2e-pipeline`.
- **Downstream skills (to invoke next):**
  - `camunda-bpmn` & `camunda-feel`: splice `approvals[].callActivity`, `routing` gateway conditions, Split Join parallel gateways, and rejection handling into the calling flow process.
  - `pega-alternate-stage-to-camunda8`: route `approvalResult = "rejected"` (`rejectionStatus`, `rejectionMetaData`) to the target alternate stage (`AP-R7`).
  - `camunda-forms` (or `pega-questionnaire-to-surveyjs` / `pega-ui-foundation`): replace the minimal `<Section>.form` with the real approval screen from `pyApprovalSectionName` (`AP-R4`).
  - `pega-access-to-camunda8` & `pega-access-to-camunda-authorizations`: **required** on Camunda 8.9 Tasklist V2 to create work-basket groups, authorizations (`AP-R1`, `AP-R10`), and the default operator (`AP-R8`).
  - `pega-job-scheduler-to-camunda8`: convert SLA escalations beyond `dueDate`/`followUpDate` (`AP-R5`).
  - `pega-connector-to-camunda8`, `pega-service-to-camunda8`, & `pega-correspondence-to-react-email`: if `EmailApproval` is enabled.
  - `camunda-process-test`, `view-process`, and `camunda-security-review`: test (CPT), preview `.bpmn`/`.form`, and run security review.
