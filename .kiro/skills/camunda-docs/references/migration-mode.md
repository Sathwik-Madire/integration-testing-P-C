# Looking things up during a Camunda 7 to 8 migration

Loaded when a migration skill tells you to check a specific against the docs (`/migrate-c7-to-c8`). Greenfield builds never use it.

`/migrate-c7-to-c8` targets one Camunda 8 minor (`--target`, one of the versions `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` lists with a `migration` block). `stable` follows the newest release and may describe features the target does not have (`.claude/standards/migration.md` section 1.5: never offer a feature above the target version). For any migration question pass the target explicitly, as `--version <target minor>`, and check the "minimum version" notes on the page.

For Camunda 7 behaviour, the C7 docs live at `docs.camunda.org/manual/7.x/` (not in this index). The official migration guide is under the Camunda 8 docs ("Migrate from Camunda 7").

A fact you could not confirm is written as `UNVERIFIED:` in the migration skills; confirm it here before relying on it.
