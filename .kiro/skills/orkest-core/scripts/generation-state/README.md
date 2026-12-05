# Generation State Engine

Dependency-free, engine-aware stage gating and approval tracking for generated projects.

```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js <command> --project <project-dir> [options]
```

State is stored in `<project>/.agents/generation-state.json`; versioned review artifacts are stored in `<project>/.agents/artifacts/<stage>/`. A project records its workflow engine at `init` (Camunda and migration projects also record the Camunda 8 version); every state file carries a `schemaVersion` (currently 1). A file without one is *legacy*: no command reads it (each refuses and names `migrate-state`), and a missing `engine` is never assumed.

## Stages

The Camunda engine has a nine-step sequence with database and frontend stages.

| Stage | Kind | Camunda 8 |
|---|---|---|
| `implementation-plan` | document | BRD analysis |
| `bpmn` | document | `camunda-bpmn` plus conditional DMN/Form skills |
| `backend-plan` | document | backend plan from the approved BPMN |
| `backend-implementation` | code | `new-springboot-app`, `new-api`, job workers |
| `db-design` | document | `new-database` |
| `db-implementation` | code | `new-database` |
| `frontend-ui` | code | `new-react-app` |

The `camunda7` engine (Camunda 7 from a BRD, Spring Boot embedded engine) has the same stage ids, interview and gates as Camunda 8; the `pega-camunda7` engine (Pega to Camunda 7) has `mapping` (document, the Pega-to-Camunda 7 mapping matrix, interview-gated) instead of `implementation-plan`, then the same stages. Both require `--engine-version` from the `camunda7` block of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (`ENGINES.camunda7.versions`), refuse `--agentic`, need only Java and Maven, and accept the `bpmn` artifact only under `backend/src/main/resources` (the Spring Boot classpath). The two Pega phases before hand-over (graph, implementation plan) are tracked by Studio, not by this engine.

The `migration` engine (Camunda 7 to 8, `/migrate-c7-to-c8`) has its own sequence:

| Stage | Kind | Skills |
|---|---|---|
| `assessment` | document | `c7-assessment` |
| `models` | document (a bundle) | `c7-bpmn-conversion`, `c7-dmn-conversion`, `juel-to-feel` |
| `forms` | document (a bundle, skippable) | `c7-forms-migration` |
| `code-plan` | document | `c7-delegate-to-worker`, `c8-worker-app` |
| `code-migration` | code | `c8-worker-app`, `c7-delegate-to-worker`, `c7-api-to-camundaclient` |
| `test-migration` | code (skippable) | `c7-test-to-cpt` |
| `readiness` | code | completion runs `.claude/skills/migrate-pipeline/scripts/readiness.py` and is refused unless it reports READY (`ORKEST_PYTHON`, else `python`, `python3`, `py`) |

Document revisions are immutable numbered files. Code stages use revision logs. A skipped stage satisfies downstream gates. Changing an approved upstream artifact marks completed downstream stages stale (for a change of the model stage only the stages that consumed something that changed; see Impact-based staleness).

## Commands

