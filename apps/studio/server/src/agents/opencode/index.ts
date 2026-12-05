import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFindHelp } from '../find-help.js';
import { agentRunConfig } from '../../config.js';
import { hiddenSkills } from '../run-profile.js';
import type { AgentAdapter, AgentCatalog, RunHost, RunProfile } from '../types.js';
import { configContent } from './policy.js';
import { parseLine } from './stream.js';

const BINARIES = ['opencode'];

/**
 * The models OpenCode lists for `opencode models`: one `provider/model` per line. Only lines of that exact shape count, so a notice or a heading is never taken for a model.
 * From OpenCode's documentation; not run on a computer without OpenCode. Nothing listed gives an empty list.
 */
/** The ending OpenCode gives the models it offers at no cost, from configuration/opencode-models.json (nothing counts as free when the file cannot be read). */
function freeModelPattern(): RegExp | null {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..', 'configuration', 'opencode-models.json');
    const source = (JSON.parse(fs.readFileSync(file, 'utf-8')) as { freeModelPattern?: unknown }).freeModelPattern;
    return typeof source === 'string' && source !== '' ? new RegExp(source) : null;
  } catch {
    return null;
  }
}

export function parseOpencodeModels(output: string): AgentCatalog {
  const ids = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._:/-]+$/.test(l));
  const free = freeModelPattern();
  const models = [...new Set(ids)].map((id) => ({ id, label: id, ...(free?.test(id) ? { free: true } : {}) }));
  // The free models come first; each group keeps the order OpenCode listed them in.
  return { models: [...models.filter((m) => m.free), ...models.filter((m) => !m.free)], efforts: [] };
}

/**
 * With isolation on, OpenCode is told not to read the person's Claude Code files (the project's skills reach it through `.agents/skills`) and not to offer
 * other engines' skills. OpenCode compacts a full conversation on its own and documents no size to set, so nothing is passed for that.
 */
export function opencodeProfile(host: RunHost): RunProfile {
  const config = agentRunConfig();
  if (!(host.isolation ?? config.isolation)) return { args: [], env: {} };
  return { args: [], env: { ...config.opencode.isolationEnv }, hiddenSkills: hiddenSkills(host.repoRoot, host.engines, config) };
}

export const opencodeAdapter: AgentAdapter = {
  id: 'opencode',
  label: 'OpenCode',
  verified: true,
  supportsResume: true,
  honoursGrants: true,
  slashCommands: false,
  endsWithResultEvent: false,
  // OpenCode discovers `.agents/skills` (its documentation), the generated copy that also holds a skill for each build command.
  skillsDir: '.agents/skills',
  supportsWsl: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  findHelp: buildFindHelp(BINARIES, { windows: ['If it was installed with npm, look in %APPDATA%\\npm. If it runs inside WSL, choose WSL and give the path from: wsl.exe command -v opencode'], macos: ['If nothing is printed, look in ~/.opencode/bin or run: npm root -g'], linux: ['If nothing is printed, look in ~/.opencode/bin or run: npm root -g'] }),
  // OpenCode has no system-prompt option, so the style leads the prompt. `--auto` approves whatever the deny rules
  // in the inline configuration do not refuse.
  buildArgs: (ctx) => ['run', '--format', 'json', '--auto', ...(ctx.model ? ['-m', ctx.model] : []), ...(ctx.sessionId ? ['-s', ctx.sessionId] : []), `${ctx.style}\n\n${ctx.prompt}`],
  catalog: async ({ ask }) => parseOpencodeModels((await ask(['models'])) ?? ''),
  parseLine,
  prepareRun: (host) => opencodeProfile(host),
  launchEnv: (ctx) => ({ ...ctx.profile?.env, OPENCODE_CONFIG_CONTENT: configContent(undefined, ctx.granted ?? [], ctx.profile?.hiddenSkills) }),
};
