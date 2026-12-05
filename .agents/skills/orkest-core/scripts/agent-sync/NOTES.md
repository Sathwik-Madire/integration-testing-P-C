# agent-sync notes

`node .claude/skills/orkest-core/scripts/agent-sync/sync.js --agent <codex|kiro|cursor|antigravity|devin|all> [--repo <dir>] [--policy <file>] [--dry-run | --check]`

Skills live in two generated folders. `.agents/skills` is read by Codex, Cursor, Devin and Antigravity (docs read 2026-10-23: Codex scans `.agents/skills`, not `.codex/skills`; Cursor reads `.agents/skills`, `.cursor/skills`, `.claude/skills` and `.codex/skills`; Devin reads `.agents/skills` and `.devin/skills`; Antigravity reads `.agents/skills`), so those four share ONE copy. `.kiro/skills` is Kiro's. `.codex/skills`, `.cursor/skills` and `.devin/skills` are no longer generated: sync removed them through their manifests, and `--check` reports a leftover as `extra`. OpenCode (and Studio's "Custom model" agent, which runs OpenCode against the person's own model server) is not generated because it needs nothing of its own (docs read 2026-11-16, https://opencode.ai/docs/skills/ and https://opencode.ai/docs/rules/): it discovers project skills in `.opencode/skills`, `.claude/skills` and `.agents/skills`, so it already reads `.claude/skills` (the source) and the shared `.agents/skills`; Studio names the shared `.agents/skills` as its folder (it holds the build command-skills too; there is no `.opencode/skills`) and, with isolation on, sets `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`, so each skill is listed once; `AGENTS.md` is its rules file (`CLAUDE.md` only if no `AGENTS.md`). Frontmatter is optional at runtime but a skill without `description` is not advertised; the skill id comes from the folder name (portable: lowercase kebab-case), which `sync.test.js` checks. Not run: opencode is not installed here. It has no subagent folder we generate, same as Codex/Cursor. `--check` writes nothing and exits 1 listing `missing`, `drifted` or `extra` files (skills, generated config and the `AGENTS.md` block); `python -m pytest .claude/skills/orkest-core/scripts/tests -q` runs it. Studio never runs this tool: developers run it when `.claude/skills` changes.

`.claude/skills`, `.claude/commands` and `apps/studio/server/src/agents/policy.json` are the source. Everything generated is listed in a manifest; a re-sync removes listed files that left the source and never overwrites or deletes a file it did not generate (a differing foreign file is reported as `not generated`). The generated folders are committed (not git-ignored). Only a fenced block is merged into `AGENTS.md`.

Status: formats below were read from official docs on 2026-10-21 (skills folders re-read 2026-10-23). No CLI was installed or run, so none of the generated files has been exercised by its CLI ("documented" means the docs describe the format, not that it was proven to work).

## Per agent

| Agent | Generated | Not generated (why) |
|-------|-----------|---------------------|
| codex | shared `.agents/skills/<name>/`, `.codex/rules/orkest.rules` (`prefix_rule(... decision = "forbidden")`), fenced pointer block in `AGENTS.md` | `.codex/config.toml` sandbox and approval: docs do not say `approval_policy` or `sandbox_mode` are honored from project config. Commands: no project command folder (custom prompts are user-level). Rules load only when the project is trusted. Codex reads skills from `.agents/skills` (its docs); nothing is generated in `.codex/skills`. |
| kiro | `.kiro/skills/<name>/`, `.kiro/agents/orkest-pipeline.json` (`tools`, `permissions.rules` shell deny, `resources` with `skill://`) | Commands: no documented project command files. The `permissions.rules` glob semantics (`rm *`) and rule precedence are not spelled out in the page read, so the rules are unverified. No allow rule is emitted. |
| cursor | shared `.agents/skills/<name>/` (Cursor also reads `.claude/skills`, so a skill can be listed twice), `.cursor/cli.json` `permissions.deny` (`Shell(...)`) | Commands: not confirmed. The docs show `Shell(commandBase)` only; multi-word entries such as `Shell(git push)` are assumed to work and are unverified. If they do not, `git` writes are not blocked. |
| antigravity | shared `.agents/skills/<name>/`, `.agents/rules/orkest-policy.md` (`trigger: always_on`, the policy as text) | Workflows: folder and format are not documented and workflows are retired on 2026-10-19. Rules are advice to the model, not an enforced permission. No permission file is documented. |
| devin | shared `.agents/skills/<name>/`, `.devin/config.json` `permissions.deny` (`Exec(...)`) | Commands: not confirmed. `config.local.json` is never written. Two Devin docs sites disagree on the project path (`.devin/config.json` on docs.devin.ai, `.cognition/config.json` on cli.devin.ai "Devin for Terminal"); check which the installed version reads. `Exec(curl)` denies every curl, and the docs do not say whether `Exec` covers it. |