- `init --project <slug-dir> --engine <camunda|migration> --name "<BRD title>" [--slug <same-slug>]`
- `init ... --engine camunda --agentic yes|no [--agentic-provider <id> --agentic-model <id> --agentic-secret-name <ENV_NAME> --agentic-base-url <url>]`: the agentic option (`ENGINES.<engine>.options.agentic`; Camunda needs 8.8 or newer, migration refuses it). Providers come from `.claude/skills/orkest-core/scripts/llm-providers.json`; the secret name defaults to the provider's and must be an environment variable name; `--agentic-api-key` is refused, a key is never stored. `status` and `status --json` show it.
- `init ... --engine camunda --engine-version <version>`: `<version>` is REQUIRED and is one of the ids in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (the single source, also exposed as `ENGINES.camunda.versions`); `init` refuses a missing or unknown one and never falls back to the file's `default`; it is rejected for the other engines. The `migration` engine takes the same option (optional, defaulting to its target default), limited to the versions whose row has a `migration` block (`ENGINES.migration.versions`: 8.8, 8.9, 8.10). `status` and `status --json` show it; a state file written before versions existed reads as the default.
- `init ... --engine camunda7|pega-camunda7 --engine-version <version>`: the version is REQUIRED and one of the ids in the `camunda7` block of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (7.24.0); `--agentic` is refused.
- `check-gate --project <dir> --stage <id>`
- `new-version --project <dir> --stage <id> --file <path> [--file <path> ...] [--bundle <dir>] [--note "..."]`: a version is one file, several files, or a whole folder (stored with a SHA-256 `MANIFEST.json`); a model stage (`bpmn`) saves every model file by itself (see Per-version model snapshots) and takes at most one `--file`
- `approve --project <dir> --stage <id> [--version N] [--approved-by "<name>"] [--require-approver]`
- `start --project <dir> --stage <id>` (code stages)
- `complete --project <dir> --stage <id> [--summary "..."] [--commit <hash>]`
- `record-revision --project <dir> --stage <id> --summary "..." [--commit <hash>]`
- `skip --project <dir> --stage <id> --reason "..."`: `db-design` (which also skips `db-implementation`) and `db-implementation` on the build engines; `forms` and `test-migration` on the migration engine (`skippable` in `ENGINES`)
- `rollback --project <dir> --stage <id> [--version N]`
- `prune-versions --project <dir> --stage <id> --keep first,latest [--renumber] [--yes]`: removes the middle saved versions of a document stage and keeps the first and the latest. Without `--yes` it is a dry run (prints what would move, changes nothing). With `--yes` each removed version's files (saved copy, `docs/` copy, `versions/<stage>/vN/` folder) are MOVED to `.agents/backups/pruned-<stage>-v<N>-<timestamp>/`, its entry leaves `state.stages.<stage>.versions`, kept version numbers do not change (the next new version is the highest number plus one) unless `--renumber` is given: then the kept versions become v1, v2 ..., their `versions/<stage>/vN` folder, `MANIFEST.json` (`version`, `name`), `docs/` copy, state paths, `name` and hash, and downstream `consumes.version` follow the new number, the original files are first copied to `.agents/backups/renumbered-<stage>-v<N>-<timestamp>/`, approval fields stay as they were, and the audit line also lists `renumbered` (for example `v5` to `v2`), and one `prune-versions` audit line (`removedVersions`, `keptVersions`, `backups`) is appended. Refused for a code stage, an unknown stage, a stage in progress, any `--keep` other than `first,latest`, and when the approved version is a middle one. A second run finds nothing to remove.
- `show --project <dir> --stage <id> [--version N] [--json]` and `convert-versions --project <dir> [--dry-run]`: see Per-version model snapshots
- `status --project <dir> [--json]`
- `migrate-state --project <dir> [--dry-run]`: the only command that reads a legacy state (no `schemaVersion`). It backs the file up to `<project>/.agents/backups/generation-state.<timestamp>.json`, adds `schemaVersion`, records every assumption in `migrations[]` (`from`, `to`, `at`, `changes[]`, `backup`: a missing `engine` becomes `camunda`, a missing `engineVersion` becomes the table default, a stage the engine gained since is added as `not_started`), validates the result and refuses (file untouched) on an unknown engine, an unknown stage, or a `schemaVersion` newer than this engine. `--dry-run` prints the changes and writes nothing. Running it again on a migrated state does nothing (no second backup).
- `set-engine-version --project <dir> --engine-version <version> [--approved-by "<name>"] [--dry-run]`: corrects the version recorded at `init` (for example when the versions table dropped it). `<version>` must be in the engine's table (`ENGINES.<engine>.versions`); engines without versions (temporal, kogito) refuse. It is refused unless EVERY stage is `not_started`, because anything generated or approved may depend on the version (and an AI-agent project cannot go below the agentic minimum). The same version is a no-op. It changes only `engineVersion` and `updatedAt` (`schemaVersion` stays) and appends one `set-engine-version` line to the audit chain (`from`, `to`, `at`, `by` from `--approved-by` or `ORKEST_APPROVER`, else unattributed). `--dry-run` writes nothing.
- `audit --project <dir> [--json]`: the full approval trail (see Audit trail); exit 1 when the log's hash chain is broken.

