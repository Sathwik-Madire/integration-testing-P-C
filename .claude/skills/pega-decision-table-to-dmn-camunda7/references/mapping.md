# Pega decision table → DMN (Camunda 7 target): mapping reference

## Camunda 7 target: what differs (these rows override the generic tables below)
| Topic | Camunda 7 output (this skill) | Camunda 8 output (sibling skill) |
|---|---|---|
| Platform stamp | `modeler:executionPlatform="Camunda Platform"` 7.20.0 (`--platform-version`) | `"Camunda Cloud"` 8.6.0 |
| Expression language | every `outputEntry` and the placeholder `literalExpression` get `expressionLanguage="feel"`, because Camunda 7 evaluates output entries as JUEL by default (input expressions and input entries default to FEEL) | FEEL only, nothing to declare |
| typeRef values | `string`, `boolean`, `integer`, `long`, `double`, `date` | `string`, `number`, `boolean`, `date`, `time`, `dateTime`, `dayTimeDuration`, `yearMonthDuration`, `Any` |
| Pega number | input → `double`; output → `integer` (all literals are int32), `long`, or `double` | `number` |
| Pega DateTime / TimeOfDay / unknown | `date` (C7 `date` = date **and** time) / no typeRef / no typeRef | `dateTime` / `time` / `Any` |
| Date literals | `date("2026-01-31")` → `date and time("2026-01-31T00:00:00")` (note in report) | `date("2026-01-31")` |
| `historyTimeToLive` | `camunda:historyTimeToLive="180"` on every decision (`--history-ttl DAYS`, `none` to omit); mandatory for new deployments since 7.20 unless the engine sets `enforceHistoryTimeToLive=false` | not applicable |
| Placeholder decision for `Call X` | `<variable>` + FEEL `literalExpression` | same, without `expressionLanguage` |
| Reading a required decision's result | not stated in the Camunda 7 docs; the entry uses the decision id `X`, **verify on an engine** | by decision id (`X`, or `X.outputName` for multi-output) |
| Hit policies | UNIQUE, ANY, FIRST, RULE ORDER, COLLECT (+SUM/MIN/MAX/COUNT, one output). PRIORITY and OUTPUT ORDER are not listed in the 7.21 docs and are refused | same five |
| Calling the decision | Business Rule Task: `camunda:decisionRef`, `camunda:resultVariable`, `camunda:mapDecisionResult` (the report's `processBinding` names the mapper) | `zeebe:calledDecision` (`decisionId`, `resultVariable`) |
| Pega function calls (`@...`) | still a review item; JUEL/Groovy could call Java, but the converter never emits them, to keep the rule portable to Camunda 8 | review item, FEEL only |

## Generic mapping (Pega field → DMN element); typeRef names below are the Camunda 8 ones, apply the table above for Camunda 7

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
| — | `PRIORITY`, `OUTPUT ORDER`: not generated |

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
