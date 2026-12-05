# Mapping: Pega stages and alternate stages → Camunda 8.9

Script: `scripts/convert_stages.py` (the Camunda 7.24 and 8.9 copies differ only in the `TARGET` line). The statements below are what the script does; Pega behaviour that the export does not show is a review item, not an assumption.

## 1. Stage settings

| Pega | Seen in a real export | Camunda 8.9 | Exit |
|---|---|---|---|
| terminal stage, no process, `resolution`, work status (`ALT1`, `ALT3`) | yes | subprocess `Stage_<ID>` + entry task + resolution task | 0 / 2 |
| terminal stage with processes (`PRIM3`) | yes | subprocess with call activities; resolution task after it | 0 / 2 |
| non-terminal stage, `automatic` (`PRIM0` to `PRIM2`) | yes | subprocess; in Pattern B a task sets `currentStage` to the next stage | 0 / 2 |
| alternate stage not terminal | no | Pattern B: next stage = next entry of `pyAlternateStages` | 2 |
| `pyStartType` PARALLEL / SEQUENTIAL | yes | one group of parallel call activities / a new group after the previous one | 2 (AS-R1) |
| `pySkipOrAllowType = when` on a process | yes | exclusive gateway; the **when rule** is converted (`EQUALS` / `DOES NOT EQUAL`, string constants, one AND or OR, ignore case); a stored expression that differs from the when rule is reported and the when rule wins | 2 |
| entry status missing (`ALT1`) | yes | no `caseStatus` task | 2 (AS-R6) |
| `pySLAType = Use existing`, `pyStageSLA`, `pyStepSLA` | yes | not converted; goal and deadline from the SLA rule are in the review item | 2 (AS-R7) |
| `pyCleanupProcess`, child case status | yes | not converted | 2 (AS-R4, AS-R5) |
| stage transition other than automatic / resolution | no | **exit 1** | 1 |
| `pySkipOrAllowType` on a stage other than `never` | no | **exit 1** | 1 |
| `pySLAType` other than `Never` / `Use existing` | no | **exit 1** | 1 |
| `pyIsTerminalStage` disagrees with the transition; duplicate stage ID; a stage with the ID `PREVIOUS`; alternate stages without a primary stage | no | **exit 1** | 1 |
| a status with characters other than letters, digits, space and `. , : ; @ # % & ( ) / + -` | no | **exit 1** (the value goes into an expression) | 1 |

## 2. Changes of stage (entry points)

| Pega | Seen | Camunda 8.9 | Exit |
|---|---|---|---|
| Utility `pxChangeToSpecifiedStage`, `goto`, a stage ID, step page | yes (`MakerReview_Flow` → `ALT3`) | error end event `ChangeStage_<ID>` in the flow's process + error boundary on the stage | 0 / 2 |
| Utility `pxChangeToPreviousStage`, `ConsiderPreviousAlternateStage = false` | yes (`MakerReview_Flow`) | error code `PREVIOUS`; the boundary on stage `S` leads to the previous primary stage (Pattern B) | 2 (AS-R1) |
| `pyChangeStagesOption` other than `goto`; `pyGotoStage` ≠ `pyGotoStageOther`; unknown stage; context ≠ step page | no | **exit 1** | 1 |
| `ConsiderPreviousAlternateStage` true; `NewStage`, `NewStageLabel`, `CleanUpProcesses` set; previous stage in the first or an alternate stage | no | **exit 1** | 1 |
| `pxChangeToNextStage` and other `…Stage` steps | no | **exit 1** | 1 |
| a previous-stage change and a jump to a primary stage | no | **exit 1** (the previous stage then depends on the history) | 1 |
| a change to the stage the flow runs in | no | **exit 1** | 1 |
| change of stage in an **activity** | no | reported in `activitiesWithChangeStage` (AS-R10) | 2 |
| case-wide action `pyChangeStage` | yes | not generated; an administrator uses process instance modification (AS-R3) | 2 |
| alternate stage that no flow enters | yes (`ALT1`) | not written; `--wire-message` writes an interrupting message event subprocess (AS-R2) | 2 |

## 3. The two patterns

**Pattern A** is used when every change of stage goes to a terminal alternate stage and every alternate stage is terminal. The process is `Start → stage 1 → … → last stage → end`; the boundary event of a changing stage leads to the alternate stage, which ends the process.

