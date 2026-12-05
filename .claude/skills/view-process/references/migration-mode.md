# Viewing a migrated model (Camunda 7 to 8)

Loaded by `/migrate-c7-to-c8` when a person should review a converted model (`.claude/skills/migrate-pipeline`, Stage 2 and 3). Read-only: it never edits a model.

1. **Single model**: `node .claude/skills/view-process/scripts/viewer/serve.js <file>` (the viewer of `SKILL.md`, started as a background task as described there) opens the browser; add `--no-open` when no one is at the screen.
2. **Before and after**: `node .claude/skills/migrate-pipeline/scripts/viewer/compare.js projects/<slug>/c7-source/<file>.bpmn projects/<slug>/resources/<processId>.bpmn` writes `<processId>-compare.html` (synchronized zoom, a list of the elements whose type changed, for example script task to service task). `--no-open` only writes the file.
3. **Inventory overview**: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory projects/<slug>/migration/<slug>-c7-inventory.json summary`.
4. Tell the user which changed elements need their decision (see `c7-bpmn-conversion`); do not judge correctness.

Stop the node process you started when you are done. Done when the viewer or compare command exited 0 and the HTML file or address was reported, and no file under `projects/<slug>/` other than the generated `*-compare.html` changed.
