# Antigravity CLI adapter (verified: false)

Argv: `--output-format stream-json --sandbox [--conversation <id>] -p <style>\n\n<prompt>`. Binary `agy`.

Relied on: https://antigravity.google/docs/cli/headless (`-p/--print/--prompt`, `--output-format text|json|stream-json`, `--sandbox`, `--continue/-c`, `--conversation <id>`, `--dangerously-skip-permissions`, `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`, un-approvable tools are soft-denied and the run exits 0; events `init{conversation_id}`, `step_update{state, step_type, text_delta, tool_name}`, `result{result{status, response, conversation_id}}`).

Not confirmed: a real run; the `tool_info` shape (so tool input is `{}`); non-SUCCESS status names (anything but `SUCCESS` is an error); the reply is read from `result.response` because deltas would split into many messages. A GitHub issue (https://github.com/google-antigravity/antigravity-cli/issues/318) reports `agy -p` hanging when stdout is not a TTY in 1.0.6; Studio's idle watchdog ends a silent run. `--dangerously-skip-permissions` is not used, so file writes need allow rules from agent-sync. Install path is not documented. Official docs were summarised by a fetch tool, not read in full.
