# Pega Scorecard → Camunda 7 DMN: mapping reference

Legend: ✔ seen in a real export (`DecideScore`) · 📖 from the Pega help (7.3.1 / 7.4) · ◐ inferred or assumed.

## Rule fields
| Pega field | Meaning | Becomes |
|---|---|---|
| `pyRuleName` ✔ | scorecard name | decision id `<Rule>` (sanitized) |
| `pyCombinerFunction` ✔ | `SUM`, `AVERAGE`, `MIN`, `MAX` 📖 | `<Rule>_Score` expression |
| `pyPredictors[]` ✔ | one page per predictor | one decision table `<Rule>_<Predictor>` |
| ↳ `pyPredictorExpression` ✔ | scored property or expression | input expression (`.P` → `P`; functions → review) |
| ↳ `pyIsNumeric` ✔ | numeric band rows (true) or equality rows (false) | row tests |
| ↳ `pyPropertyWeight` ✔ | weight | `* weight` in the combiner (omitted when 1) |
| ↳ `pyScoreValues[]` ✔ | rows | rules, in order (first match) ◐ |
| &emsp;`pyValue` ✔ | value compared | test value (strings keep their quotes) |
| &emsp;`pyOperator` ✔ | numeric comparison | `IS LESS OR EQUAL TO` → `<=`; others → exit 1 |
| &emsp;`pyScoreExpression` ✔ | row score | rule output (property/expression → review) |
| &emsp;`pyScore` ✔ | stale leftover | ignored; fallback with review when the expression is absent |
| ↳ `pyDefaultScoreExpression` ✔ | Otherwise score | last rule, input `-` |
| ↳ `pyDefaultScore` ✔ | stale leftover | ignored; fallback with review |
| ↳ `pyMinScore`, `pyMaxScore` ✔ | stored per-predictor min/max | cross-check only |
| `pyActionMappings[]` ✔ | results | segment table rules |
| ↳ `pyActionName` ✔ | segment label | output `segment` |
| ↳ `pyIntervalTo` ✔ | upper cutoff, last = `Otherwise` | range bounds |
| ↳ `pyRange` ✔ | range as displayed | cross-check only |
| `pxMinScore`, `pxMaxScore` ✔ | stored total min/max | cross-check only |
| `pyDisplayMode`, `pyTaskStatusXml`, `pxWarnings` ✔ | form display, label list, prompt-list warnings | not converted |

## Combiners (weights `w`, predictor decisions `P`)
| Pega | FEEL |
|---|---|
| SUM ✔ | `sum([P1 * w1, P2 * w2])` |
| AVERAGE 📖 | `sum([P1 * w1, P2 * w2]) / n` (review: weights applied before averaging is assumed) |
| MIN 📖 | `min([P1 * w1, P2 * w2])` |
| MAX 📖 | `max([P1 * w1, P2 * w2])` |

## Segments
Row *i*: first `< c1`; middle `[c(i-1)..c(i))`; last `>= c(n-1)` when its cutoff is `Otherwise`. Outputs `"<name>"` and the score decision id. Cutoffs must be numbers in strictly ascending order, otherwise exit 1.

## Exit codes
| Code | Situations |
|---|---|
| 2 | Pega function/ternary in a predictor or score · property/expression score · cross-check mismatch · `pyRange` disagrees · AVERAGE · no Otherwise · fallback to `pyScore` · no results · last cutoff not Otherwise |
| 3 | no predictors |
| 1 | not readable XML · wrong rule type · unknown combiner · operator other than `IS LESS OR EQUAL TO` · predictor without expression · missing/non-numeric weight · row without value or score · cutoffs not numbers or not ascending · generated DMN fails validation |

## Not converted
Calling the scorecard (strategy component, decision shape, `ObtainValue`): a business rule task. Audit notes into case history. Prompt-list validation warnings. Predictive models (`Rule-NLP-PredictiveModel`). Circumstancing (not available for this Pega rule type).

## Camunda 7 differences in the generated file
| Topic | Camunda 7 |
|---|---|
| Output entries | `expressionLanguage="feel"` on every output entry (Camunda 7 defaults to JUEL) |
| Literal-expression combiner | `<variable>` and `expressionLanguage="feel"` |
| Types | `double` / `integer` / `long` / `string` / `boolean`; no `number` |
| History | `camunda:historyTimeToLive` on every decision |
| Platform stamp | `Camunda Platform` |
| Result from a business rule task | `camunda:decisionRef`, `mapDecisionResult="singleResult"` |
| Required decisions | result access by id is not documented for Camunda 7: verify |
