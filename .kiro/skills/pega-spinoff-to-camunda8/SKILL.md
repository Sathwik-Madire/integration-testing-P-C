---
name: pega-spinoff-to-camunda8
description: Convert the spin-offs of a Pega flow (Rule-Obj-Flow subprocess shapes with pySpinOff true and the class Data-MO-Activity-SubProcess-Spinoff, where the parent flow starts another flow and carries on without waiting) into Camunda 8.9 (Zeebe) BPMN fragments, pinned to Camunda 8.9 only, either a signal throw event plus a signal start event (a separate process instance) or a parallel branch with a call activity (the same process instance). Use this skill when the user wants to migrate, map or convert Pega spin-off, spin off, spinoff, start a flow without waiting, fire and forget flows or asynchronous subflows to Camunda 8.9, Zeebe, Operate, Tasklist or BPMN, asks why a Camunda call activity cannot spin off, asks how a spin-off is identified in the XML, or hands you flow XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Obj-Flow). For the stages of the case use pega-alternate-stage-to-camunda8; for a Camunda 7.24 target use pega-spinoff-to-camunda7.
license: Proprietary
---

# Pega spin-off → Camunda 8.9

A Pega **spin-off** is a subprocess shape with the Spin-off option: the parent flow starts another flow and **does not wait** for it. A Camunda **call activity always waits** (documented for 8.9), so there is no one-to-one element. This skill is **pinned to Camunda 8.9** and chooses, by a fixed rule, between two ways:

| Option | Chosen when | What is written | Data | Lifetime |
|---|---|---|---|---|
| **I: a separate process instance** | the spun-off flow and the flows it calls have **no assignment and no approval** (automation only, like an e-mail) | a **signal throw event** in the parent flow's process and a **signal start event** in the spun-off flow's process | a **copy** (only the variables named by `--variables` (default `caseId`) are passed: Camunda 8.9 passes only the local variables of the throw event); nothing comes back | independent: not cancelled when the parent ends or a stage changes |
| **P: a parallel branch** | the spun-off flow (or a flow it calls) has an **assignment** or an **approval** | a **parallel gateway** (no join): one branch continues the parent, the other is a call activity of the spun-off flow's process | shared (the call activity copies the variables in; `propagateAllChildVariables="false"` keeps the branch from overwriting the parent's variables) | the instance (and a stage that runs the flow) stays open until the branch ends; a change of stage cancels it |

`--spinoff-mode i|p` forces one option; the report always says why.

## Deterministic: when to use the script and when not
**Use the script for everything below. It is deterministic: the same flow always gives the same fragments, and it never guesses.**

| Task | Use |
|---|---|
| Find the spin-offs of a flow, read their settings, find the spun-off flow and the flows it calls, count assignments and approvals | `scripts/convert_spinoff.py` (detection is a fixed rule: `pySpinOff = true` **and** the class `Data-MO-Activity-SubProcess-Spinoff`) |
| Choose Option I or P; write the fragments; check them | the script |
| Convert the **flows** (the parent flow and the spun-off flow) to processes, and put the fragments in | **you** (or another skill: approvals have `pega-approval-to-camunda8`) |
| Which variables the spun-off flow needs; what Pega does when the case ends; whether a signal is acceptable | a person, from the review items |
| Anything the script stops on (exit 1) | **do not guess**: ask for a Pega export with that setting, then extend the script (Step 5) |

## Step 1: get the XML
The flow rule (`Rule-Obj-Flow`, Pega "View XML" or `extract_pega_rap.py` output) **and the export folder**: the spun-off flows are read from `other/Rule-Obj-Flow`.

