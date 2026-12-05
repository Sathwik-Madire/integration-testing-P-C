import { agentRunConfig } from '../../config.js';
import { buildFindHelp } from '../find-help.js';
import type { AgentAdapter, ModelChoice } from '../types.js';
import { parseLine } from './stream.js';

const BINARIES = ['agy'];

/** The models `agy models` lists: one `id<tab>name` per line; any other line (a notice, a sign-in message) is not a model. */
export function parseAntigravityModels(output: string): ModelChoice[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9._:-]*)\t+(.+?)\s*$/.exec(line);
    return m ? [{ id: m[1], label: m[2] }] : [];
  });
}

export const antigravityAdapter: AgentAdapter = {
  id: 'antigravity',
  label: 'Antigravity CLI',
  verified: false,
  supportsResume: true,
  slashCommands: false,
  endsWithResultEvent: true,
  skillsDir: '.agents/skills',
  supportsWsl: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  findHelp: buildFindHelp(BINARIES, { windows: ['If nothing is printed, reinstall from antigravity.google/docs, which adds agy to the PATH'], macos: ['If nothing is printed, look in ~/.local/bin'], linux: ['If nothing is printed, look in ~/.local/bin'] }),
  // `--sandbox` restricts terminal commands. Without `--dangerously-skip-permissions` a tool that needs approval is
  // refused and the run still exits 0; the allow rules live in agy's own settings, which the agent-sync tool writes.
  // The prompt is the value of `-p`, a single argument.
  // `--model` and `--effort` are in `agy --help` (checked with 1.5.14).
  buildArgs: (ctx) => ['--output-format', 'stream-json', '--sandbox', ...(ctx.model ? ['--model', ctx.model] : []), ...(ctx.effort ? ['--effort', ctx.effort] : []), ...(ctx.sessionId ? ['--conversation', ctx.sessionId] : []), '-p', `${ctx.style}\n\n${ctx.prompt}`],
  catalog: async ({ ask }) => {
    const [models, help] = await Promise.all([ask(agentRunConfig().antigravity.listModels), ask(['--help'])]);
    const levels = /--effort[^(\n]*\(([a-z|]+)\)/.exec(help ?? '')?.[1] ?? '';
    return { models: parseAntigravityModels(models ?? ''), efforts: levels.split('|').filter(Boolean) };
  },
  parseLine,
};
