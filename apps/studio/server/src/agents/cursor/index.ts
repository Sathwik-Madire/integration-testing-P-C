import { buildFindHelp } from '../find-help.js';
import type { AgentAdapter, AgentCatalog } from '../types.js';
import { parseLine } from './stream.js';

const BINARIES = ['cursor-agent', 'agent'];

/**
 * The models Cursor's CLI lists for `models`: one `id - Name` per line. Colour codes are removed, and only lines of that exact shape count, so a heading or a notice
 * is never taken for a model. From Cursor's documentation; not run on a computer without the Cursor CLI. Nothing listed gives an empty list.
 */
export function parseCursorModels(output: string): AgentCatalog {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, '');
  const seen = new Set<string>();
  const models = plain.split(/\r?\n/).flatMap((line) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9._:-]*)\s+-\s+(.+?)\s*(?:\(.*\))?$/.exec(line.trim());
    if (!m || seen.has(m[1])) return [];
    seen.add(m[1]);
    return [{ id: m[1], label: m[2] }];
  });
  return { models, efforts: [] };
}

export const cursorAdapter: AgentAdapter = {
  id: 'cursor',
  label: 'Cursor CLI',
  verified: false,
  supportsResume: true,
  slashCommands: false,
  endsWithResultEvent: true,
  skillsDir: '.agents/skills',
  supportsWsl: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  catalog: async ({ ask }) => parseCursorModels((await ask(['models'])) ?? ''),
  findHelp: buildFindHelp(BINARIES, { windows: ['If nothing is printed, look in %LOCALAPPDATA%\\cursor-agent, or run: npm root -g'], macos: ['If nothing is printed, look in ~/.local/bin'], linux: ['If nothing is printed, look in ~/.local/bin'] }),
  // `--model` is the documented model option (cursor.com/docs/cli/reference/parameters, read 2026-11-28; not run here). Cursor documents no effort option.
  // `--force` lets edits and commands run without a prompt (print mode cannot ask), so it travels with `--sandbox enabled`;
  // the deny rules live in the project's .cursor/cli.json, which the agent-sync tool writes. `--trust` skips the
  // workspace-trust prompt, which headless mode cannot show. The prompt is the last, single argument.
  buildArgs: (ctx) => [
    '-p', '--output-format', 'stream-json', '--sandbox', 'enabled', '--force', '--trust',
    ...(ctx.model ? ['--model', ctx.model] : []),
    ...(ctx.sessionId ? ['--resume', ctx.sessionId] : []),
    `${ctx.style}\n\n${ctx.prompt}`,
  ],
  parseLine,
};
