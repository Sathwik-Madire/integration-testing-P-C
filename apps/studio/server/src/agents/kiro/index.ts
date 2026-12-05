import { buildFindHelp } from '../find-help.js';
import type { AgentAdapter } from '../types.js';

const BINARIES = ['kiro-cli'];

export const kiroAdapter: AgentAdapter = {
  id: 'kiro',
  label: 'Kiro CLI',
  verified: false,
  // `--resume-id` exists, but the stream's session id is not documented, so Studio has nothing to resume with.
  supportsResume: false,
  slashCommands: false,
  endsWithResultEvent: false,
  skillsDir: '.kiro/skills',
  supportsWsl: true,
  silentUntilExit: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  findHelp: buildFindHelp(BINARIES, { windows: ['If nothing is printed, run: Get-ChildItem $env:LOCALAPPDATA -Recurse -Filter kiro-cli.exe -ErrorAction SilentlyContinue'], macos: ['If nothing is printed, look in ~/.local/bin (the install script is: curl -fsSL https://cli.kiro.dev/install | bash)'], linux: ['If nothing is printed, look in ~/.local/bin (the install script is: curl -fsSL https://cli.kiro.dev/install | bash)'] }),
  // Headless runs sign in with KIRO_API_KEY, which the person sets in their own environment; Studio never stores it.
  // `--sandbox` makes the run exit if the command sandbox cannot start. Only the read tools are pre-approved, using the
  // documented example ids; anything else is refused until the agent-sync tool writes Kiro's own tool settings.
  // `--model` is documented for `kiro-cli chat` (kiro.dev/docs/reference/cli-commands, read 2026-11-28; not run here).
  buildArgs: (ctx) => ['chat', '--no-interactive', '--output-format', 'stream-json', '--sandbox', '--trust-tools=read_file,grep_search', ...(ctx.model ? ['--model', ctx.model] : []), `${ctx.style}\n\n${ctx.prompt}`],
  // The event shapes of `--output-format stream-json` are not documented, so nothing is read from it; the run's
  // outcome is the exit code.
  parseLine: () => [],
};
