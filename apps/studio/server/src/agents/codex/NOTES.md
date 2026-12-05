# Codex CLI adapter (verified: false)

Argv: `exec --json --sandbox workspace-write [resume <id>] <style>\n\n<prompt>`.

Relied on (https://learn.chatgpt.com/docs/non-interactive-mode, formerly developers.openai.com/codex/noninteractive):
- `exec`, `--json` (JSONL on stdout), `--sandbox workspace-write` (default is read-only), `exec resume <SESSION_ID>`.
- Events `thread.started{thread_id}`, `turn.started`, `turn.completed{usage}`, `turn.failed`, `item.*`, `error`; command example `item.started` with `command_execution`.
- Item shapes (agent_message.text, file_change.changes[].path, turn.failed.error.message) come from a community cheatsheet, https://littlebearapps.com/help/untether/exec-json-cheatsheet, not official docs.

Not confirmed: a real run; the exact `turn.failed` / `error` shapes (a forked-commit sample uses `item_type` instead of `item.type`); whether `--json --sandbox` placed before `resume` is accepted; any general approval-policy flag (docs only list `--approve-for-me`; `--full-auto` is gone), so none is passed; `exec` assumed not to prompt. Deny rules belong in Codex's own config (`$CODEX_HOME/config.toml` / `.rules`), written by agent-sync.

## Permissions (checked with codex-cli 0.169.0 on Windows)

`codex exec --json --sandbox workspace-write 'Run exactly: npm view react version'` with no extra flags starts the command
(`powershell.exe -Command '...'`) and never reports its completion: the network is closed, the agent says it produced no output.
With `-c sandbox_workspace_write.network_access=true` the call reaches the registry but npm fails with EPERM writing its cache; with the
cache folder added through `-c sandbox_workspace_write.writable_roots=[...]` it prints `19.3.1`. So a grant is both flags, and only after
the person accepted the class in the chat (`codexGrantArgs` in `index.ts`). Studio asks when an install or network command was started and did not report success.
