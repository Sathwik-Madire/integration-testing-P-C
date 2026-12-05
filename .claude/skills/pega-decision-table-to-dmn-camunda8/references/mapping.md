# Pega decision table → DMN (Camunda 8 target): mapping reference

Camunda 7 users: see the sibling skill `pega-decision-table-to-dmn-camunda7`.

Legend: ✔ verified on a real export · ◐ from Pega help (v7.4) but XML storage not yet seen in an export.

## Rule-level
| Pega (XML field) | DMN | Status |
|---|---|---|
| `pxObjClass` = Rule-Declare-DecisionTable | one `<decision>` with a `<decisionTable>` | ✔ |
| `pyRuleName` | decision `id` (sanitized to `[A-Za-z0-9_]`) and `name` | ✔ |
| `pyDescription`, `pyUsage`, `pzInsKey` | decision `<description>` | ✔ |
| `pyRuleSet`, `pyRuleSetVersion`, `pyClassName`, `pzInsKey` | DRD `<knowledgeSource>` + `<authorityRequirement>` (provenance) | ✔ |
| every input expression that is a plain name | DRD `<inputData>` + `<informationRequirement>` | ✔ |
| Return cell `Call X` / Otherwise `Call X` | output entry `X` + `<informationRequirement><requiredDecision href="#X"/>` + placeholder decision `X` | ◐ |
| circumstancing (`pyCircumstance*`, Redirect this Rule), delegation (`pyDelegatedRestrictions` except the flags below), Excel export, conflict/completeness checks | not converted (no DMN concept) | – |

## Condition columns (`pyColumns`, one page per column) → `<input>`
| Pega | DMN | Status |
|---|---|---|
| `pyProperty` `.Amount` / `Param.x` / `Primary.x` / `.Page.Prop` | `inputExpression` `Amount` / `x` / `x` / `Page.Prop` | ✔ |
| `pyProperty` expression | inputExpression = translated FEEL (review if functions) | ◐ |
| `pyProperty` containing `<current-value>` | review: rewrite as unary test using `?` | ◐ |
| `pyPropertyLabel` | input `label` | ✔ |
| `pyColumnDataType` | `inputExpression typeRef` (see types) | ✔ |
| `pyDefaultOperator` (`=`, `!=`, `<`, `>`, `<=`, `>=`) | operator applied to cells without their own operator | ✔ (`=`, `<=`) / ◐ others |
| empty column (no property, no cells) | dropped | ✔ |

## Cells (`pyCondition[i]` = row i) → `<inputEntry>`
| Pega cell | FEEL unary test |
|---|---|
| blank | `-` (matches anything) |
| `100` with `=` | `100` |
| `Gold` (text column) | `"Gold"` |
| `"Gold"` | `"Gold"` |
| `< 1000`, `>= 5` (cell operator overrides column) | `< 1000`, `>= 5` |
| `!= Gold` | `not("Gold")` |
| `null` / `= null` | `null` |
| `.Limit` | `Limit` (input equals property value) |
| `20260131` (date column, Pega yyyymmdd) | `date("2026-01-31")` |
| Use range: start `18`, end `65` | `[18..65]`; start `< 21` → `(21..`, end `> 70` → `..70)` ◐ |
| OR cell (`pyOrConditions` page with `pyRowNum`=row, `pyOrCondition` values) | comma list `"Silver", "Platinum"` ◐ |
| Pega function / ternary | review |

## Results and actions → `<output>`
| Pega | DMN | Status |
|---|---|---|
| Return column (`pyResults[i]`) | first output (`name` = allowed-results property or `result`) | ✔ |
| constant / quoted string / number | `"text"` / `"text"` / `10` | ✔ |
| property reference `.X` | `X` | ◐ |
| expression | translated FEEL (review if functions) | ◐ |
| Allowed results (`pyAllowedValues.pyAllowedValue`) | output `<outputValues>` | ◐ |
| per-result property sets (`pyAllowedValues.pyPropertySet`) | extra outputs filled on rows returning that result | ◐ |
| property-set column (`pyPropertyColumns.pyProperty`, `pyPropertyValues[i]`) | one extra output per property | ✔ (empty) / ◐ |
| shorthand `+=n`, `-=n`, `*=`, `/=`, `%=` | `Prop + n` … (review: needs current value as input) | ◐ |
| preset properties (`pyInitialPropSet`) | value used where a row leaves that output blank | ◐ |
| Otherwise (`pyDefaultResult`, `pyDefaultResultPropSet`) | last rule, all inputs `-` | ✔ (blank) / ◐ |
| blank Otherwise | no catch-all rule (null on no match, same as Pega) | ✔ |
| Allowed to return values = no | no Return output; only property outputs | ◐ |

## Hit policy
| Pega behaviour | DMN `hitPolicy` |
|---|---|
| default: rows top-down, stop at first true row | `FIRST` |
| Evaluate all rows (`pyDelegatedRestrictions.default.pyEvaluateAllRows` = yes) | `RULE ORDER` (or `COLLECT` via option) |
| numeric accumulation intended by the author | `COLLECT` + `aggregation="SUM|MIN|MAX|COUNT"` (option, one output only) |
| proven non-overlapping rows / equal outputs | `UNIQUE` / `ANY` (option; not inferred) |
| — | `PRIORITY`, `OUTPUT ORDER`: not generated (not supported by Camunda 8) |

## Data types
| Pega | DMN typeRef |
|---|---|
| Text, Identifier, Password, `text` | `string` |
| Integer, Decimal, Double, `decimal` | `number` |
| TrueFalse | `boolean` |
| Date | `date` |
| DateTime | `dateTime` |
| TimeOfDay | `time` |
| unknown / Page | `Any` (note in report) |
| (no Pega duration type) | `dayTimeDuration` / `yearMonthDuration` only by hand |
Output types are inferred from values (all numeric → number, all true/false → boolean, else string).
