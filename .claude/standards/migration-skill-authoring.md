# Skill authoring standard (Camunda 7 to 8 migration skills)

Purpose: a coding-agent CLI (Claude Code and the others Orkest AI supports) must be able to follow a migration skill **without guessing**. The migration pipeline is an **accelerator for prototyping a C7 to C8 migration**, not production tooling: skills tell the agent how to get a reviewed first draft fast and how to flag what a human must decide.

This adds to the repository-wide rules in `.claude/skills/orkest-core/scripts/tests/test_skill_spec.py` (Agent Skills specification: `name` equals the folder, `description` of 1 to 1024 characters with a "Use when" cue, `license`, optional `compatibility` of at most 500 characters, a body under 500 lines, files at most one folder level below the skill). It covers the skills `migrate-pipeline`, `migrate-status`, `c7-*`, `c8-*` and `juel-to-feel`.

## Shape of a skill
1. **Frontmatter**: `name` (= folder name), `description` (what it does, "Use when ...", "Do not use for ... (use <other skill>)"), `license: Proprietary`, a `compatibility` line naming what must be installed, optional `argument-hint` and `user-invocable`. Do not put angle brackets in the description: write `projects/SLUG/...`, not a placeholder in `<>`.
2. **One-line goal** under the title, then **Inputs / Outputs** (files it reads and writes, by path).
3. **Steps**: numbered, each ONE action with the exact command or file edit and the expected result. Prefer "Run `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug>` -> expect exit 0, 0 errors" over prose. After a step that can fail: "If it fails -> `fix-error` or a specific action".
4. **Decision tables** for anything with branches (C7 construct -> C8 construct -> who decides). Never a paragraph of "it depends".
5. **Worked example**: a short before/after taken from code or models that were actually run (the loan sample under `.claude/skills/migrate-pipeline/scripts/samples/`), not invented.
6. **Done when**: 3 to 6 checkable bullets (commands and expected output).
7. Detail that is only needed sometimes goes in `references/<topic>.md`, linked once from the step that needs it. References are one level deep, each at most about 200 lines. SKILL.md target at most 150 lines (hard limit 160 in `.claude/skills/migrate-pipeline/scripts/tests/test_skills_lint.py`).

## Rules for content
- **Verified facts only.** A version-, API- or platform-specific statement must come from docs.camunda.io (cite the URL in the reference) or from code and commands run in this repository. If unsure write `UNVERIFIED:` and tell the agent to check with the `camunda-docs` skill before relying on it.
- **Versions live in one table.** Never write a Camunda, starter, CPT, Spring Boot, converter or c8ctl version in a skill or standard as an instruction. Say "the `migration` block of the row for the project's version in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`". A version may appear only as the evidence of a past run ("verified against X on <date>").
- **Never guess a mapping.** If the skill has no row for a construct, the agent records an open item or finding in `projects/<slug>/migration/<slug>-migration-bindings.json` and continues; it does not invent a conversion.
- **Propose, don't decide**, for: correlation keys, DMN hit policies, untranslatable JUEL, form strategy, target platform, cutover, security and tenants. Mark them as decisions for the user.
- **Accelerator wording**: never say a gate "proves" the migration is correct; say what ran and what passed.
- **No dead links** and no references to files that do not exist.
- **Network and downloads are not the agent's job.** A skill never tells the agent to download anything. The official Diagram Converter is fetched by a pre-download step (`docs/migration-risks.md`), not during a run.
- **Token-lean**: no repeated boilerplate between skills; link to the one skill that owns a topic. One canonical skill per name: migration knowledge for a shared `camunda-*` skill goes in that skill's `references/migration-mode.md` behind one pointer line.

## Checked automatically
`.claude/skills/orkest-core/scripts/tests/test_skill_spec.py` (specification, license, names, no duplicate or copy-named folder) and `.claude/skills/migrate-pipeline/scripts/tests/test_skills_lint.py` (links, size, "Done when", manifest) fail the run.
