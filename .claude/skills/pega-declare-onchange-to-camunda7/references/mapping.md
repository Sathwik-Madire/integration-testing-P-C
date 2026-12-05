# Pega Declare OnChange → Camunda 7: mapping reference

Legend: ✔ seen in a real export (`ClearCommentsOnOutcomeChange`) · 📖 from the Pega help (7.x / 8.5) · ◐ assumed or designed, never seen.

## 1. Stored fields (what the script reads)
| Pega field | Meaning | Becomes |
|---|---|---|
| `pxObjClass` ✔ | `Rule-Declare-OnChange` | other → exit 1 |
| `pyRuleName` ✔ | name | process id `OnChange_<name>` |
| `pyOnChanges[].pyOnChangeProperty` ✔ | Properties to Watch (`.ValidationOutcome`) | variable + `<name>_prev`; not a plain top-level name → exit 1 |
| `pyDefaultExpression.pyWhenChange[]` ✔ | tracked-property records (`pyAddPageContext`) | `pyAddPageContext = true` → exit 1 (Page Context) |
| `pyAction` ✔ | `ACTIVITY` = Call Activity | other (Suspend Work Object) → exit 1 |
| `pyActivityName` ✔ | "When True Run" activity | the action tasks (read from `Rule-Obj-Activity`) |
| `pyElseActivityName` ✔ (empty) | "When False Run" | tasks on the "no" branch (review); needs a condition |
| `pyOnChangeWhen` ✔ | when rule name | gateway condition (read from `Rule-Obj-When`); missing rule → exit 1 |
| `pyConditionEnabled` ✔ (`false` with a name stored) | flag | ambiguity: see SKILL.md; `--condition` auto / apply / ignore |
| `pyActivityCallParams` ✔ (empty) | literal parameters | non-empty → review |
| `pyPageContext`, `pyPageContextClass` ✔ (empty) | Page Context | set → exit 1 |
| `pyEvaluationBoundary` ✔ | `Step` | other → exit 1 |
| `pyCircumstanceType` ✔ | circumstancing | set → review |
| when rule `pyUserFriendlyWhenRows[]` ✔ | one row: `pyActualValue` property, `pyComparator`, `pyExpectedValue` | several rows, `pyIgnoreCase = true`, an unlisted comparator, a non-constant value, `pySimpleCondition = false` → exit 1 |
| &emsp;`pyComparator` = `DOES NOT EQUAL` ✔ / `EQUALS` ✔ | not equal / equal | the words listed in `COMPARATORS` (`EQUALS` seen in a Declare Trigger's when rule); others → exit 1 |
| activity `pyActivityType` ✔ | `ONCHANGE` | other → exit 1 |
| activity `pySteps[]` ✔ | steps | one task per step |
| &emsp;`pyStepsActivityName` = `Property-Set` ✔ | Set Property | output mapping |
| &emsp;`pyParamArray[]` `PropertiesName` / `PropertiesValue` ✔ | `.MismatchComments` / `""` | variable `MismatchComments`, value as an expression |
| &emsp;other `pyStepsActivityName` ◐ | Obj-Save, Call, Page-* ... | service task placeholder (review) |
| &emsp;`pyStepsPreCondParamsWhen`, `pyStepsRepeatDef`, `pyStepsObjectName` | step condition, loop, step page | content → exit 1 |

## 2. The generated process (7)
| Element | Content |
|---|---|
| Gateway `Gateway_Changed` | yes: `${execution.getVariable('P') != execution.getVariable('P_prev')}` ; default "no" → End |
| Gateway `Gateway_Condition` (only with a condition) | yes: `${execution.getVariable('P') != "x"}` ; default "no" → else tasks or Task_Remember |
| `Action_<n>` | one task per activity step (Set Property = `camunda:inputOutput` with `camunda:outputParameter` (`${...}`)) |
| `Else_<n>` | tasks of the else activity |
| `Task_Remember` | output parameter `P_prev` = `${execution.getVariable('P')}` |
| calling | `<bpmn:callActivity calledElement="OnChange_<Rule>"><camunda:in variables="all"/><camunda:out variables="all"/>` |

## 3. Change-point scan (JSON `changePoints`)
| Source | How it is found |
|---|---|
| activity `Property-Set` | `pySteps[].pyParamArray[].PropertiesName` equals the property |
| `Rule-Obj-FlowAction`, `Rule-UI-View`, `Rule-HTML-Section`, `Rule-Obj-Model` | a field whose text is `.Prop` or `Prop` (whole word), outside `pxRuleReferences`, `pzIndex*`, create/update stamps, `pyRuleName`, `pyLabel` |
| `Rule-Declare-Expressions` | `pyTargetProperty` equals the property |
| database load, Java step, data page | not detectable: review |

## 4. Not converted (designed in `docs/pega-declare-onchange-to-camunda.md`)
| Pega | Camunda |
|---|---|
| firing at every activity step boundary | calls at the change points |
| Suspend Work Object | error end event / policy flow, by hand |
| Page Context (Page List / Group) | multi-instance check with a per-item previous value |
| old / new value, same-value writes, first value | undocumented in Pega; the design compares with `_prev` |
| Camunda 7 conditional event sub-process (T4) | possible, not generated |

## 5. Exit codes
| Code | Situations |
|---|---|
| 2 | call points to place · flag false with a when rule · several watched properties · else activity · steps other than Property-Set · the activity writes the watched property · call parameters · circumstanced · a Set Property value with a function |
| 3 | no watched property and no action; or both activities have no steps |
| 1 | not readable / wrong type · `--export-dir` missing · Suspend Work Object · Page Context · non-plain watched property · evaluation boundary ≠ Step · inline condition · when rule or activity missing / unsupported (rows, comparator, value, type) · step condition / loop / step page · else without a condition · generated file invalid |