## Step 2: run the converter
```
python scripts/convert_spinoff.py FLOW.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_spinoff.py --summary EXTRACTED_FOLDER      # every flow: spin-offs, option, exit code
```
Options: `--spinoff-mode i|p`, `--variables a,b`, `--ack behaviour,data,signal,variables,flows,failure,lifetime` (or `all`), `--platform-version V`, `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review (only after `--ack`) | put the fragments in (Step 4) |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, re-run with `--allow-review` |
| **3** | the flow has no spin-off shape | nothing to convert |
| **1** | a spin-off setting never seen in a real export, a spin-off-like shape, a missing spun-off flow (JSON `error` says what) | **do not guess**: Step 5 |

A first conversion of the real spin-off ends with exit **2**: the Pega behaviour is not in the export (tests S1 to S8 of the design document), and the processes of the flows are not written by this skill.

## How a spin-off is identified (exact)
| XML field | Meaning |
|---|---|
| `pySpinOff = true` **and** `pxObjClass = Data-MO-Activity-SubProcess-Spinoff` | **it is a spin-off**. One without the other is a spin-off-like shape: exit 1 |
| `pyImplementation` | the spun-off flow (found by name in the export) |
| `pyDefineFlowOn = Current` | on this case (anything else: exit 1) |
| `pyCallParams` / `pzRuleParamsHolder` with values, `pyWorkStatus`, `pyOtherWorkClass`, `pyPageRef` | not seen: exit 1 |
| the connectors of the shape | exactly **one** outgoing connector (the successor); a shape on a cycle: exit 1 |
| `Data-MO-Activity-Assignment` shapes, `pxApproval` shapes in the spun-off flow and the flows it calls | decide Option I or P |

## What the script writes (Camunda 8.9)
One file `Spinoff_<Flow>.fragments.xml` (and the same in the report): for each spin-off a `definitions` fragment (the signal), a `parentFlow` fragment (what replaces the shape, with the predecessors and the successor named), and a `calleeProcess` fragment (the signal start event). The signal and the start event are written once per spun-off flow. The processes of the flows are **not** generated; the call activity of Option P uses the process id `Flow_<FlowName>`.

```xml
<bpmn:signal id="Signal_SpinOff_Email" name="SpinOff_Email" />
<bpmn:intermediateThrowEvent id="SpinOff_SubProcess2" name="Spin off Email">
  <bpmn:extensionElements><zeebe:ioMapping><zeebe:input source="=caseId" target="caseId" /></zeebe:ioMapping></bpmn:extensionElements>
  <bpmn:signalEventDefinition id="SpinOff_SubProcess2_def" signalRef="Signal_SpinOff_Email" />
</bpmn:intermediateThrowEvent>
<bpmn:startEvent id="Start_Email" name="Signal SpinOff_Email">
  <bpmn:signalEventDefinition id="Start_Email_def" signalRef="Signal_SpinOff_Email" />
</bpmn:startEvent>
```

Option P:

```xml
<bpmn:parallelGateway id="SpinOff_S1_Split" name="Spin off Review" />
<bpmn:callActivity id="Run_S1" name="Review">
  <bpmn:extensionElements><zeebe:calledElement processId="Flow_Review" propagateAllChildVariables="false" /></bpmn:extensionElements>
