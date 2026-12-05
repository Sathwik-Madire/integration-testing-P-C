# Pega Declare Trigger → Camunda 7: mapping reference

Legend: ✔ seen in a real export (`StartReconOnComplete`) · 📖 from the Pega help (7.3.1) · ◐ assumed or designed, never seen.

## 1. Stored fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pxObjClass` ✔ | `Rule-Declare-Trigger` | other → exit 1 |
| `pyRuleName` ✔ | name | process id `Trigger_<name>`, message name the same |
| `pyClassName` ✔ | Apply to | a `-Data-` class → exit 1; case types of this class are scanned |
| `pyTriggers[].pyTriggerAction` ✔ | event: `NONE` | `NONE` + properties = "saved and changed" (review); other word → exit 1; none → exit 1 |
| `pyTriggerProperties[].pyTriggerOnProperty` ✔ | watched property `.pyStatusWork` | variable + `<name>_prev`; subscripts / page path → exit 1 |
| `pyDefaultExpression.pyWhenChange[]` ✔ | tracked-property record | `pyAddPageContext = true` → exit 1 |
| `pyTriggerWhen` ✔ | when rule name | gateway condition (read from `Rule-Obj-When`); missing → exit 1 |
| `pyConditionEnabled` ✔ (`true`) | condition on | `false` with a name → ambiguity (see SKILL.md) |
| `pyActivityName` ✔ | trigger activity | action tasks (read from `Rule-Obj-Activity`, type TRIGGER) |
| `pyEvaluationBoundary` ✔ | Execute: `QUEUEFORAGENT` | background: message start event (review); other word → exit 1 |
| `pyPageContext`, `pyPageContextClass` ✔ (empty) | Page Context | set → exit 1 |
| `pyCircumstanceType` ✔ | circumstancing | set → review |
| when rule `pyUserFriendlyWhenRows[]` ✔ | one row: `pyActualValue`, `pyComparator`, `pyExpectedValue` | `EQUALS` ✔ / `DOES NOT EQUAL` ✔ only; several rows, ignore-case, other words, non-constant value, `pySimpleCondition = false` → exit 1 |
| activity `pyActivityType` ✔ | `TRIGGER` | other → exit 1 |
| activity step `Property-Set` ✔ (OnChange export) | Set Property | output mapping |
| activity step `Call <Activity>` ✔ | call another activity | call activity to `Activity_<Activity>` (review) |
| activity step `Commit` ✔ | commit | dropped (review) |
| other step methods ◐ | Obj-Save, Obj-Open… | service task placeholder (review) |
| step `pyStepsPreCondParamsWhen`, `pyStepsRepeatDef` (non-stamp content), `pyStepsObjectName` | step condition, loop, step page | content → exit 1 (px*/pz* stamps in the loop definition are ignored) |

## 2. The generated process (7)
| Element | Content |
|---|---|
| `Start` | plain start (a call activity calls the process) |
| `Start_Message` | message start event, message `Trigger_<Rule>`; `camunda:asyncBefore="true"` + `camunda:failedJobRetryTimeCycle` `R<retries>/PT10S` |
| `Gateway_Changed` | yes: `${execution.getVariable('P') != execution.getVariable('P_prev')}` ; default "no" → End |
| `Gateway_Condition` (with a condition) | yes: `${execution.getVariable('P') == "x"}` ; default "no" → Task_Remember |
| `Action_<n>` | one per activity step (Property-Set = `camunda:inputOutput` with `camunda:outputParameter` (`${...}`); Call = call activity: `calledElement` + `camunda:in` / `camunda:out` all variables; other = placeholder) |
| `Task_Remember` | output parameter `P_prev` = `${execution.getVariable('P')}` |

## 3. Call-point scan (JSON `callPoints`)
| Source | How it is found |
|---|---|
| case type stages (system properties) | in `Rule-Obj-CaseType` of the **same class**: `pyStageWorkStatus`, `pyChildCaseStatus`, `pyStageEntryStatus` equal to the when-rule constant; the stage is the nearest `pyStageName` |
| activity `Property-Set` | `PropertiesName` equals the property |
| flow actions, views, sections, data transforms, Declare Expression targets | as in the OnChange scan; **not** run for system properties (`py*`, `px*`, `pz*`) except activities and Declare Expressions |

## 4. Not converted (designed in `docs/pega-declare-trigger-to-camunda.md`)
| Pega | Camunda |
|---|---|
| Execute Immediately | call activity to `Trigger_<Rule>` (no message start needed) |
| events Saved / Committed Save / Deleted / Committed Delete | call points after the saving task; async continuation; the cancellation path |
| data-class and derived-class triggers | database trigger, change-data-capture or an application event starting the process by message |
| subscripts / Page Context | multi-instance check with a per-element previous value |
| history auditing | Camunda history or an audit task |
| commit / rollback / order / failure semantics | an explicit design choice (not documented by Pega) |

## 5. Exit codes
| Code | Situations |
|---|---|
| 2 | call points to place · `NONE` event · `QUEUEFORAGENT` · Commit dropped · Call steps · call parameters · steps other than Property-Set / Call / Commit · several watched properties · the activity writes the watched property · flag false with a when rule · circumstanced |
| 3 | no watched property, no event and no activity; or the activity has only `Commit` |
| 1 | not readable / wrong type · `--export-dir` missing · event word ≠ `NONE` or no event · Execute word ≠ `QUEUEFORAGENT` · event without properties · Page Context · subscripts · data class · inline condition · when rule or activity missing / unsupported · activity not TRIGGER · step condition / loop / step page · generated file invalid |
