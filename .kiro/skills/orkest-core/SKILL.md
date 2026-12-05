---
name: orkest-core
license: Proprietary
compatibility: Requires Node.js 22.18+ and Python 3.13 with the repository .venv (npm run setup in apps/studio); the antivirus scan uses Microsoft Defender or ClamAV when one is installed.
description: |
  Holds the shared scripts every Orkest-AI pipeline and Studio rely on: the generation-state engine (approval gates and versions), requirements-graph helpers, the upload document guard (antivirus, secret and personal-data cleaning), the agent sandbox, signing and trust helpers, and the skill evaluation runner. Use when a stage command, Studio or a skill calls one of these shared tools, or when a shared script must be added or changed. Not for scripts of one engine or one skill (each lives in its own skill's scripts/ folder).
---

# orkest-core: the shared scripts

Everything here is used by more than one skill, by Studio, or by every build pipeline. A script that serves a single skill lives in that skill's `scripts/` folder instead.

Run every command from the repository root. `scripts/` below means `scripts/`.

## What is in `scripts/`

| Area | Files | Used for |
|---|---|---|
| Approval gates and versions | `generation-state/engine.js` (+ `model-contract.js`), `approval_heads.js`, `plan_interview.py` | Stage state, approvals, version history, the planning interview (all pipelines) |
| Requirements graph | `graph_common.py`, `project_paths.py`, `required_env.py`, `connector_options.py` | Shared helpers behind each engine's `graph_query.py` and `graph_check.py` |
| Upload safety | `document_guard.py`, `guard_rules.json`, `av_scan.py`, `docx_to_markdown.py`, `docx_chunks.py` | Checks every upload: antivirus, hidden text, secrets and personal data replaced by made-up values |
| Signing and trust | `signed_records.js`, `signed_chat.js`, `trusted_results.js`, `vault_trust.js`, `trust_client.py`, `studio_agent.js` | Studio-signed approvals and results the agent cannot forge |
| Sandbox | `sandbox/` | Confines the coding agent: mounts, network allow-list, toolchain provisioning |
| Agent copies | `agent-sync/sync.js` | Regenerates `.agents/`, `.kiro/` and the other agents' copies of every skill |
| Settings and prices | `ports.py`, `llm-providers.json`, `model-prices.json`, `claude-prices.json`, `usage_report.py`, `token_budget.py` | Ports, model catalogue, cost reports |
| Housekeeping | `validate_skills.py`, `skill_lookup.py`, `hardcode_scan.py`, `run-limited.mjs`, `python-resolve.js`, `requirements.txt` | Skill spec check, literal scan, bounded command runs, finding Python |

## Common commands

```
node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<slug> --json
python .claude/skills/orkest-core/scripts/document_guard.py --file <file> --kind requirements
python .claude/skills/orkest-core/scripts/av_scan.py <file or folder>
node .claude/skills/orkest-core/scripts/agent-sync/sync.js --agent all
python .claude/skills/orkest-core/scripts/validate_skills.py
```

`ORKEST_AV=auto|required|off` sets what the antivirus scan does when no scanner is installed (default `auto`: a warning).

## Tests and evaluations

- Python: `python -m pytest .claude/skills -q` (the `orkest_pytest_plugin` keeps tests out of the real `projects/` folder and turns the antivirus off unless a test asks for it).
- Node: `node --test scripts/generation-state/engine.test.js` and the other `*.test.js` files beside the scripts.

Overview of the four Pega decision-rule to DMN skills: [references/pega-dmn-skills-overview.md](references/pega-dmn-skills-overview.md).

## Rules for adding a script

1. One skill needs it: put it in that skill's `scripts/`. Several skills, Studio or every pipeline need it: put it here.
2. Reference a script by its real path (`.claude/skills/<skill>/scripts/<file>`), never by a bare name.
3. Never print or store a secret; credentials come from the secret store or the environment.
4. Add a test beside it and keep the script runnable on its own (`--help` explains its options).
