---
name: pega-alternate-stage-to-camunda7
description: Convert the stages of a Pega case type (Rule-Obj-CaseType - the primary stages pyStages and the ALTERNATE stages pyAlternateStages - and the Change stage steps of its flows, pxChangeToSpecifiedStage and pxChangeToPreviousStage) into one Camunda 7.24 BPMN case process, with every stage a subprocess named after the stage and every change of stage an interrupting error exit into the target stage. Use this skill when the user wants to migrate, map or convert Pega alternate stages, stages, the case life cycle, Change stage / Go to stage / previously visited stage steps, stage entry and resolution statuses, or the stage processes of a case type to Camunda 7.24, Cockpit, Tasklist, the process engine or BPMN, asks how an alternate stage is entered or exited in Camunda, or hands you case type XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Obj-CaseType). For the approvals inside the stage flows use pega-approval-to-camunda7; for a Camunda 8.9 target use pega-alternate-stage-to-camunda8.
license: Proprietary
---

# Pega stages and alternate stages → Camunda 7.24

Camunda has **no stages**. A Pega case type has primary stages (`pyStages`, IDs `PRIM0`, `PRIM1`, …) and **alternate stages** (`pyAlternateStages`, IDs `ALT1`, …) that a case enters only through an explicit **change of stage**. This skill is **pinned to Camunda 7.24**. It writes one BPMN case process in which

- every stage is an **embedded subprocess named after the stage** (the stage indicator in Cockpit), holding one call activity per stage process (a Pega flow);
- the **entry status** and the **work status** of a stage are set by tasks around the subprocess (variables `caseStatus` and `resolutionStatus`);
- a **change of stage** in a flow is an **error end event** in that flow's process, caught by an **interrupting error boundary event** on the stage that runs the flow: it cancels everything the stage was running (like Pega withdraws the work of the stage it leaves) and continues in the target stage.

## Deterministic: when to use the script and when not
**Use the script for everything below. It is deterministic: the same case type, flows and options always give the same file, and it never guesses.** A setting never seen in a real export stops with exit 1.

| Task | Use |
|---|---|
| Read the stages, the alternate stages, their statuses, processes, SLA names, and the case-wide actions | `scripts/convert_stages.py` |
| Find every change of stage in the flows of the stages (and in the flows they call); resolve "previously visited stage" | the script (a fixed rule: `pxChangeToSpecifiedStage` with `goto`, `pxChangeToPreviousStage`) |
| Choose the pattern (A: direct exit to a terminal alternate stage; B: dispatcher loop) | the script, by a fixed rule (see mapping.md) |
| Write the case process, the error definitions and the **fragments** to put into the flow processes | the script |
| Convert the **flows** of the stages to processes (the call activities point at them) | **you** (or another skill: approvals have `pega-approval-to-camunda7`); put the report's `flowFragments` into them |
| Decide how a stage the export never enters (e.g. `ALT1`) is entered; the user action Change stage; the Pega behaviour not in the export | a person, from the review items |
| Anything the script stops on (exit 1) | **do not guess**: ask for a Pega export with that setting, then extend the script (Step 5) |

## Step 1: get the XML
The case type rule (`Rule-Obj-CaseType`, Pega "View XML" or `extract_pega_rap.py` output) **and the export folder**: the script reads the flows of the stages (`other/Rule-Obj-Flow`), the when rules (`other/Rule-Obj-When`), the SLA rules (`other/Rule-Obj-ServiceLevel`) and the activities (`other/Rule-Obj-Activity`). `pxObjClass` must be `Rule-Obj-CaseType`.

