# Pega Collection → Camunda 7: mapping reference

Legend: ✔ seen in a real export (`RefundOutcomeRules`) · 📖 from the Pega help (7.x) · ◐ assumed or designed, never seen.

## 1. Stored fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pyRuleName` ✔ | Collection name | ids `Collection_<name>` (process), `<name>` (decision) |
| `pySteps[]` ✔ | rows | gateways/tasks or DMN rules |
| ↳ `pyStepsActivityName` = `Collection-Row` ✔ | a row | other value → exit 1 |
| ↳ `pyExecuteCondition` ✔ | `When` (seen); `Always`, `Disabled` (help names, never seen at row level) | When → condition; Always → unconditional row (review); Disabled → omitted (review); other → exit 1 |
| ↳ `pyStepsPreCondParams[].pyStepsPreCondParamsWhen` ✔ | the condition **expression** | FEEL (`=…`) / JUEL; empty → exit 1 (a when-rule name is unseen) |
| ↳ `…WhenTrue = 2`, `…WhenFalse = 3` ✔ | activity-style outcome codes (run the row / skip it) ◐ | ignored |
| ↳ `pyParamArray[]` ✔ | `param.pxReturnValue = ""` housekeeping | ignored; other names → review |
| ↳ `pySteps[]` ✔ | the row's child steps | tasks / DMN outputs |
| &emsp;`pyStepsActivityName` = `Collection-Property-Set` ✔ | Set Property | output mapping / DMN output |
| &emsp;`pyParamArray[]` `PropertiesName` / `PropertiesValue` ✔ | `.Urgency` / `5`, `70`, `"100"` | variable `Urgency`, value as an expression |
| &emsp;`pyStepsActivityName` = `Collection-Stop-Collection` ✔ | Stop | jump to the end event (dropped in a decision table) |
| &emsp;`pyStepsCallParams.StopAllProcessing` ✔ | `false` = this collection; `true` ◐ = all | `true` → review |
| &emsp;`pyExecuteChildCondition` ✔ | `Always` | other → exit 1 |
| &emsp;`pyExecuteContext` ✔ | `CurrentPage` | other → exit 1 |
| &emsp;`pyStepsRepeatDef` ✔ | loop definition (blank) | content → exit 1 |
| `pyPreSteps`, `pyPostSteps` ✔ | pre/post actions (empty) | content → exit 1 |
| `pyLocalParameters[]` ✔ | local parameter `returnValue` | not converted |
| `pyParameters[]` ✔ | one blank placeholder | named ones → process variables (note) |
| `pyCircumstanceType` ✔ | circumstancing | set → review |
| `pyRuleSpecs[]` ✔ | `pyDupHandling = All`, `pyStepClass` | not converted |

## 2. Routing
| Class | Rule |
|---|---|
| PURE_DECISION | same property in every row (`P == constant`), distinct constants (consecutive same-condition rows merge into one case), children only Set Property / Stop, Stop last, **no row sets `P` itself** |
| ORCHESTRATION | otherwise |

DMN from PURE_DECISION: input = `P`; one rule per case, in row order; outputs = every property set (empty when a case does not set it); hit policy **FIRST**; output typed `number`/`string`/`boolean` when all values agree, untyped (and a review item) when they differ or are expressions; Stop rows after the same condition dropped (review); a property set twice in one case keeps the last value (note).

## 3. Camunda 7 mapping
| Pega | Camunda 7 |
|---|---|
| condition `.A > 1000` | gateway condition `${execution.getVariable('A') > 1000}` |
| `.P == "x"` | `${execution.getVariable('P') == "x"}` |
| Set Property `.F = 5` | `<camunda:outputParameter name="F">${5}</camunda:outputParameter>` on a plain `bpmn:task` |
| Set Property value `"A"` | `${"A"}` |
| Stop (this collection) | sequence flow to the end event (BPMN); dropped (DMN) |
| `Collect <name>` in an activity | call activity `camunda:calledElement = Collection_<name>` with `camunda:in` / `camunda:out` for all variables |
| no row matches | previous values kept (null guard in the output parameter) |
| decision result | `mapDecisionResult="singleResult"` (a map, also for one output): `${X_result == null ? execution.getVariable('F') : X_result.F}` |
| history | `camunda:historyTimeToLive` on the process and the decision |

## 4. Designed, not implemented (script stops with exit 1; from the Pega help)
| Pega | Camunda |
|---|---|
| nested Collection step | call activity to the converted Collection |
| Decision Table / Tree / Map Value step | business rule task (`camunda:decisionRef`) calling the converted DMN; result in `step<N>Return`; "Copy return value to field" names the variable |
| Activity / Function step | external task placeholder (topic = the name) |
| Data Transform / Expression step | script or FEEL mapping |
| list/group context | multi-instance task over the list |
| other-page context | input mapping of that page variable |
| response actions | gateways and tasks after the step |
| pre / post actions | task chains before the first / after the last row (post-actions also after a Stop) |
| Stop, collection processing | error end event `CollectionStop`; call activities catch it with an error boundary event |
| when-rule name | business rule task + gateway on its boolean |
| original (deprecated) form | stop conditions become a gateway before every row |

## 5. Exit codes
| Code | Situations |
|---|---|
| 2 | Stop row dropped · mixed value types · Always / Disabled row · `StopAllProcessing = true` · function in a condition · circumstanced · row-level parameters |
| 3 | no rows |
| 1 | not readable / wrong type · unknown row or child method · row condition other than When/Always/Disabled · When without expression · child condition ≠ Always · context ≠ CurrentPage · loop definition · pre/post steps · Set Property with no property · generated files invalid |
