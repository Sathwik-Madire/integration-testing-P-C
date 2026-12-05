# Installing and invoking the skill in each agent

Load only when installing the skill or when it was not picked up. The folder follows the open Agent Skills
format (https://agentskills.io/specification): `SKILL.md` with `name` + `description` frontmatter, optional
`scripts/`, `references/`, `assets/`. The frontmatter uses only portable fields, so one folder works everywhere.

| Agent | Project location | User/global location | Invoke explicitly |
|-------|------------------|----------------------|-------------------|
| Claude Code | `.claude/skills/camunda-security-review/` | `~/.claude/skills/` | `/camunda-security-review` or ask for a Camunda security review |
| OpenAI Codex | `.agents/skills/camunda-security-review/` (repo root, cwd or parent) | `~/.agents/skills/` | `$camunda-security-review` |
| Cursor | `.agents/skills/` or `.cursor/skills/` (also reads `.claude/skills/`) | `~/.cursor/skills/` (syncs to cloud agents) | `/camunda-security-review` |
| Kiro | `.kiro/skills/camunda-security-review/` | `~/.kiro/skills/` | `/camunda-security-review`; custom agents need `skill://camunda-security-review` in `resources` |
| Devin | `.agents/skills/` (recommended), also `.devin/`, `.claude/`, `.github/`, `.windsurf/`, `.cognition/` `skills/` | n/a | `@skills:camunda-security-review` |

## One copy, many agents (this repository)
In the Orkest repository the source is `.claude/skills/camunda-security-review/`; `node .claude/skills/orkest-core/scripts/agent-sync/sync.js --agent all`
writes the generated copies for the other agents (`.agents/skills`, `.kiro/skills`). Edit only the `.claude` copy.

## Installing into another project
Copy the whole folder (not just `SKILL.md`; the scripts and references are needed) into that project's
skills directory for your agent, or into the user-level directory to use it everywhere.

## Agent-neutral wording
`SKILL.md` names no agent-specific tools. "Run" means your shell/terminal tool, "read" your file-reading tool,
"search" your grep/search tool. Paths are relative to the skill folder; resolve them against the directory
that contains `SKILL.md`.

## Check the format
Name rules, description length, `SKILL.md` under 500 lines, portable frontmatter keys, every referenced file exists and is one
level deep: all checked by `.claude/skills/orkest-core/scripts/tests/test_skill_spec.py` in the repository that holds this skill.
