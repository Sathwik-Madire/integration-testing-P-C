import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFindHelp } from '../find-help.js';
import { effectsOf } from '../../permissions.js';
import type { AgentAdapter, AgentCatalog, ModelChoice } from '../types.js';
import { codexProfile } from './profile.js';
import { parseLine } from './stream.js';

const BINARIES = ['codex'];

/**
 * The models Codex itself lists, from its own cache of the account's catalog, with the effort levels each one reports. Models marked hidden are left out.
 * Empty when the file is not there or not readable. Nothing is remembered: the file is read on every request, so a model Codex adds shows up at once.
 */
export function readCodexCatalog({ home, env }: { home: string; env: NodeJS.ProcessEnv }): AgentCatalog {
  try {
    const file = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'models_cache.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown; default_reasoning_level?: unknown; supported_reasoning_levels?: { effort?: unknown }[] }[] };
    const all: string[] = [];
    const models = (parsed.models ?? []).flatMap((m): ModelChoice[] => {
      if (typeof m.slug !== 'string' || m.visibility === 'hide') return [];
      const efforts = (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter((e): e is string => typeof e === 'string');
      for (const e of efforts) if (!all.includes(e)) all.push(e);
      return [{
        id: m.slug,
        label: typeof m.display_name === 'string' ? m.display_name : m.slug,
        ...(efforts.length > 0 ? { efforts } : {}),
        ...(typeof m.default_reasoning_level === 'string' ? { defaultEffort: m.default_reasoning_level } : {}),
      }];
    });
    return { models, efforts: all };
  } catch {
    return { models: [], efforts: [] };
  }
}

/**
 * What Codex is given for the permissions the person accepted in the chat (nothing otherwise: its sandbox has no network and no write access outside the
 * project folder). The effects come from the accepted classes in policy.json: `network` opens the network, `packageCaches` makes the folders where npm
 * and Maven keep what they download writable (the tools' defaults for this computer; npm's own setting when the person set one). Nothing else is opened.
 */
export function codexGrantArgs(granted: string[], env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string[] {
  const effects = effectsOf(granted);
  const args: string[] = [];
  if (effects.has('network')) args.push('-c', 'sandbox_workspace_write.network_access=true');
  if (effects.has('packageCaches')) {
    const npmCache = env.npm_config_cache || (platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'npm-cache') : path.join(home, '.npm'));
    const mavenRepo = path.join(home, '.m2');
    const roots = [npmCache, mavenRepo].map((p) => p.replaceAll('\\', '/'));
    args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
  }
  return args;
}

/**
 * A ChatGPT sign-in brings the account's own plugins and apps into a run as extra skills (video, image and pet makers among them). The build follows the skills in this
 * repository, so those are switched off; Codex's own four built-in skills stay. Tested: 76 skills listed with them, 68 without.
 */
export const ACCOUNT_PLUGINS_OFF = ['--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'apps', '--disable', 'plugin_sharing'];


export const codexAdapter: AgentAdapter = {
  id: 'codex',
  label: 'Codex CLI',
  verified: false,
  supportsResume: true,
  honoursGrants: true,
  slashCommands: false,
  endsWithResultEvent: false,
  skillsDir: '.agents/skills',
  supportsWsl: true,
  binaries: BINARIES,
  probeArgs: ['--version'],
  findHelp: buildFindHelp(BINARIES, { windows: ['If it was installed with npm, look in %APPDATA%\\npm, or run: npm root -g'], macos: ['If nothing is printed and it came from Homebrew, run: brew --prefix and look in its bin folder; otherwise run: npm root -g'], linux: ['If nothing is printed, run: npm root -g and look for the codex command in the folder next to it'] }),
  // `exec` is non-interactive. The sandbox is workspace-write (edits inside the folder only, never danger-full-access);
  // the deny rules live in Codex's own configuration, which the agent-sync tool writes. Codex has no system-prompt
  // option on `exec`, so the style leads the prompt. Options sit before `resume`, which has its own argument list.
  // `--image` takes a list, so the sandbox flag after it ends the list before the prompt. Pictures belong to the first message only: a resumed session already holds them.
  buildArgs: (ctx) => ['exec', '--json', ...ACCOUNT_PLUGINS_OFF, ...(ctx.model ? ['--model', ctx.model] : []), ...(ctx.effort ? ['-c', `model_reasoning_effort=${ctx.effort}`] : []), ...(ctx.profile?.args ?? []), ...(!ctx.sessionId && ctx.images && ctx.images.length > 0 ? ['--image', ...ctx.images] : []), ...(ctx.scratchFolder ? ['--skip-git-repo-check', '--sandbox', 'read-only'] : ['--sandbox', 'workspace-write']), ...codexGrantArgs(ctx.granted ?? [], process.env, os.homedir(), process.platform), ...(ctx.sessionId ? ['resume', ctx.sessionId] : []), `${ctx.style}\n\n${ctx.prompt}`],
  needsProjectFolderMade: true,
  catalog: async (where) => readCodexCatalog(where),
  prepareRun: codexProfile,
  // A helper started with the default `fork_turns` gets a copy of the whole conversation, which is the expensive part of a long build.
  toolHint: 'In Codex: read and search files with shell commands, create and edit files with apply_patch, and run commands with the shell. When you start a helper with spawn_agent, set fork_turns to "none" and put the task and the files it needs in the message.',
  setup: { install: ['Install the Codex CLI: npm install -g @openai/codex (or install the Codex app, which includes it).', 'Open a new terminal and run: codex --version. A version number means it is installed.'], signIn: ['Run: codex login', 'Finish the sign-in in the browser window it opens. You only do this once.'] },
  parseLine,
};
