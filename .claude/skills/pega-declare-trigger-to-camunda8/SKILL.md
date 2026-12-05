---
name: pega-declare-trigger-to-camunda8
description: Convert a Pega Declare Trigger rule (Rule-Declare-Trigger, "when an instance of a class is saved and these properties changed, run a Trigger activity immediately or in the background") into a Camunda 8 (Zeebe) BPMN process Trigger_RULE with a plain start and a message start event, plus a scan of the export for the places (case-type stages, activities) where the process must be started or called. Use this skill when the user wants to migrate, map or convert Pega Declare Trigger rules, save or commit triggers, or "run an activity when a case is resolved or saved" to Camunda 8, Zeebe, BPMN or FEEL/JUEL, asks how Pega Execute Immediately / In Background maps to Camunda, asks where a trigger should be started in the process, or hands you Trigger rule XML (Pega View XML, or files from extract_pega_rap.py whose pxObjClass is Rule-Declare-Trigger). For property-change rules without a database event use pega-declare-onchange-to-camunda8; for Declare Expressions use the pega-declare-expression skills.
license: Proprietary
---

# Pega Declare Trigger → Camunda 8

A Declare Trigger says **"when an instance of this class is saved (and these properties changed, and this condition holds), run this activity, immediately or in the background"**. It reacts to a **database event**. **Camunda has no object store with save events**, so the script writes a process **`Trigger_<Rule>`** that you **start or call at the places where the migrated process saves the object** (the call points). It is **not a decision table**: a trigger acts on an event, a decision is evaluated on the current value.

Scripts: `scripts/convert_trigger.py` (run this) and `scripts/convert_onchange.py` (its helper library, shared with the OnChange skill: **do not run it for a Trigger**). Follow the steps in order.

## What the script writes

```
Start (call activity)  ┐
Message start (background) ┴-> Changed? (prop vs prop_prev) --no--> End
                                  | yes
                             Condition? (the when rule as FEEL) --no--> remember
                                  | yes
                             Action tasks (the Trigger activity) -> Remember previous (prop_prev = prop) -> End
```

| Pega | Camunda 8 |
|---|---|
| Properties modified `.P` ("Saved and…") | variable `P` + `P_prev`; gateway `=if is defined(P) then (not(is defined(P_prev)) or not(P = P_prev)) else false` |
| Condition = a simple when rule (`P EQUALS "x"`, `P DOES NOT EQUAL "x"`) | gateway condition `=P = "x"` |
| Execute = background (`QUEUEFORAGENT`) | the process has a **message start event** named `Trigger_<Rule>` (fire and forget) (a job worker of type `pega-start-<rule>` with `retries` publishes the message: Camunda 8 has no built-in publisher) |
| Execute = Immediately | the same process **called with a call activity** (the report gives the snippet; the stored word for Immediately has not been seen, so the script stops, see Step 5) |
| Activity step `Property-Set .F = v` | plain task, `zeebe:ioMapping` `zeebe:output source="=value" target="F"` |
| Activity step `Call <Activity>` | call activity to the process `Activity_<Activity>` (convert that activity first; no activity converter exists yet) |
| Activity step `Commit` | **dropped** (every task completion is its own transaction) |
| other steps (Obj-Save, Obj-Open, Page-*, ...) | service task placeholder: service task, job worker type `pega-<step>` with `retries` |

## Step 1: get the XML and check the type
The rule XML plus the **export folder** (`extract_pega_rap.py` output): the script reads the **when rule** (`other/Rule-Obj-When`), the **activity** (`other/Rule-Obj-Activity`, type TRIGGER) and, for engine-set properties, the **case types** (`other/Rule-Obj-CaseType`). `pxObjClass` must be `Rule-Declare-Trigger`. A Declare OnChange, Declare Expression, Collection, Case Match, Scorecard or data page: **stop** and use the matching skill.

## Step 2: run the converter

```
python scripts/convert_trigger.py RULE.xml -o OUTDIR --export-dir EXTRACTED_FOLDER --report OUT.json
python scripts/convert_trigger.py --summary EXTRACTED_FOLDER        # classify every Trigger of an export
```
Options: `--condition auto|apply|ignore`, `--retries N` (default 3), `--ack-call-points`, `--ack-mapping`, `--allow-review`.

