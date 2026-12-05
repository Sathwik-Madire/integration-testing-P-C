# Kiro CLI adapter (verified: false)

Argv: `chat --no-interactive --output-format stream-json --sandbox --trust-tools=read_file,grep_search <style>\n\n<prompt>`.

Relied on: https://kiro.dev/docs/cli/headless/ and https://kiro.dev/docs/reference/cli-commands/ (`--no-interactive` needs a non-empty instruction; `--trust-tools=<ids>` with V3 example ids `read_file,grep_search`; `--output-format stream-json` for V2/V3; `--sandbox` exits if the sandbox cannot start; `--resume-id <ID>`; auth through the `KIRO_API_KEY` environment variable, set by the person, never stored by Studio; CI install `curl -fsSL https://cli.kiro.dev/install | bash`).

Not confirmed: a real run; the stream-json event shapes (not documented, so `parseLine` reads nothing and success is exit 0); the tool ids for writing files and running commands (so only reads are pre-approved and edits will be refused until agent-sync writes Kiro's tool settings); whether the sandbox starts on Windows; the install directory; CLI 2.x uses different tool names.
