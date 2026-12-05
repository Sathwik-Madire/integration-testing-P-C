# FEEL in a Camunda 7 to 8 migration

Loaded only when an expression comes from a Camunda 7 model (JUEL `${...}` / `#{...}`), that is during `/migrate-c7-to-c8` (`.claude/skills/migrate-pipeline`). Greenfield builds never need it.

## Division of work

- **Translate** with the `juel-to-feel` skill (`.claude/skills/migrate-pipeline/scripts/c7c8/juel.py` and `.claude/standards/migration.md` section 5.2): operators, `empty`, ternaries, 0-based against 1-based indexes, and the method calls that cannot be translated.
- **Check** the resulting FEEL with this skill (`c8ctl feel evaluate '<expr>' --vars '<json>'`), including the function names (see `function-reference.md`: there is no `first()`, `year()` or `intersection()`).
- **Never invent a FEEL function** to mirror a Java method call. Record a `juel-method-call` TASK finding in `projects/<slug>/migration/<slug>-migration-bindings.json` instead and leave the decision to the user.

## What stays the same

Every FEEL rule in `SKILL.md` applies unchanged: the leading `=`, `string()` for concatenation, 1-based list indexes, null-safe access. A translated expression is not done until `c8ctl feel evaluate` accepts it with the variables the process really has at that point.