## Step 2: run the converter
```
python scripts/convert_stages.py CASETYPE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_stages.py --summary EXTRACTED_FOLDER      # every case type: stages, entries, pattern, exit code
```
Options: `--ack behaviour,entry,cleanup,children,status,stage-options,reentry,reopen,flows` (or `all`), `--wire-message`, `--history-ttl DAYS` (default 180, `none` omits it), `--platform-version V` (default 7.24.0), `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review (only after `--ack`) | wire the flows (Step 4) |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, re-run with `--allow-review` |
| **3** | the case type has no stages | nothing to convert |
| **1** | a setting never seen in a real export, a dangling stage, a change of stage that cannot be wired, invalid output (JSON `error` says what) | **do not guess**: Step 5 |

A first conversion of a real case type ends with exit **2**: the Pega behaviour of a stage change, the status variables, the SLAs and the unwired stages need a person. `--ack` accepts a group once it is done.

## How the stages and the changes of stage are identified (exact)
| XML field | Meaning |
|---|---|
| `pyStages` / `pyAlternateStages` (pages of class `Embed-Stage`) | the primary / alternate stages, in list order |
| `pyStageID`, `pyStageName` | `PRIM…` / `ALT…` and the label; the BPMN id is `Stage_<pyStageID>` |
| `pyStageEntryStatus`, `pyStageWorkStatus` | the status on entry / on resolution |
| `pyIsTerminalStage` and `pyStageTransition` (`resolution` = terminal, `automatic`) | they must agree; other transitions: exit 1 |
| `pyProcesses` (`Embed-StageProcess`): `pyFlowName`, `pyStartType` (`PARALLEL` / `SEQUENTIAL`), `pySkipOrAllowType` (`always` / `when`), `pyStartWhen` | the stage processes and their start condition (the when rule is read from the export) |
| `pySLAType`, `pyStageSLA`, `pyStepSLA` | service levels (review, not converted) |
| `pyCleanupProcess`, `pyResolveChildCases`, `pyChildCaseStatus`, `pyLocalActions`, `pyOptionalProcesses`, `pyRequiredCategories` | not converted (review) |
| flow shape `pxObjClass = Data-MO-Activity-Utility`, `pyImplementation = pxChangeToSpecifiedStage`, `pzRuleParamsHolder.pyChangeStagesOption = goto`, `pyGotoStage` = `pyGotoStageOther` = a stage ID, `Context = @Utilities.pxGetStepPageReference()` | **change of stage** to that stage |
| `pyImplementation = pxChangeToPreviousStage`, `ConsiderPreviousAlternateStage = false` | change to the **previously visited stage**, read as the previous **primary** stage in the list order (valid because no stage is skipped and no flow jumps forward; confirm in Pega) |
| `pyCaseWideLocalActions` with `pyChangeStage` / `pyReopen` | the user action Change stage / Reopen (review; not generated) |

## What the script writes (Camunda 7.24)
| Pega | Camunda 7.24 |
|---|---|
| a stage | `bpmn:subProcess` `Stage_<ID>` (name = stage name) with start → call activities → end |
| stage processes | call activities (`calledElement="Flow_X" camunda:calledElementBinding="latest"` with `camunda:in` / `camunda:out variables="all"`); `SEQUENTIAL` starts a new group, `PARALLEL` joins the previous group (parallel gateways); `when` = an exclusive gateway with the condition of the when rule (JUEL, e.g. `${execution.getVariable('Amount') == 'Big'}`) |
| entry status / work status | tasks around the subprocess: a service task with `camunda:expression="${execution.setVariable('caseStatus', 'Maker-Rejected')}"` |
| a change of stage in a flow | **fragments** in the report: an error end event (`errorCode` = the stage ID, or `PREVIOUS`) for the flow's process; a relay boundary event + error end event on every call activity in between |
| the stage that runs the flow | an interrupting **error boundary event** `Enter_<code>_from_<stage>` on the stage subprocess |
| Pattern A (every change goes to a terminal alternate stage) | the boundary leads straight to the alternate stage, which ends the process |
| Pattern B (a change goes to another kind of stage, or an alternate stage is not terminal) | a dispatcher: gateway on `currentStage` (`${currentStage == 'PRIM2'}`), one branch per stage; a change sets `currentStage` and returns to the gateway; stages are entered as fresh subprocess instances |
| an alternate stage no flow enters | **reported, not written**; with `--wire-message` an interrupting event subprocess started by the message `ChangeStage_<ID>` (correlate by business key or process instance id) |

## Step 3: what the report gives you
`stages`, `changeOfStageSteps` (flow, shape, target, the connectors that lead to it), `flowFragments` (copy each `bpmn` snippet into the process of that flow; define `<bpmn:error id="Error_<code>" name="<code>" errorCode="<code>" />` in its definitions), `flowProcesses` (the process id of every called flow: `Flow_<FlowName>`), `unwiredAlternateStages`, `manualActions`, `orphanFlows`, `activitiesWithChangeStage`, `review`, `notes`.

## Step 4: wire it
Deploy the case process and the flow processes together. Start the case process; the flows run as call activities. `camunda:historyTimeToLive` is written on the process (default 180 days; mandatory since 7.20).

## Review items
| ID | Group | Item |
|---|---|---|
| AS-R1 | behaviour | the Pega behaviour of a stage change (withdrawn work, status order, a terminal stage with no process resolves at once), the order and skip rules of the stage processes, the previous-stage reading |
| AS-R2 | entry | an alternate stage that no flow enters (not written, or written with `--wire-message`) |
| AS-R3 | entry | the user action Change stage (`pyChangeStage`) exists: not generated |
| AS-R4 | cleanup | `pyCleanupProcess = true`: meaning not in the export |
| AS-R5 | children | child case status / `pyResolveChildCases` |
| AS-R6 | status | `caseStatus` / `resolutionStatus` are neutral variables; a missing entry or work status |
| AS-R7 | stage-options | stage / process SLAs, stage actions, optional processes, required attachments, process parameters |
| AS-R8 | reentry | `pyLaunchOnReentry = false` in Pattern B |
| AS-R9 | reopen | the Reopen action exists |
| AS-R10 | flows | a flow of a stage is not in the export; a flow with a change of stage that no stage runs; an activity that changes the stage |
| AS-R11 | flows | the flow processes are not written by this skill |

## Step 5: when the script stops (exit 1) or the case type has a setting it does not know
**Do not guess.** Ask for a Pega export that contains the setting (a case type or flow using it) and extend the script and its tests with it; never write a conversion for a setting no export has shown. Known stops: a change option other than `goto`; `pxChangeToNextStage` or any other `…Stage` step; a change of another case's stage; a change to the stage it runs in; a stage transition other than automatic / resolution; a skip rule on a stage; a status value with special characters; a previous-stage change together with a jump to a primary stage.

## Versions and unverified items (Camunda 7.24)
- Status tasks are service tasks with a JUEL expression; conditions are JUEL (`execution.getVariable`); call activities use `calledElement` with `camunda:in` / `camunda:out`.
- `camunda:historyTimeToLive` is mandatory since 7.20 (default 180). Camunda 7.24 is the last minor release of Camunda 7 (Java 17 or later).
- The 7.24 event subprocess page lists error, signal, compensation, timer and message start events; escalation and conditional are not listed, so the skill uses only error (and message with `--wire-message`).
- Process instance modification is documented as not recommended within the same instance, and the engine does not validate the result; it is not generated.

Not verified on an engine (tests C1 to C7 of `docs/pega-alternate-stages-to-camunda.md`): `modeler:executionPlatformVersion` 7.24.0 (assumed), `execution.setVariable` in an expression of a service task, that the variable is visible at the process instance after a stage ends, propagation of an error across a call activity (the relay avoids it), the silent end of an uncaught error end event, message correlation of an event subprocess. The files are structure-checked (ids, flows, boundary events, errors, diagram), not deployed.

Details, XML and the exit-1 list: `references/mapping.md`. Design and the Pega tests P1 to P11: `docs/pega-alternate-stages-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Obj-CaseType` primary/alternate stages and flow `Change stage` steps (`pxChangeToSpecifiedStage`, `pxChangeToPreviousStage`) into one Camunda 7.24 BPMN case process + `flowFragments`. Do **not** use to author the stage flow processes themselves (`AS-R11`), approvals (`pega-approval-to-camunda7`), or Camunda 8.9 (`pega-alternate-stage-to-camunda8`).
- **Upstream skills (inputs & callers):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Obj-CaseType`, `Rule-Obj-Flow`, `Rule-Obj-When`, `Rule-Obj-ServiceLevel`, and `Rule-Obj-Activity` (`--export-dir`).
  - Invoked alongside `pega-camunda7-e2e-pipeline`, `pega-approval-to-camunda7` (`AP-R7` rejection target), and `pega-spinoff-to-camunda7` (`SP-R7` stage lifetime).
- **Downstream skills (to invoke next):**
  - `camunda7-bpmn`: author every called stage flow process `Flow_<FlowName>` (`AS-R11`) and paste the report's `flowFragments` (error end events + `<bpmn:error>` definitions) into them.
  - `pega-approval-to-camunda7`: convert approvals inside stage flows (`CheckerDecision_Flow`, `RiskDecision`, `ComplianceDecision_Flow`).
  - `pega-spinoff-to-camunda7`: convert spin-off subprocess shapes inside stage flows (Option P stays inside the stage subprocess and cancels on stage change).
  - `pega-declare-trigger-to-camunda7`: wire Declare Triggers watching `pyStatusWork` at the end of matching stages (`pyStageWorkStatus` / `pyStageEntryStatus`).
  - `pega-job-scheduler-to-camunda7`: implement stage/step SLAs (`pyStageSLA`, `pyStepSLA`, `AS-R7`).
  - `pega-portals-to-react` & `pega-casematch-to-camunda7`: manual Change stage / Reopen UI actions (`AS-R2`, `AS-R3`, `AS-R9`) and case duplicate search (`Track duplicates`).
  - `camunda7-process-test`, `view-process`, and `camunda-security-review`: test, preview `.bpmn`, and run security review.