Every document stage must be shown to the user and explicitly approved. Silence, a question, or approval of an older version is not approval.

## Per-version model snapshots

The `bpmn` stage of camunda, pega-camunda8, camunda7, pega-camunda7 and kogito is a MODEL stage (`ENGINES.<engine>.models.<stage>` names its folder: `resources/` for camunda and pega-camunda8, `backend/src/main/resources/` for camunda7, pega-camunda7 and kogito; camunda7 and kogito keep only model extensions). `new-version --stage bpmn [--file <main bpmn>] [--note ..]` saves EVERY model file of that folder (processes, DMN, forms, further processes; `--bundle` and several `--file` are refused) into `<project>/versions/<stage>/v<N>/`, keeping each path relative to the models folder, with a `MANIFEST.json`. The live folder stays the version-free working copy. With `--file` only that file is validated (it must be a valid `.bpmn` under the models folder, as before); without it every `.bpmn` that will be saved is. Kogito, which never had a model check, still accepts one `--file` when its folder holds no model yet. Temporal's `workflow-spec` is a document only and is unchanged; so are plan and design documents (`docs/` and `.agents/artifacts/`) and the migration engine's `--bundle` stages (`.agents/artifacts/<stage>/<stem>/`).

`MANIFEST.json`: `{schemaVersion: 1, stage, version, name: "<slug>-<stage>-v<N>", createdAt, note?, files: [{path, snapshot, sha256, bytes}], bundleSha256, approvedAt?, approvedBy?}`. `path` is the live path relative to the project (`resources/p.bpmn`), `snapshot` the path inside the version folder. `bundleSha256` hashes the files by name and content (not the manifest). `approve` writes `approvedAt` and `approvedBy` into it.

The version entry in the state keeps its old fields and adds: `path: "versions/<stage>/v<N>"`, `sha256` (= `bundleSha256`), `kind: "models"`, `name`, `fileCount`, `bundleSha256`, `manifest` (project-relative path of MANIFEST.json) and `mainFile` (project-relative path of the main process inside the folder).

- `approve` refuses when the live model files differ from the version being approved (changed, missing or new files are listed) and says to run `new-version` again (or `rollback --version N` for an older version). The audit line of `approve` carries the bundle sha256 and `fileCount`.
- `show --project <dir> --stage <id> [--version N] [--json]`: the files of a version (`name`, `status`, `path`, `fileCount`, `bundleSha256`, `intact` = the saved files still match their hashes, `partial`, `files[]`). Computed on read. A version saved before per-version folders (state entry that is the single file under `.agents/artifacts/`, no folder) is `partial: true` with `partialNote: "only the main process was saved"`; nothing is invented.
- `rollback` of a version with a folder restores its files into the live models folder (files it replaces or removes are first copied to `.agents/backups/rollback-<stage>-v<N>-<time>/`) and registers them as a new version; a legacy single-file version rolls back as before.
- `convert-versions --project <dir> [--dry-run] [--approved-by "<name>"]`: for each model-stage version that is the legacy single file and has no `versions/<stage>/v<N>/`, creates that folder with a COPY of the saved file (hash verified against the recorded `sha256`; a mismatch is `refused`, exit 1, and nothing is written) and a manifest with `partial: true`, the note "Converted from a version saved before per-version snapshots existed: only the main process was saved.", `convertedFrom` and the original `approvedAt`/`approvedBy`. The live files are never snapshotted. The state file, hashes, approvals and audit lines are not changed; the state is backed up to `.agents/backups/` first and one `convert-versions` audit line is appended. A second run changes nothing. A legacy state file is refused. Each version is reported `converted`, `skipped` or `refused` with the reason. The file name in the manifest is that of the legacy snapshot (`<slug>-bpmn-vN.bpmn`), because the original name was not recorded.

