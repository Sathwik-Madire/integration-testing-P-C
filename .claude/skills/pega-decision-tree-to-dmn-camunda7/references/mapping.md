# Pega decision tree → DMN (Camunda 7 target): mapping reference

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

Legend: ✔ verified on a real export · ◐ from Pega help (Basic v7.4 / Advanced v7.2) but XML not yet seen.

## Strategy
Flatten: each root→leaf path is one DMN rule; rule order = Pega top-down order; hit policy `FIRST`.
Conditions on the path are ANDed (one cell per input column); unused columns get `-`.
Alternative for very large trees: convert each big sub-branch as its own decision and link it with
`<informationRequirement><requiredDecision/>` (DRD); the parent rule's output entry then references the sub-decision.

## Rule-level
| Pega (XML field) | DMN | Status |
|---|---|---|
| `pxObjClass` = Rule-Declare-DecisionTree | `<decision>` + `<decisionTable hitPolicy="FIRST">` | ✔ |
| `pyRuleName` / `pyDecisionTreeName` | decision `id` / `name` | ✔ |
| `pyDefaultProperty` (Configuration: Evaluate property) | first input column, expression = property | ◐ |
| blank `pyDefaultProperty` → method parameter | first input column `DecisionTreeInput`, typeRef from `pyInputType` | ✔ |
| `pyDefaultReturn` (+ `pyDefaultReturnPropSet`) | last rule, all inputs `-` | ✔ |
| `pyDefaultAction` = TAKEACTION | last rule returns `""` + property outputs | ◐ |
| ruleset / class / key | DRD `<knowledgeSource>` | ✔ |
| circumstancing, delegation (`pyDelegatedRestrictions`), allowed functions | not converted | – |

## Nodes (`pyLogic` page list)
| Pega node | DMN | Status |
|---|---|---|
| `pyExpression` `= null` | unary test `null` on the evaluated column | ✔ |
| `pyExpression` `= ""` / `= "US"` | `""` / `"US"` | ✔ |
| `pyExpression` `> 1000`, `!= "London"` | `> 1000`, `not("London")` | ◐ |
| purpose other than `LocalEvaluateProperty` (function / CompareTwoValues / when) | extra boolean input column, expression = translated `pyExpressionString`, cell `true` (review) | ◐ |
| action `RETURN`, `pyResult` | rule with output = translated result | ✔ |
| action `CONTINUE` + nested `pyLogic` | children's rules inherit this condition | ◐ |
| action `EVALUATE` + `pyPropRef` + nested `pyLogic` | children test a new input column (the evaluated property) | ◐ |
| action `OTHERWISE` inside a branch | rule with the branch's path conditions only | ◐ |
| actions `CALLDECISIONTREE`, `CALLDECISIONTABLE`, `CALLMAPVALUE` (`pyResult` = rule name) | output = required decision variable; DRD requiredDecision + placeholder (review) | ◐ |
| action `TAKEACTION` + `pyPropertySets` | output `""` + one output per set property | ◐ |
| `pyPropertySets` (`pyPropertiesName`, `pyPropertiesValue`) | one extra output per property | ◐ |
| two tests on the same value in one path | second input column `Name (2)` | ✔ (logic) |

## Results
| Pega | FEEL |
|---|---|
| `"text"` | `"text"` |
| `100`, `true` | `100`, `true` |
| `"height: " + param.DecisionTreeInput + "px;"` | `"height: " + DecisionTreeInput + "px;"` ✔ |
| `.Prop`, `Param.x` | `Prop`, `x` |
| `@function(...)`, ternary | review |

## Hit policy, types
Always `FIRST` (UNIQUE/ANY would break the overlap between parent and child rules).
Types: `pyInputType` String→`string`, Integer/Decimal→`number`, TrueFalse→`boolean`, Date→`date`,
DateTime→`dateTime`, TimeOfDay→`time`, else `Any`. Output type inferred from results (quoted → `string`).
