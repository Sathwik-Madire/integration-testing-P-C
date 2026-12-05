# Business rule task result shapes (C7 `mapDecisionResult` → C8)

C7 `camunda:mapDecisionResult` (`singleEntry`, `singleResult`, `collectEntries`, `resultList`) is removed by the converter (finding `decision-result-mapping`, REVIEW). In C8 the shape of `resultVariable` (`<zeebe:calledDecision decisionId=".." resultVariable=".."/>`) depends on the table. Every reader of that variable (gateway condition, I/O mapping, Java code) must be checked.

## Shape table

| Hit policy / outputs | Result in `resultVariable` | Basis |
|---|---|---|
| UNIQUE, ANY, FIRST, one output column | the output value itself | std §5.6 (repo standard) |
| UNIQUE, ANY, FIRST, several output columns | a context `{out1: .., out2: ..}` | std §5.6 |
| RULE ORDER, COLLECT without aggregation | a list (of values for one output, of contexts for several) | docs: all matching outputs as a list; RULE ORDER in table order, COLLECT in arbitrary order |
| COLLECT with `aggregation` SUM / MIN / MAX / COUNT | a single value (docs: table may then have only one output) | docs |
| PRIORITY, OUTPUT ORDER | not supported | docs list only UNIQUE, ANY, FIRST, RULE ORDER, COLLECT |

Docs: https://docs.camunda.io/docs/components/modeler/dmn/decision-table-hit-policy/ (it does not state the one-output vs several-outputs rule; that row comes from std §5.6 and is UNVERIFIED against docs).

## Reader rewrite

| C7 read | Table | C8 read |
|---|---|---|
| `mapDecisionResult=singleEntry`, `${risk}` | one output | `=risk` (unchanged) |
| `singleResult`, `${risk.level}` | several outputs | `=risk.level` (unchanged) |
| `singleResult`, `${risk.level}` | one output (value, not context) | `=risk` |
| `collectEntries` / `resultList` | COLLECT / RULE ORDER | list; index with 1-based FEEL (`risk[1]`) or `some x in risk satisfies ...` |

Example: a table with `mapDecisionResult="singleResult"` and two outputs (UNIQUE) keeps `=riskResult.riskLevel = "HIGH"` in a gateway condition unchanged. A table with `singleEntry`, FIRST and one output raises finding `decision-result-mapping` ("mapDecisionResult 'singleEntry' removed; check downstream reads"); a reader such as `candidateGroups="=approverGroups"` now reads the value itself, so confirm that the C7 value was a single group or the list the consumer expects.

Record each rewritten reader in `findingResolutions[]` against the `decision-result-mapping` finding.
