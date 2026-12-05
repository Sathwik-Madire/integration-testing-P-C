# Research protocol (when a step needs it or you are unsure)

A recorded source is what lets a step start. The tool refuses a source that is not a URL or a repository path, and refuses an empty note.

## Order of sources
1. The repository's own references for the construct: `.claude/standards/migration.md`, the skill named in the step, `untranslatable.md`, `element-mapping.md`.
2. The `camunda-docs` skill (docs.camunda.io for the project's target version, not `stable`).
3. The official migration tooling repository (`camunda/camunda-7-to-8-migration-tooling`): code-conversion patterns, API mapping, recipes, data-migrator docs.
4. Web search for the official guidance. Prefer docs.camunda.io, camunda GitHub and release notes. Blog posts and forums are hints, never the source of a mapping.
5. If nothing official answers it: say so, propose options, and `ask` the person. Do not invent a mapping.

## Rules
- Check the version: a feature must exist at the project's target (standard §1 principle 5). Quote the doc line that says so.
- Two sources that disagree: record both and ask the person (as with the data-migrator identity docs).
- Record what the source established in one line, with the date: `remediation.py --project P research S-007 --source <url> --note "<what it says>"`.
- Research changes no file. The conversion itself is the step's actions, applied after the sources are recorded and (if the step has a decision) the person answered.
- A claim you could not verify is written `UNVERIFIED:` in the step note and in `MIGRATION_REPORT.md`.
