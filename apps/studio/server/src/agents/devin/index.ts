import { buildFindHelp } from '../find-help.js';
import type { AgentAdapter } from '../types.js';

const BINARIES = ['devin'];

export const devinAdapter: AgentAdapter = {
  id: 'devin',
  label: 'Devin CLI',
  verified: false,
  // `--resume <id>` exists, but print mode has no documented output that carries a session id.
  supportsResume: false,
  slashCommands: false,
  endsWithResultEvent: false,
  skillsDir: '.agents/skills',
  supportsWsl: true,
  silentUntilExit: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  findHelp: buildFindHelp(BINARIES, { windows: ['If nothing is printed, reinstall with the Windows installer from docs.devin.ai/cli, which adds devin to the PATH'], macos: ['If it came from Homebrew, run: brew --prefix and look in its bin folder'], linux: ['If nothing is printed, reinstall with: curl -fsSL https://cli.devin.ai/install.sh | bash, which adds devin to the PATH'] }),
  // Print mode cannot ask, so `accept-edits` lets file edits through and refuses the rest; the permission rules live in
  // Devin's own configuration, which the agent-sync tool writes. Print mode also fails in a folder Devin does not
  // trust yet, and Studio does not override that: open the folder once in Devin and trust it. `--` ends the options so
  // the prompt stays one argument.
  // `--model` is in `devin --help` (checked with 3000.11.238). Devin has no effort option.
  buildArgs: (ctx) => ['-p', '--permission-mode', 'accept-edits', ...(ctx.model ? ['--model', ctx.model] : []), '--', `${ctx.style}\n\n${ctx.prompt}`],
  // Print mode documents no structured output, so nothing is read from it; the run's outcome is the exit code.
  parseLine: () => [],
};