| Exit | Meaning | What you do |
|---|---|---|
| **0** | converted, nothing to review (only after `--ack-call-points` and `--ack-mapping`) | wire it |
| **2** | needs review; **nothing is written** unless `--allow-review` | tell the user every `review` item, agree what to fix, then re-run with `--allow-review` |
| **3** | no watched property / no event / no activity, or the activity has only `Commit` | stop |
| **1** | the rule, its when rule or its activity uses something never seen in a real export, or a file is missing (JSON `error` says what) | **do not guess**: ask for an export with that feature, then extend the script (Step 5) |

**A first conversion normally ends with exit 2**: the call points are a person's decision, and the stored words `NONE` and `QUEUEFORAGENT` have to be confirmed. `--ack-mapping` accepts the word mappings, the dropped Commit step and the Call steps; `--ack-call-points` accepts the call points.

## Step 3: place the call points (the part that needs a person)
The JSON `callPoints` lists the **candidate places where the watched property is set** (or the object is saved):

| `kind` | Meaning | What to do in Camunda |
|---|---|---|
| `case type status` (+ `rule`, `stage`, `field`) | a **system property** such as `pyStatusWork` is written by the case engine when a stage ends; the stage's status equals the constant of the when rule | start or call the Trigger process at the **end of that stage** (or the case end). `pyStageWorkStatus` hits are the strong candidates; `pyChildCaseStatus` hits are weaker (child cases) |
| `activity Property-Set` (+ `rule`, `step`) | an activity step sets the property | start or call it right after the task that replaces that step |
| `Rule-Obj-FlowAction`, `Rule-UI-View`, `Rule-HTML-Section`, `Rule-Obj-Model`, `Declare Expression target` | (not for system properties) the user edits it, a transform sets it, a decision computes it | after the user task / transform task / decision task |

For **system properties** (names starting `py`, `px`, `pz`) screens that only display the property are **not** listed, and only case types of the **same class** are searched. The scan cannot tell which places Pega really fires on, and cannot see database loads, Java steps or data pages: ask the user to decide. Then paste, at each chosen place, `startSnippet.background` (fire and forget; `startSnippet.how` says how the message is published) or `startSnippet.inlineCall` (a synchronous call activity), and re-run with `--ack-call-points`. The start must pass the **watched variables and their `_prev` values**.

## Step 4: tell the user what the rule means in Camunda
- **Background** (`QUEUEFORAGENT`, read as "queue for agent"): the case is not held up and is not rolled back when the trigger activity fails; the failure becomes a retried job (job `retries`).
- The `_prev` variable makes the trigger act only on a **change**; a repeated start with the same value does nothing.
- **First value**: when `P_prev` does not exist, the first set counts as a change.
- Pega's commit, rollback, failure and trigger-order semantics are **not documented**; Camunda's are chosen by you, not copied.

## The condition flag
`pyConditionEnabled` is **true** in the real Trigger. If a rule stores **false** with a when rule named, the same ambiguity as in OnChange applies: default `--condition auto` applies the when rule and raises a review item; `apply` confirms; `ignore` drops it.

## Review items and the answer to each

| Review item | What to do |
|---|---|
| "call points must be placed" | Step 3 |
| "the event is stored as NONE" | confirm "saved and one of these properties changed" (no help page lists the word) |
| "Execute is stored as QUEUEFORAGENT" | confirm background execution and the retries |
| "the activity has a Commit step" | confirm nothing relied on a partial commit |
| "Call steps (…)" | convert each called activity; the call activity points at `Activity_<name>`; if it is "not in the export", export it |
| "a Call step passes parameters" | set them as variables before the call activity |
| "steps other than Property-Set, Call and Commit" | build the worker for each placeholder (job worker type) or convert the step with the matching skill |
| "several watched properties" | confirm one run per change is intended |
| "the activity writes the watched property" | Pega warns this loops; the `_prev` bookkeeping prevents a loop here, check the intent |
| "condition enabled = false while a when rule is named" | the flag section above |
| "circumstanced" | convert each version separately |

