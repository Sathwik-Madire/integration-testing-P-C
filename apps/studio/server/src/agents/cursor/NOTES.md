# Cursor CLI adapter (verified: false)

Argv: `-p --output-format stream-json --sandbox enabled --force --trust [--resume <chatId>] <prompt>`. Binary `cursor-agent` (docs examples call it `agent`).

Relied on: https://cursor.com/docs/cli/reference/parameters (`-p`, `--output-format`, `-f/--force` = allow commands unless explicitly denied, `--resume [chatId]`, `--sandbox enabled|disabled`, `--trust` headless only) and https://cursor.com/docs/cli/reference/output-format (events `system/init`, `assistant`, `tool_call` started/completed with `<name>ToolCall` or `function`, `result{is_error}`; every event carries `session_id`).

Not confirmed: a real run; `--force` is the only way to apply edits in print mode as far as the docs say, so it is passed together with `--sandbox enabled`; deny rules go in `.cursor/cli.json` (agent-sync). Reported hangs when stdout is piped are not reproduced here (Studio's idle watchdog ends a silent run). Tool names other than read/write are guessed (`shell`, `edit`, `glob`, `grep`, `ls`) and fall back to the key minus `ToolCall`. Install path `%LOCALAPPDATA%\cursor-agent` and `~/.local/bin` are not documented.
