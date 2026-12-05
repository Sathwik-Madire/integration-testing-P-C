# Devin CLI adapter (verified: false)

Argv: `-p --permission-mode accept-edits -- <style>\n\n<prompt>`.

Relied on: https://docs.devin.ai/cli/reference/commands (`-p/--print`, `--permission-mode` normal|accept-edits|smart|dangerous|autonomous, `--resume/-r <id>`, `--continue/-c`, `--respect-workspace-trust`, `devin -p -- <text>`) and https://docs.devin.ai/cli (binary `devin`; installers: `curl -fsSL https://cli.devin.ai/install.sh | bash`, `brew install --cask devin-cli`, Windows installer or `irm https://static.devin.ai/cli/setup.ps1 | iex`).

Not confirmed: a real run; any structured output for print mode (none documented, so `parseLine` reads nothing and success is exit 0); a session id in print output (so `supportsResume: false`); what `accept-edits` does with shell commands in print mode (assumed refused). Print mode fails in an untrusted folder; Studio does not pass `--respect-workspace-trust false`, so the person trusts the folder once in Devin. `dangerous`/`autonomous` are never used. Permission rules are left to agent-sync.