## Step 5: what the script refuses (exit 1) and how to extend it
Never seen in a real export, so **never generated**: an event word other than `NONE` (Saved, Deleted, Committed Save, Committed Delete); an Execute word other than `QUEUEFORAGENT` (Immediately); an event **without** a property list; a **Page Context**, subscripts (`Vehicle(2)`) or a page path in a watched property; a rule applying to a **data** class (`-Data-`: no process instance, needs a database trigger, change-data-capture or an application event: redesign); an inline condition; a when rule with several rows, ignore-case, a comparator other than `DOES NOT EQUAL` / `EQUALS`, or a non-constant right-hand value; an activity that is not of type TRIGGER; step conditions, loops or a step page; a missing when rule or activity. Ask the user for an export containing the feature, read how Pega stores it, add the word to `EVENT_WORDS` / `EXECUTE_BACKGROUND` (or the parsing code) with a test. **Immediately** would be a synchronous call activity (inline snippet) without the message start; **Deleted** would start the process on the cancellation path; both are designed in `docs/pega-declare-trigger-to-camunda.md`. Derived classes of the Applies To class are **not detected**: check the case types by hand.

## Gotchas
- Do **not** turn a trigger into a decision table or an always-on gateway: it must act only on an event / a change.
- The two start events are on purpose: the plain start is for a call activity, the message start for a background run.
- Pega rule names are case-insensitive; string constants are not.
- Camunda 8 is FEEL only; the call points are required (there is no conditional trigger on a variable).
- The changed test uses `is defined(P_prev)` so the first value counts as a change without an incident for the missing variable; verify it on your engine version.
- A process with a message start event can also be started with the create-instance API of your Camunda 8 version.

## Verified and unverified
Verified on one real rule (`StartReconOnComplete`, its when rule `RefundCompleted` with `EQUALS`, its activity `TriggerRecon` of type TRIGGER with steps `Call ReconMatch` and `Commit`, and the case type with the terminal stage `Checker Decision`). The meaning of `NONE` and `QUEUEFORAGENT`, `is defined(...)` and the message-start publication on your engine version and everything in Step 5 come from Pega's help only. The generated file was checked for structure (ids, flows, default flows, diagram, message reference) but **not run on an engine**.

## Reference
`references/mapping.md`: stored fields, mapping tables, exit codes. Design: `docs/pega-declare-trigger-to-camunda.md`. Sibling: `pega-declare-onchange-to-camunda8`.

## When to use & upstream / downstream skills
- **When to use:** Converting `Rule-Declare-Trigger` into `Trigger_<Rule>.bpmn` (plain start + message start) plus a `callPoints` scan. Do **not** use for property-change rules without a database save event (`pega-declare-onchange-to-camunda8`), `Rule-Declare-Expressions` (`pega-declare-expression-to-camunda8`), or Camunda 7 (`pega-declare-trigger-to-camunda7`).
- **Upstream skills (inputs & save-point sources):**
  - `orkest-core` (`pega_zip_parser.py` / `extract_pega_rap.py`) to extract `Rule-Declare-Trigger`, `Rule-Obj-When`, `Rule-Obj-Activity` (type `TRIGGER`), and `Rule-Obj-CaseType`.
  - `pega-alternate-stage-to-camunda8`: `Rule-Obj-CaseType` stage statuses (`pyStageWorkStatus`, `pyStageEntryStatus`) identify stage-end `callPoints` for system properties like `pyStatusWork`.
  - `pega-declare-expression-to-camunda8` & `pega-data-page-to-camunda8`: additional non-UI `callPoints` candidates.
  - Invoked by `pega-camunda8-e2e-pipeline` during case/flow migration.
- **Downstream skills (to invoke next):**
  - `camunda-bpmn` & `camunda-feel`: paste `startSnippet.background` or `startSnippet.inlineCall` at the chosen stage/flow `callPoints`, and convert `Call <Activity>` targets (`Activity_<Activity>`).
  - `camunda-job-workers` & `camunda-development`: **required** for `QUEUEFORAGENT` to implement the `pega-start-<rule>` message-publishing job worker (Camunda 8 has no built-in publisher) plus `pega-<step>` placeholders and `Activity_<Activity>`.
  - `camunda-process-mgmt` & `new-api`: alternative REST create-instance / message-publish invocation for `Trigger_<Rule>`.
  - `new-database`: redesign `-Data-` class triggers (no process instance) as database triggers, CDC, or application events.
  - `pega-job-scheduler-to-camunda8`: align `QUEUEFORAGENT` background queue/retry behaviour.
  - `pega-questionnaire-to-surveyjs` / `pega-ui-foundation`: wire triggers after user tasks from UI `callPoints` (non-system properties).
  - `camunda-process-test`, `view-process`, and `camunda-security-review`: test (CPT), preview `.bpmn`, and run security review.