`versions/` is skipped at the top of a project by the security scanner (it holds copies of live files); Studio's Code tab should exclude it too.

## Impact-based staleness (model stage)

For the four Camunda engines (`camunda`, `pega-camunda8`, `camunda7`, `pega-camunda7`) a new version, a rollback or a switch of approved version of the model stage (`bpmn`) no longer marks every downstream stage stale. Every other change (a plan, a code revision, an engine without a contract reader: temporal, kogito, migration) still does.

- **Contract** (`model-contract.js`, plain Node, no dependencies): read from the saved snapshot of a model version (`versions/bpmn/vN/`, every `.bpmn`, `.dmn` and `.form`). Categories, each a map of readable item to digest: `processes` (process ids, called processes), `jobs` (`zeebe:taskDefinition` types and listener types, job headers, Camunda 7 topics and delegates), `variables` (mapping targets, result variables, every identifier in an expression, form field keys, DMN inputs and outputs), `forms` (form ids, form fields, user tasks and their assignment), `decisions`, `messages` (messages, signals, correlation keys), `errors` (error codes, escalations), `structure` (every element with its type, attributes, extension content, expression text and flow wiring) and `other` (a file that is not a known model: every stage consumes it).
- **Not a change**: labels (`name` of BPMN and DMN model elements and DMN labels), documentation, diagram coordinates, form labels, text and layout, and modeler stamps (`exporter`, `exporterVersion`, `modelerTemplateIcon`). Everything else is.
- **What each stage consumes** (`STAGE_CONSUMES` in `engine.js`): `backend-plan`, `backend-implementation` and `security` everything; `db-design` and `db-implementation` processes, variables, other; `frontend-ui` processes, forms, variables, messages, other. A stage not listed consumes everything.
- **Recording**: `approve` (document stages) and `complete` / `record-revision` (code stages) after the model stage store `consumes: { stage, version, contractSchema, contractSha256, recordedAt }` on the stage. Additive and optional, so `schemaVersion` stays 1 and no migration is needed.
- **On a model change**: for each approved or complete downstream stage the contract of `consumes.version` is recomputed from its snapshot, checked against `contractSha256`, and diffed with the new version. Only a change in a consumed category marks the stage stale; `staleReason` then lists the items (`+` added, `-` removed, `~` changed). A stage that consumed nothing that changed stays as it is and its record moves to the new version.
- **Fallback to stale-all** (the old behaviour, with the reason in `staleReason`): no `consumes` record (state written before this feature), a record that does not match its saved version, a partial, missing or edited snapshot, a file that does not parse, or the new version unreadable.
- **Audit**: each cascade is one `stale-cascade` line with `staleStages`, `keptStages`, `mode` (`impact`, `mixed` or `all`), `reason`, `changedItems` (per category, capped at 200) and `fallback` (stage and why).
- **Known limit**: a stage that is only `pending_approval` is not marked stale by a model change (as before); `consumes` records the approved model version when the stage is approved.

## Audit trail

Every state change (`init`, `new-version`, `approve`, `complete`, `record-revision`, `skip`, `rollback`, `migrate-state`, `convert-versions`, `set-engine-version`, and each stale cascade with the stages it marked) is appended as one line to `<project>/.agents/audit-log.jsonl`: sequence, time, the machine user, the stage, version or revision, and for versions the artifact `sha256`. Each line holds the hash of the line before it, so no command rewrites history (none ever edits or deletes a line) and a hand edit breaks the chain, which `audit` reports and exits 1 on.