</bpmn:callActivity>
<bpmn:endEvent id="End_S1_Spin" name="Spin-off done" />
<bpmn:sequenceFlow id="SpinOff_S1_Split_ToCall" sourceRef="SpinOff_S1_Split" targetRef="Run_S1" />
<bpmn:sequenceFlow id="Run_S1_Done" sourceRef="Run_S1" targetRef="End_S1_Spin" />
<bpmn:sequenceFlow id="SpinOff_S1_Split_Continue" sourceRef="SpinOff_S1_Split" targetRef="REF_N" />
```

## Review items
| ID | Group | Item |
|---|---|---|
| SP-R1 | behaviour | the Pega behaviour of a spin-off: the parent does not wait, what happens when the parent ends, the case is resolved or the stage changes, failure isolation |
| SP-R2 | data | Option I runs on a **copy** of the data; nothing returns to the case |
| SP-R3 | signal | a signal is a **broadcast**: `SpinOff_<Flow>` must be unique in the cluster; one signal start event per process |
| SP-R4 | variables | which variables the spun-off flow needs (`--variables`) |
| SP-R5 | flows | the processes of the flows are not written by this skill |
| SP-R6 | failure | failure isolation (an incident on the failing element of the started instance) |
| SP-R7 | lifetime | Option I: not cancelled by the parent or a stage change; Option P: the stage waits |

## Step 4: wire it
Put the `definitions` fragment into the definitions of the parent and spun-off processes, the `parentFlow` fragment into the parent flow's process (replace the spin-off shape; its predecessors now lead to the fragment, the successor named in the file follows it; in Option P the `REF_…` id stands for the successor), and the `calleeProcess` fragment as the start event of the spun-off process (Option I). Do **not** put a terminate end event after the parent's branch in Option P: it ends the spin-off branch too. Use Camunda 8.9.10 or later.

## Step 5: when the script stops (exit 1)
**Do not guess.** Ask for a Pega export that contains the setting and extend the script and its tests; never write a conversion for a setting no export has shown. Known stops: a spin-off on another case or page, parameters, a work status, a spin-off inside a loop or with several successors, a spin-off-like shape, a spun-off flow not in the export. A spin-off by an activity or a queue processor, and a child or spin-off **case**, are not detected here.

## Versions and unverified items (Camunda 8.9)
- Signal throw events broadcast to **all** signal subscriptions and start **one instance per process** with a matching signal start event; subscriptions exist only for the **latest** version of a process; "all local variables are passed along" by a throw event, so the fragment gives the throw event input mappings.
- A call activity leaves when the created instance is completed; no non-waiting option is documented. `propagateAllChildVariables` defaults to true.
- The message throw event is job based (it needs a worker) and has no built-in way to start another process; `POST /v2/process-instances` (added 8.6) starts one but its use from a process (REST connector) is not documented: not generated.

Not verified on an engine (tests C-S1 to C-S7 of `docs/pega-spinoff-to-camunda.md`): that an input mapping on a signal throw event passes the variable to the started instance, that a failure in the started instance does not touch the parent, a process with both a plain and a signal start event, `modeler:executionPlatformVersion` 8.9.0. All Pega behaviour is unverified (the Pega documentation could not be read): Pega tests S1 to S8. The fragments are structure-checked, not deployed.

Details: `references/mapping.md`. Design: `docs/pega-spinoff-to-camunda.md`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Obj-Flow` spin-off subprocess shapes (`pySpinOff = true` and `pxObjClass = Data-MO-Activity-SubProcess-Spinoff`) into Camunda 8.9 BPMN fragments (Option I signal throw/start or Option P parallel call activity). Do **not** use to build the parent/spun-off flow processes themselves (`SP-R5`), case stages (`pega-alternate-stage-to-camunda8`), or Camunda 7.24 (`pega-spinoff-to-camunda7`).
- **Upstream skills (inputs & enclosing context):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Obj-Flow` and transitively called flows (`--export-dir`).
  - `pega-alternate-stage-to-camunda8`: defines the enclosing stage subprocess and change-of-stage error boundaries (Option P stays inside the stage and cancels on stage change; Option I is independent, `SP-R7`).
  - Invoked by `pega-camunda8-e2e-pipeline` during flow migration.
- **Downstream skills (to invoke next):**
  - `camunda-bpmn` & `camunda-feel`: author the parent and spun-off `Flow_<FlowName>` processes (`SP-R5`) and splice `definitions`, `parentFlow`, and `calleeProcess` fragments (including `--variables` `zeebe:ioMapping` on Option I signal throw).
  - `pega-approval-to-camunda8`: convert any approvals inside the parent or spun-off flows.
  - `pega-correspondence-to-react-email` & `pega-connector-to-camunda8`: implement automation-only spun-off flows (such as an `Email` notification flow).
  - `pega-job-scheduler-to-camunda8`: if spin-offs are triggered via queue processors (Step 5).
  - `camunda-process-test`, `view-process`, and `camunda-security-review`: test (CPT), preview `.bpmn`, and run security review.
