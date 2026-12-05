# Pega decision tree → DMN (Camunda 8 target): mapping reference

Camunda 7 users: see the sibling skill `pega-decision-tree-to-dmn-camunda7`.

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
