# Mapping: Pega spin-off → Camunda 7.24

Script: `scripts/convert_spinoff.py` (the Camunda 7.24 and 8.9 copies differ only in the `TARGET` line). What the script does is stated here; Pega behaviour that the export does not show is a review item, not an assumption.

## 1. Variants

| Pega | Seen in a real export | Camunda 7.24 | Exit |
|---|---|---|---|
| spin-off, `pyDefineFlowOn = Current`, no parameters or status, spun-off flow **without assignment or approval** (`ClaimIntake_Flow` → `Email`) | yes | **Option I**: signal throw + signal start | 2 (0 after `--ack`) |
| same, spun-off flow (or a flow it calls) **with an assignment or an approval** | no | **Option P**: parallel gateway + call activity | 2 |
| `--spinoff-mode i` or `p` | – | forced; the report says so | 2 |
| `pySpinOff` and the class `…-Spinoff` disagree | no | **exit 1** | 1 |
| `pyDefineFlowOn` other than `Current`; `pyOtherWorkClass`, `pyPageRef` set | no | **exit 1** | 1 |
| parameters (`pyCallParams`, `pzRuleParamsHolder`) or `pyWorkStatus` | no | **exit 1** | 1 |
| the spun-off flow not in the export, or no `pyImplementation` | no | **exit 1** | 1 |
| the shape on a cycle (it can run many times) | no | **exit 1** | 1 |
| not exactly one outgoing connector | no | **exit 1** | 1 |
| spin-off by an activity or a queue processor; a child or spin-off case | no | not detected here (design document §4) | – |

## 2. Camunda elements (documented for 7.24)

| Element | Statement (documentation of 7.24) |
|---|---|
| call activity | "The main process instance waits until the subprocess is completely ended, and continues the original process afterwards"; `camunda:in` / `camunda:out`; no non-waiting option on the page |
| signal throw / start event | "A signal start event can be used to start a process instance using a named signal"; "global scope (broadcast semantics)"; not consumed; delivered synchronously unless `asyncBefore`; variables with `camunda:in` (placement not verified) |
| parallel gateway | all outgoing flows are taken; no join is written; the instance ends when no path is active |
| terminate end event | ends all tokens of its scope: **not** used after a spin-off branch |

## 3. The XML (Camunda 7.24)

Option I, definitions (both processes), parent flow and spun-off process:

```xml
<bpmn:signal id="Signal_SpinOff_Email" name="SpinOff_Email" />
<bpmn:intermediateThrowEvent id="SpinOff_SubProcess2" name="Spin off Email" camunda:asyncBefore="true">
  <bpmn:signalEventDefinition id="SpinOff_SubProcess2_def" signalRef="Signal_SpinOff_Email">
    <bpmn:extensionElements><camunda:in variables="all" /></bpmn:extensionElements>
  </bpmn:signalEventDefinition>
</bpmn:intermediateThrowEvent>
<bpmn:startEvent id="Start_Email" name="Signal SpinOff_Email">
  <bpmn:signalEventDefinition id="Start_Email_def" signalRef="Signal_SpinOff_Email" />
</bpmn:startEvent>
```

Option P, in the parent flow's process (the `REF_…` id stands for the successor shape):

```xml
<bpmn:parallelGateway id="SpinOff_S1_Split" name="Spin off Review" />
<bpmn:callActivity id="Run_S1" name="Review" calledElement="Flow_Review" camunda:calledElementBinding="latest" camunda:asyncBefore="true">
  <bpmn:extensionElements><camunda:in variables="all" /></bpmn:extensionElements>
</bpmn:callActivity>
<bpmn:endEvent id="End_S1_Spin" name="Spin-off done" />
<bpmn:sequenceFlow id="SpinOff_S1_Split_ToCall" sourceRef="SpinOff_S1_Split" targetRef="Run_S1" />
<bpmn:sequenceFlow id="Run_S1_Done" sourceRef="Run_S1" targetRef="End_S1_Spin" />
<bpmn:sequenceFlow id="SpinOff_S1_Split_Continue" sourceRef="SpinOff_S1_Split" targetRef="REF_N" />
```

## 4. Choosing the option (fixed rule)

1. Read the spun-off flow and every flow it calls (transitively, by the names in `pyImplementation` / `pyFlowName`).
2. No `Data-MO-Activity-Assignment` shape and no `pxApproval` shape → **Option I**; otherwise → **Option P**.
3. `--spinoff-mode` overrides.

The rule cannot see what an automation writes to the case (an activity may set properties): review item SP-R2.

## 5. Verification

Structure check in the script: well-formed XML, ids unique, every spin-off read appears once with its option, every signal throw has a resolvable signal and a signal start event with the same signal, a signal name is not defined twice, an Option P fragment has one parallel gateway with two outgoing flows and one call activity, every flow reference resolves or is a `REF_` placeholder.

Pega tests S1 to S8 and Camunda tests C-S1 to C-S7: `docs/pega-spinoff-to-camunda.md`.