- `approve` records who approved (`--approved-by`, else the `ORKEST_APPROVER` environment variable), when, the exact version and the artifact sha256 in both the version entry (`approvedBy`, `approverSource`, `approvedAt`, `sha256`) and the audit log. It refuses an artifact whose bytes changed after `new-version` registered them. Without a name the approval is recorded as `unattributed` (the agent that runs `approve` after the person said yes in chat does not know the name); `--require-approver` or `ORKEST_REQUIRE_APPROVER=1` turns that into a refusal, and `audit` counts the unattributed approvals.

## Validation

- `init` derives the canonical slug from `--name` and rejects generic names such as `workflow-1`, mismatched `--slug` values and project directories whose name differs from that slug.
- Planning interview: every engine names the stages whose plan or design is written after the person has decided every open point (`interview` in the engine table: `implementation-plan`, `backend-plan`, `db-design` for camunda, camunda7 and kogito; `mapping`, `backend-plan`, `db-design` for pega-camunda7; `implementation-plan`, `worker-plan`, `db-design` for temporal; `assessment`, `code-plan` for migration). A project records the rule when it is made (`planInterview: {stage, stages}` in its state; a rule that records only `{stage}` holds that stage alone), and `new-version` for any of those stages is refused until `.claude/skills/orkest-core/scripts/plan_interview.py complete` has succeeded: every question answered, or put off by the person for one that does not block. The ledger is `<project>/.agents/plan-interview-<stage>.json`; `status` prints one line per interview stage (a skipped `db-design` is not listed and needs no interview). A project made before the rule existed is not held by it. The protocol is `.claude/standards/plan-interview.md`.
- On the Camunda engine, `new-version` for the `bpmn` stage accepts only raw `.bpmn` XML stored under `<project>/resources/`; Markdown, fenced XML, wrong extensions and files outside the project are rejected.

## Exports

`require('./engine.js')` exposes `slugify`, `ENGINES` (stages, and per engine `runtimes`, `versions`, `defaultVersion`, `skippable`, `completionGates`, and `afterDerived`: a stage the engine tracks in its own order but Studio shows after one of the rows it derives, such as `security` after `validation`), `LEGACY_ENGINE` (kept only because Studio reads it; the engine never loads state through it), `CURRENT_SCHEMA_VERSION` and `RUNTIMES` so other tools (Studio) read the registry instead of copying it. Running the file as a script is unchanged.

## Tests

```bash
node --test .claude/skills/orkest-core/scripts/generation-state/engine.test.js
```

## Engine facts for Studio

`ENGINES[<id>]` also carries facts Studio reads instead of keeping its own tables:

- `bootstrap: true` - Studio may run `init` itself for the engine (`camunda`, `camunda7`, `temporal`). A Pega engine uses its base engine's flag (`pega-camunda8` says `false` itself; look the base up through `builtOn`).
- `capabilities` - Studio features an engine brings. `c7-connectors` (camunda7, pega-camunda7) shows Studio's read-only "Camunda 7 connectors (built in)" Settings section; it never switches on `connectors` (the Camunda 8 Hub and catalog screens).
- `connectorProfile` - which integration options the engine offers and "let the agent decide" may pick from: `camunda8` (connectors and element templates; also `pega-camunda8` and `migration`), `camunda7` (Camunda Connect, community mail connector, delegate, external task; also `pega-camunda7`), `kogito` (bean-backed service tasks, work item handlers), `temporal` (activities). Every engine sets it; Studio reads it instead of engine id literals.
- `builtOn` - the engine a start-elsewhere engine runs as: `pega-camunda8` -> `camunda`, `pega-camunda7` -> `camunda7`.
- `versionShape` - how a version is recorded for the live run: `'minor'` (8.9: `camunda`, `pega-camunda8`, `migration`) or `'full'` (7.24.0: `camunda7`, `pega-camunda7`).

The folder names inside a project (`requirements`, `docs`, `.agents`, `resources`, the Camunda 7 and Kogito model root) are read from `configuration/paths.json`; they are not written in this file.
