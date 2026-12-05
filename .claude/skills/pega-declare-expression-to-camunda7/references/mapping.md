# Pega Declare Expression → Camunda 7: mapping reference

Legend: ✔ seen in a real export (`.pxUrgencyWork`) · 📖 from the Pega help (7.3.1 / 8.5) · ◐ inferred or assumed.
Classes: **A** mechanical · **B** needs a prerequisite converter or review · **C** redesign · **D** engine behaviour with no equivalent.

## Rule fields
| Pega field | Meaning | Becomes |
|---|---|---|
| `pyDefaultExpression` ✔ | the expression page | read by the script |
| ↳ `pyTargetProperty` ✔ | target property (`.pxUrgencyWork`) | result variable `pxUrgencyWork` (`.Customer.Age` → `Customer_Age`) |
| ↳ `pyExpressionType` ✔ | `DECISIONTABLE` | business rule task calling the table's DMN |
| ↳ `pyExpression` ✔ | called rule name | decision id (sanitized) |
| ↳ `pyExpressionString` ✔ | free-form text (blank when a decision is called) | FEEL literal expression ◐ |
| `pyTargetPropertyType` ✔ | `double` | decision `typeRef` |
| `pyConditionViewer.pyNestedConditions[]` ✔ | "If" rows; an empty placeholder page when none | rows present → exit 1 (storage unseen) |
| `pyWillChange[]` ✔ | the property the rule changes | not converted |
| `pySkipBackwardChaining`, `pyEvaluationBoundary`, `pyContextClassFiltering` ✔ | evaluation settings | notes only |
| *(no Calculate Value field)* | simplified form, Pega 8.3+ | default forward chaining assumed |

## Expression types (Pega "Set Property To")
| Pega type | FEEL / Camunda | Class | Script |
|---|---|---|---|
| Result of Decision Table ✔ | business rule task | A | yes, exit 0 |
| Result of Decision Tree | business rule task | A | yes, exit 2 (name assumed) |
| Result of Map Value | business rule task (Map Value converter missing) | B | yes, exit 2 |
| Value of (arithmetic, concatenation, references) | literal expression `Price * Qty + 5` | A | yes, exit 2 |
| Value of with Pega functions | `@if(a,b,c)` → `if a then b else c`; others by hand | B | flagged |
| Sum of / Min of / Max of / Average of | `sum(L.P)` / `min(...)` / `max(...)` / `mean(...)` | A | not yet (exit 1) |
| Count of | `count(L)` | A | not yet |
| True if Any / All / No Entries of | `list contains(L.F, true)` / `every f in L.F satisfies f` / `not(list contains(L.F, true))` | A | not yet |
| Index for Minimum / Maximum of | `index of(L.P, min(L.P))[1]` (check the subscript base) | A ◐ | not yet |
| Filter "using entries in which" | `L[Color != "White"].P` | A | not yet |
| "If" rows + Otherwise | decision table (rule per row, Otherwise last, FIRST assumed) or `if … then … else` | A ◐ | not yet (exit 1) |
| Value of first matching property in parent pages | pass the parent value as an input | C | no |
| Page Context over a page list | multi-instance task or FEEL `for` | C | no |
| Context-free, `Top` / `Parent` | model the data explicitly | C | no |
| Self reference (collection mode) | previous value as an input | C | no |
| `@java(code)`, custom Java | job worker | D | no |

## Calculate Value modes → Camunda
| Pega mode | Camunda |
|---|---|
| Whenever inputs change (default, forward) | call `Recompute_<target>` after every task that can change an input |
| When used if no value present / if property is missing | call it before the first reader, guarded by `target = null` / "not present" |
| Whenever used | call it before every reader, or a required decision in the consumer's DRD |
| When applied by a Rule Collection / invoked procedurally | the converted Collection's step calls it |

## Implementation options (Camunda 7)
| # | Option | Use when |
|---|---|---|
| M1 | DMN decision + business rule task (`camunda:decisionRef`, `mapDecisionResult`) | default |
| M2 | DRD required decision | consumed by another decision |
| M3 | `camunda:inputOutput` with JUEL or a script (FEEL is used inside DMN) | trivial one-line computation (not portable to Camunda 8) |
| M4 | Groovy / JavaScript script task | several expressions (not portable) |
| M5 | external task or Java delegate | logic FEEL cannot express |
| M6 | explicit tasks after input changes, or a **conditional event** on a variable change (verify) | many places change the inputs |

## Exit codes
| Code | Situations |
|---|---|
| 2 | free-form expression · Pega function · assumed type name (`DECISIONTREE`, `MAPVALUE`) · called decision not in the export · literal problems |
| 3 | no expression |
| 1 | not readable / wrong type · no `pyDefaultExpression` · "If" rows present · no target property · type not mapped · generated files invalid |

## Not converted
Undefined execution order of several rules; Pega noticing changes made by Property-Set or data transforms; forward chaining through page hierarchies; Declarative Network and Tracer; custom Java. Declare OnChange, Declare Trigger, Declare Constraints, Declare Index and data pages are different rule types (see the design document §2.1).

## Camunda 7 differences in the generated files
| Topic | Camunda 7 |
|---|---|
| Business rule task | `camunda:decisionRef`, `camunda:resultVariable`, `mapDecisionResult="singleEntry"` |
| DMN literal expression (free-form) | `<variable>`, `expressionLanguage="feel"` on the entries and the literal expression |
| History | `camunda:historyTimeToLive` on the process and every decision |
| Platform stamp | `Camunda Platform` |
| Required decisions | result access by id is not documented for Camunda 7: verify |
