# Pega Case Match → Camunda 7: mapping reference

Legend: ✔ seen in a real export (`pyDefaultCaseMatch`) · 📖 from Pega help (v7.2 / v7.31) · ◐ assumption, confirm with a real export.

## Rule fields
| Pega field | Meaning | Becomes |
|---|---|---|
| `pyConfigureMustMatch` ✔ | must-match conditions are configured | decides whether the query is filtered |
| `pyMustConditions[]` ✔ (`pyLogicLabel`, `pyFilterName`, `pyFilterOperation`, `pyDataType`) | must-match (exact) conditions | query filters; non-pushable ones go to DMN `MustMatch` |
| `pyFilterLogic` ✔ | labels with AND / OR / NOT / parentheses | query WHERE logic and DMN `MustMatch` logic |
| `pyUserFriendlyMustConditions[]` ✔ | UI model; holds `pyIgnoreCase` | ignore-case flag |
| `pyCondition[]` ✔ (`pyScore`, `pyFunctionData.pyParameters`) | weighted conditions | DMN `Score` rows (weight = `pyScore`) |
| `pyUserFriendlyWeightedConditions[]` ✔ | UI model; `pyIgnoreCase` | cross-check and ignore-case flag |
| `pyDefaultCuttoff` ✔ | threshold, 1–100, `>=` 📖 | `CaseMatch` rule `Score >= threshold` (lowered by covered weights) |
| `pyCaseType` ✔ | `SeekCases` / `SeekFirstCase` | `SeekFirstCase` → review |
| `pyClassName` ✔ | case type class | `caseType` in the report; DRD knowledge source |
| `pyAdditionalCaseMatchFields[]` ✔ | extra fields on the review screen | user task form fields (manual) |
| Retrieval tab fields (legacy) 📖 | content activity, max pages, sort, skip-when | not converted; process/query work |

## Routing (what gets generated)
| Class | Test | BPMN | DMN |
|---|---|---|---|
| `BPMN_ONLY` | covered weights ≥ threshold, nothing to re-check | yes | none |
| `BPMN_PLUS_DMN_SCORE` | covered weights < threshold, no residual must-match | yes | `Score`, `CaseMatch` (threshold − covered) |
| `BPMN_PLUS_DMN_GATE` | covered weights ≥ threshold, residual must-match | yes | `MustMatch`, `CaseMatch` |
| `BPMN_PLUS_DMN_GATE_AND_SCORE` | residual must-match and weights still needed | yes | all three |
| `NEVER_FIRES` | all weights < threshold | no | no (exit 2) |
| `EMPTY` | no conditions | no | no (exit 3) |

A weighted condition is **covered** only if it is `compareTwoValues(.P, "=", Primary.P)`, a pushed `IsSame` must-match on `P` exists, the top-level logic is pure AND, and the ignore-case flags agree.
A must-match condition is **pushed** into the query if its operation is `IsSame` and it does not ignore case. With OR/NOT logic: the whole expression is pushed if every condition is pushable, otherwise nothing is.

## Conditions → FEEL / SQL
| Pega | FEEL (DMN) | SQL (connector) |
|---|---|---|
| `IsSame` on `P` | `candidate.P = current.P` | `P = :P` with `P = current.P` |
| ignore case | `lower case(candidate.P) = lower case(current.P)` | not pushed |
| weighted `.P = Primary.Q` | `candidate.P = current.Q` | n/a |
| comparators `!=`, `>`, `>=`, `<`, `<=` ◐ | `not(a = b)`, `a > b`, … | n/a |
| `.P` / `Primary.Q` | `candidate.P` / `current.Q` | n/a |
| function other than compare-two-values | `false` + review | n/a |
| AND / OR / NOT | `and` / `or` / `not(...)` | `AND` / `OR` / `NOT (...)` |

In Camunda 7 the SQL is not run by a connector: it is passed to an external task worker in the `candidateQuery` input parameter.

## Generated artifacts
- **DMN decisions** (ids from the rule name): `<Rule>_MustMatch` (table FIRST for pure AND, literal expression otherwise), `<Rule>_Score` (COLLECT SUM, one rule per weighted condition), `<Rule>` (FIRST, outputs `isDuplicate`, `score`; requires the other two). Input data: `current`, `candidate`.
- **BPMN**: start → *Find candidate cases* (external task, topic `find-duplicate-candidates-<process id>`) → *Any candidates?* → [*Evaluate duplicate match*: business rule task, `camunda:decisionRef`, `mapDecisionResult="singleResult"`, multi-instance over `candidates`, end listener `collectMatchesListener`] → *Any duplicates?* → *Review potential duplicates* (user task) → *Resolved as duplicate?* → End `Resolved-Duplicate` / End continue.

## Not converted
Circumstancing; the database query itself (a connector task, not DMN); the review screen design; Persist Case; the `pyCaseMatchProcessingTemplate` report definition and exposed-column requirements; legacy Retrieval tab behavior.

## Camunda 7 differences in the generated files
| Topic | Camunda 7 |
|---|---|
| Candidate query | external task worker (no official database connector) |
| Result collection | end listener `collectMatchesListener` appends `{case, score}` for each duplicate to `matches` (you implement it) |
| Gateway conditions | JUEL, for example `${candidates != null && candidates.size() > 0}` |
| DMN output entries | `expressionLanguage="feel"` on every output entry |
| DMN types | `double` / `integer` / `long` / `string` / `boolean` / `date`; no `number` |
| History | `camunda:historyTimeToLive` on the process and every decision |
| Required decisions | result access by id is not documented for Camunda 7: verify |