## The shared `.agents/skills` folder: who owns it

Defined once in `sync.js` (`SHARED_SKILLS`, `SHARED_MANIFEST`). Every skill file under `.agents/skills/` is listed only in `.agents/.orkest-sync.json`, whichever of codex, cursor, devin or antigravity wrote it, so `--agent codex` alone produces the complete folder (every skill plus the three command-skills) and removes what left the source, and no agent can delete another's files. Each agent's other files stay in its own manifest: `.codex/.orkest-sync.json`, `.cursor/.orkest-sync.json`, `.devin/.orkest-sync.json`, and `.agents/.orkest-sync-antigravity.json` for `.agents/rules/orkest-policy.md` (Antigravity's own manifest cannot be the shared one). Kiro keeps `.kiro/skills` in `.kiro/.orkest-sync.json`. Kiro gets no command-skills.

## Command-skills (`build-*-e2e`)

Each `.claude/commands/<name>.md` becomes `.agents/skills/<name>/SKILL.md` (it must only run when the person asks) with:
- `disable-model-invocation: true` (Cursor) and `triggers: [user]` (Devin) in the frontmatter. These are agent extensions, not Agent Skills specification keys; sync lists them as the allowed generated extras (`GENERATED_EXTRA_KEYS`, checked by the tests).
- `agents/openai.yaml` with `policy.allow_implicit_invocation: false` (Codex).
- Claude-only syntax replaced: a line `@.claude/skills/<n>/SKILL.md` becomes ``Read `.agents/skills/<n>/SKILL.md` and follow it exactly.``, and `$ARGUMENTS` becomes "the user's arguments". `allowed-tools` and `argument-hint` are dropped.

`.claude/skills` and `.claude/commands` are unchanged.

## Subagents (`.claude/agents`)

`.claude/agents/brickwright.md` and `plumbline.md` are Claude Code project subagents (Markdown with `name`, `description`, `model`, `tools`). Sync does not copy them: Codex has its own hand-kept copies in `.codex/agents/*.toml` (each limited to a 200000-token conversation, `model_auto_compact_token_limit`; keep both in step), Kiro's custom agents are JSON files with a different schema, and for Cursor, Devin and Antigravity the docs read for this tool describe no project subagent folder.

## Policy limits

Prefix formats (codex, cursor, devin, kiro) cannot express "allow only localhost" or "only `--profile local`". They deny `curl` and `wget` outright (stricter than the neutral policy) and omit the `c8ctl` flag rule. `find -delete/-exec`, `mvn deploy` and similar are denied only when the flag is the first argument. Git and container writes are denied by listing the state-changing subcommands (see `WRITE_SUBCOMMANDS` in `sync.js`); a subcommand not listed there is not denied by those formats.

## How far each deny list was exercised (audit AGNT-09)
Every generated deny list also refuses the other spellings of a refused program: its full path (`/bin/rm`), a wrapper that starts another program after its own options (`env`, `timeout`, `nice`, `stdbuf`, `xargs`, ... refused as a whole), and a pass-through word in front of it (`nohup rm`, `command rm`, `exec sudo`, `time rm`). The shells are never refused, because agents start every command through one.
- **Codex: exercised.** `sync.test.js` runs `codex execpolicy check` (Codex's own parser, Codex 0.171.0) on the generated file: `rm`, `/bin/rm`, `env rm`, `env FOO=1 rm`, `nohup rm`, `command rm`, `timeout 5 rm`, `nice -n 5 rm` come back `forbidden`; `ls`, `git status`, `npm test`, `mvn -q test` stay `no-match`. Before the fix `/bin/rm`, `env rm` and `bash -c` forms were `no-match`. The test skips where Codex is not installed.
- **Claude Code: generated and checked against the policy** (`claude-settings-parity.test.ts`: every blocked name and its `/bin` and `/usr/bin` path is denied); Claude's own matcher looks through `timeout`, `nice`, `nohup` and the like. Not run through a Claude rule checker, which does not exist offline.
- **Cursor, Devin, Kiro, Antigravity: generated and checked structurally** (`sync.test.js`: the same names, paths and wrappers are present in each syntax, shells are not). Their CLIs were not available to run, so the syntax of the new entries follows the formats already in use and has not been exercised by those tools.

What prefixes cannot express of the Studio guard (`server/src/guard.ts`), which parses the command line:
- Wrappers (`timeout 5 rm x`, `nice`, `env -i`, `exec -a x rm y` and so on): prefix formats do not see through a wrapper at all.
- Shells (`bash -lc "..."`, a pipe or here-string into `bash`), command words hidden by `$VAR`, `$IFS`, globs or quoting, and a git subcommand after `-C`/`-c` options: not expressible by any format.
- `deniedArguments[].patterns` (regexes such as `mvn org.apache...:maven-deploy-plugin:deploy`, `git diff --output=x`) are not compiled; prefix formats get the plain `arguments` list only.
- Environment-variable prefixes (`FOO=1 rm x`) hide the command from prefix formats.
- Inline interpreters: only the listed flags are matched (not flag clusters such as `-Ic`, nor a here-document); the risky-code regex is not compiled.

## Sources

- Codex skills: https://learn.chatgpt.com/docs/build-skills (was developers.openai.com/codex/skills) ; rules: https://learn.chatgpt.com/docs/agent-configuration/rules ; config: https://learn.chatgpt.com/docs/config-file/config-reference
- Kiro custom agents: https://kiro.dev/docs/custom-agents/configuration-reference/
- Cursor CLI permissions: https://cursor.com/docs/cli/reference/permissions
- Antigravity skills: https://www.antigravity.google/docs/skills ; rules: https://www.antigravity.google/docs/rules ; workflows: https://www.antigravity.google/docs/ide/workflows
- Devin permissions: https://docs.devin.ai/cli/reference/permissions ; config file: https://docs.devin.ai/cli/reference/configuration/config-file ; skills: https://docs.devin.ai/cli/extensibility/skills/overview

## Skill frontmatter: Claude Code extra keys (decided 2026-10-23)

`argument-hint` and `user-invocable` are not in the Agent Skills specification, but Claude Code reads them only as top-level keys (https://code.claude.com/docs/en/skills: it ignores `metadata` contents and unknown keys without error). Moving them under `metadata` would drop the slash-command argument hint and stop hiding `user-invocable: false` skills from the `/` menu, so they stay top-level. `.claude/skills/orkest-core/scripts/tests/test_skill_spec.py` allows exactly these two extras (`CLAUDE_CODE_KEYS`); any other non-spec key fails. A strict spec validator (`skills-ref validate`) or an upload path that allows only the spec keys would reject them; strip them in the generated copies if an agent needs that.

## Permissions the person decides in the chat (all agents)

Every agent starts with the same baseline: it works inside the project folder, only reaches this computer, and installs or downloads nothing.
The kinds of permission are data in `apps/studio/server/src/agents/policy.json` (`permissionClasses`: install, network, outside-write). When an
agent is refused one, Studio shows a card in the chat with Accept and Decline, keeps the answer per project in `~/.orkest-studio/permissions/`
(never the repository), and resumes the run. What an accepted class does, per CLI (checked live only for Codex, see below):

| CLI | Refused by default | Accepted class reaches the CLI by | Honest limit |
|-----|--------------------|-----------------------------------|--------------|
| Claude Code | `--disallowedTools` rules from the classes (they beat the allow rules) | the class's rules are added to `--allowedTools` and dropped from the deny rules | `curl`/`wget` stay limited to this computer by the guard; `mvn` dependency downloads during a normal build are not separable from the build |
| Codex | its sandbox: no network, no writes outside the project (the generated `.codex/rules` do not repeat the classes, a forbidden rule could never be lifted) | `-c sandbox_workspace_write.network_access=true` and `-c sandbox_workspace_write.writable_roots=[npm cache, .m2]` on that run | a blocked network call shows no structured refusal: Studio asks when an install or network command did not report success |
| OpenCode | its permission config (`OPENCODE_CONFIG_CONTENT`) | the class is left out of the deny rules of the next run | none known |
| Cursor, Devin, Kiro | committed deny rules generated here (`Shell(npm install)` and so on) | NOT honoured: the rules are files in the repository and Studio does not rewrite them | the card says so; after Accept the agent may still be refused, and Studio says that plainly |
| Antigravity | an always-on rule text (advisory) | NOT honoured natively | as above |

Shell wrappers (`powershell`, `pwsh`, `cmd`, policy `shellWrappers`) are never forbidden as a whole for any agent: every CLI starts its commands
through the shell of the computer it runs on (Codex on Windows: `powershell.exe -Command '<command>'`, seen in a real run), so forbidding the program
refuses every command. The command inside is still checked against all other rules. Claude Code's own guard keeps refusing them, because its Bash tool needs none.
`git init` and `git clone` are denied together with the other git writes, and the instructions of every run say never to run, suggest or mention git or GitHub.