**Pattern B** is used otherwise. `Start → set currentStage → Gateway_Dispatch → (entry status) → Stage_<ID> → (resolution status) → set currentStage to the next stage → back to the gateway`. A change of stage: boundary event → `Task_Goto_<target>` (sets `currentStage`) → back to the gateway. The gateway's default flow ends the process (`End_NoStage`). Every stage is a fresh subprocess instance each time it is entered (Pega `pyLaunchOnReentry = true`).

The pattern is chosen by this rule only; the report states the reason (`patternReasons`).

## 4. The XML (Camunda 8.9)

Change of stage, in the flow's process (a fragment of the report) and in the case process:

```xml
<bpmn:error id="Error_ALT3" name="ALT3" errorCode="ALT3" />
<bpmn:endEvent id="ChangeStage_ALT3" name="Change stage to Maker Rejection">
  <bpmn:errorEventDefinition id="ChangeStage_ALT3_def" errorRef="Error_ALT3" />
</bpmn:endEvent>
<!-- in the stage subprocess, on the call of the flow (the relay) -->
<bpmn:boundaryEvent id="Relay_PRIM2_1_ALT3" attachedToRef="Run_PRIM2_1" cancelActivity="true">
  <bpmn:errorEventDefinition id="Relay_PRIM2_1_ALT3_def" errorRef="Error_ALT3" />
</bpmn:boundaryEvent>
<bpmn:endEvent id="Relay_PRIM2_1_ALT3_End"><bpmn:errorEventDefinition id="Relay_PRIM2_1_ALT3_End_def" errorRef="Error_ALT3" /></bpmn:endEvent>
<!-- on the stage subprocess -->
<bpmn:boundaryEvent id="Enter_ALT3_from_PRIM2" attachedToRef="Stage_PRIM2" cancelActivity="true">
  <bpmn:errorEventDefinition id="Enter_ALT3_from_PRIM2_def" errorRef="Error_ALT3" />
</bpmn:boundaryEvent>
```

Call activity of a stage process: `<bpmn:callActivity id="Run_PRIM2_1" name="Maker Review"><bpmn:extensionElements><zeebe:calledElement processId="Flow_MakerReview_Flow" propagateAllChildVariables="true" /></bpmn:extensionElements></bpmn:callActivity>`

Status task: `<bpmn:scriptTask id="Task_Entry_ALT3" name="Status Maker-Rejected"><bpmn:extensionElements><zeebe:script expression='="Maker-Rejected"' resultVariable="caseStatus" /></bpmn:extensionElements></bpmn:scriptTask>`

Conditions: dispatcher `= currentStage = "PRIM2"`; process start condition from the when rule, e.g. `ValidationOutcome` does not equal (ignore case) "Details Mismatch" or is empty: `= lower case(ValidationOutcome) != "details mismatch" or (ValidationOutcome = null or ValidationOutcome = "")`

Message start (only `--wire-message`): `<bpmn:message id="Message_ChangeStage_ALT1" name="ChangeStage_ALT1"><bpmn:extensionElements><zeebe:subscription correlationKey="=caseId" /></bpmn:extensionElements></bpmn:message>` and `<bpmn:subProcess id="Stage_ALT1" triggeredByEvent="true">` with an interrupting `<bpmn:startEvent><bpmn:messageEventDefinition messageRef="Message_ChangeStage_ALT1" /></bpmn:startEvent>`.

## 5. Why a relay

A call activity runs the flow as a separate process. The error end event of the flow is caught by an error boundary event on the call activity, which re-throws it as an error end event inside the stage subprocess, where the stage's boundary event catches it. This does not depend on an error crossing a call activity (test C1). The skill checks that every stage that can run a flow with a change of stage has the boundary event, and the validator fails the file otherwise: an uncaught error end event is expected to raise an incident on Camunda 8.9 (not verified).

## 6. Not generated

- Process instance modification (the modification command / REST API: a **move** instruction terminates and activates in one operation; it cannot activate start events, boundary events or sequence flows) for the user action Change stage.
- Timers or due dates for stage SLAs; escalations; business calendars.
- Child case resolution, stage-level actions, optional processes, required attachments, manual stage transitions.
- The flow processes themselves.

## 7. Verification

Structure check in the script: ids unique, every flow resolves in its scope, every non-start node has an incoming and every non-end node an outgoing flow, exclusive gateways have a default, every boundary event is attached in its scope and has an error, every error end event is caught by a boundary event on an enclosing stage, every stage appears once as `Stage_<ID>`, every change of stage has an error definition, every element has a diagram shape and edge.

Pega tests P1 to P11 and Camunda tests C1 to C7: `docs/pega-alternate-stages-to-camunda.md`.
