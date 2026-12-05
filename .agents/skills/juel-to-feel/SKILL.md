---
name: juel-to-feel
license: Proprietary
compatibility: Requires Python 3 (.claude/skills/migrate-pipeline/scripts/c7c8/juel.py). Checking an expression needs c8ctl (`--engine local` works without a cluster).
description: |
  Translates Camunda 7 JUEL expressions in BPMN, DMN and forms to Camunda 8 FEEL with .claude/skills/migrate-pipeline/scripts/c7c8/juel.py. Use when a juel-simple, juel-method-call or juel-execution-access finding or JUEL_RESIDUE gate error appears. Not for new FEEL (use camunda-feel) or Java code (use c7-delegate-to-worker).
argument-hint: "<JUEL expression or finding id>"
---

# JUEL to FEEL

Goal: every C7 expression in the models becomes a FEEL expression that a person has checked, or a recorded decision. In C8 attributes, expressions are FEEL prefixed with `=`; ISO 8601 timer literals and plain literals stay unprefixed. Translations are drafts: the translator marks heuristic ones `review=True`.

`<P>` = slug directory.
Inputs: the expression text, or a finding id from `migration_query.py ... findings --category juel-simple|juel-method-call|juel-execution-access`. Outputs: the FEEL text in the model, a `findingResolutions[]` entry in the bindings.

## Steps
1. Translate: `python .claude/skills/juel-to-feel/scripts/juel_translate.py '<expression>'` (single quotes work in bash and PowerShell).
   - Prints `classification feel reason review`. Exit 0 always.
   - `simple` = use `feel` (add `=` in attributes); `literal` = leave as is.
2. `method-call`, `execution-access` or `unparsable` (`feel` is `None`): follow `references/untranslatable.md`. Never invent a FEEL form.
3. `review` is `True` (string methods, `now()`, concatenation): compare the result with `references/operator-mapping.md` and fix the differences (no implicit string coercion, 1-based lists).
4. Evaluate every non-trivial result: `c8ctl feel evaluate '<feel>' --var name=value --engine local`.
   - Check a true and a false case for conditions.
   - `--engine local` (feelin) may differ from a cluster; without it a reachable cluster is needed (else "Cannot connect to Camunda cluster").
   - If the result is wrong or an error: fix the FEEL using the operator mapping and repeat this step; after two failed rounds record an `openItems[]` entry instead.
   - Beyond a simple lookup, use the camunda-feel skill.
5. Write the FEEL into the model with a namespace-aware edit (the editing recipe of c7-bpmn-conversion) or let the converter do it. Record the verdict in `findingResolutions[]`.

## Decision table
| Result | Action | Who decides |
|---|---|---|
| `simple`, `review=False` | accept; confirm in the gate | none |
| `simple`, `review=True` | compare with `operator-mapping.md`, evaluate once | none |
| `method-call` / `execution-access` | `references/untranslatable.md` | user when the fix changes the model |
| `unparsable` | rewrite by hand or ask; open item | user |

## Examples
Translatable (class `simple`):
| JUEL | FEEL produced |
|---|---|
| `${risk.level == 'HIGH'}` | `risk.level = "HIGH"` |
| `${risk.level == 'LOW' && amount <= 10000}` | `risk.level = "LOW" and amount <= 10000` |
| `${!approved}` | `not(approved)` |
| `${reviewSla}` (timer duration) | `reviewSla`, written in BPMN as `=reviewSla` |

Not translatable (`feel` is `None`), the second documented flow:
1. `${execution.getVariable('x')}` prints `execution-access None 'execution...getVariable()' calls the Camunda 7 engine API False`.
2. The first applicable option in `references/untranslatable.md` is a pure rewrite: the variable directly, `=x`.
3. Evaluate it: `c8ctl feel evaluate 'x' --var x=5 --engine local` prints `5`.
4. Record `fixed` with the original text in the resolution note.

Other refusals: `${mailService.sendReminder(execution)}` (`method-call`: "has no FEEL equivalent"), `${'/a/'.concat(id)}` and `${dateTime().plusDays(3).toDate()}` (`method-call`). They stay findings until a rewrite or user decision from `references/untranslatable.md` is recorded.

## References
- `references/operator-mapping.md`: read at step 3 (what the translator emits and the gotchas to review).
- `references/untranslatable.md`: read at step 2 (ordered options for what the translator refuses).

## Done when
- Every JUEL finding on your list has a translated FEEL expression in the model or a recorded decision or open item.
- No `${` or `#{` remains in `<P>/resources/*.bpmn|*.dmn` except in findings left `open` (`grep -n '\${' <P>/resources/*`).
- Each non-trivial translation was evaluated once, or is marked unchecked in the resolution note.
- `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project <P>` shows no `JUEL_RESIDUE` error (exit 1 = errors remain).
