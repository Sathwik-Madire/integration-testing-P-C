# Target requirements

Minimum Camunda 8 version per C7 evidence, used by `c7-assessment` step 7. A mirror of `.claude/standards/migration.md` (sections 4, 5.5, 5.7, 6); the standard wins on conflict. The selectable versions are in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; never recommend above its highest version.

| Evidence | Minimum target | If the target is lower |
|---|---|---|
| C7 tests to migrate | CPT support (standard section 6) | inventoried and reported only |
| conditional start/intermediate/boundary events | 8.9 | BLOCKER: raise the target or redesign |
| task listeners | 8.8 | TASK per listener |
| execution listeners | 8.6 | always met |
| call activity `camunda:in businessKey` | 8.10 (inheritance) | TASK: pass as variable |
| `businessKey` used by code | 8.9 (business id) | tags or a variable |
| history migration via Data Migrator | 8.9 with RDBMS secondary storage | note only |
