import path from 'node:path';
import { buildFindHelp } from '../find-help.js';
import type { AgentAdapter, AgentCatalog, AgentRunContext, ModelChoice } from '../types.js';
import { claudeRules, grantedPrefixes, withheldPrefixes } from '../../permissions.js';
import { claudeProfile } from './profile.js';
import { parseStreamLine } from './stream.js';

const BINARIES = ['claude'];

/** A list flag followed by its rules, or nothing when there are none: the CLI would otherwise read the flags after an empty list as rules. */
const listFlag = (flag: string, rules: string[]): string[] => (rules.length > 0 ? [flag, ...rules] : []);

/** The request that makes Claude Code print the model list its own picker shows (the SDK's `initialize`); answered at once, without asking the model. */
export const CLAUDE_INIT_REQUEST = JSON.stringify({ type: 'control_request', request_id: 'orkest-models', request: { subtype: 'initialize' } }) + '\n';
export const CLAUDE_INIT_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];

/**
 * The models Claude Code lists in its own picker (`/model`): name, one-line description and the effort levels each accepts, read from the answer to
 * the `initialize` request. Nothing there gives an empty list, never a guess.
 */
export function parseClaudeInitialize(output: string): AgentCatalog {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('"control_response"')) continue;
    try {
      const list = (JSON.parse(line) as { response?: { response?: { models?: unknown } } }).response?.response?.models;
      if (!Array.isArray(list)) continue;
      const all: string[] = [];
      const models = list.flatMap((m: { value?: unknown; resolvedModel?: unknown; displayName?: unknown; description?: unknown; supportsEffort?: unknown; supportedEffortLevels?: unknown }): ModelChoice[] => {
        if (typeof m.value !== 'string' || m.value === '') return [];
        const efforts = m.supportsEffort === true && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((e): e is string => typeof e === 'string') : [];
        for (const e of efforts) if (!all.includes(e)) all.push(e);
        return [{ id: m.value, label: typeof m.displayName === 'string' && m.displayName !== '' ? m.displayName : labelOfModelId(m.value), ...(typeof m.description === 'string' && m.description !== '' ? { description: m.description } : {}), ...(typeof m.resolvedModel === 'string' && m.resolvedModel !== m.value ? { resolved: m.resolvedModel } : {}), efforts }];
      });
      return { models, efforts: all };
    } catch {
      // not the line that holds the answer
    }
  }
  return { models: [], efforts: [] };
}

/** A readable name for a model id the CLI lists: the id with a capital, and a context size written out (sonnet[1m] -> Sonnet, 1M context). */
export function labelOfModelId(id: string): string {
  const size = /^(.*)\[(\w+)\]$/.exec(id);
  const base = size ? size[1] : id;
  return `${base.charAt(0).toUpperCase()}${base.slice(1)}${size ? `, ${size[2].toUpperCase()} context` : ''}`;
}

/**
 * The models Claude Code itself lists for its `/model` command: "Available: a, b, or c, or a full model ID." (and "Current model: `Name`"). Printed by
 * `claude -p /model`, which answers at once without asking the model. Nothing listed gives an empty list, never a guess.
 */
export function parseClaudeModelCommand(output: string): { models: ModelChoice[]; current?: string } {
  const list = /Available:\s*([^\n]+)/i.exec(output)?.[1] ?? '';
  const ids = list.split(',').map((x) => x.trim().replace(/\.$/, '')).filter((x) => /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]*$/.test(x));
  const current = /Current model:\s*`([^`]+)`/i.exec(output)?.[1]?.trim();
  return { models: [...new Set(ids)].map((id) => ({ id, label: labelOfModelId(id) })), ...(current ? { current } : {}) };
}

/**
 * The models and effort levels Claude Code lists in its own `--help`: the aliases in "(e.g. 'a', 'b', or 'c')" after the --model option, and the
 * levels in "(low, medium, ...)" after the --effort option. A help that no longer says so gives an empty list, never a guess.
 */
export function parseClaudeHelp(help: string): AgentCatalog {
  const text = help.replace(/\s+/g, ' ');
  const aliases = /--model <[^>]+>[^]*?\(e\.g\.?,?\s*([^)]*)\)/i.exec(text)?.[1] ?? '';
  const models = [...aliases.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]).map((id) => ({ id, label: `${id.charAt(0).toUpperCase()}${id.slice(1)} (latest)` }));
  const levels = /--effort <[^>]+>[^(]*\(([^)]*)\)/i.exec(text)?.[1] ?? '';
  const efforts = levels.split(',').map((l) => l.trim().toLowerCase()).filter((l) => /^[a-z]{3,12}$/.test(l));
  return { models, efforts };
}

/** Gives every run the command guard, whichever engine it builds on. See guard.ts. */
export const GUARD_SETTINGS = path.resolve(import.meta.dirname, '..', '..', '..', 'guard-settings.json');

/** Prompts longer than this are sent on stdin (`-p` without an inline prompt) to stay well under Windows' 32 KB command-line limit. */
const PROMPT_ARG_LIMIT = 4000;

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  label: 'Claude Code',
  verified: true,
  supportsResume: true,
  honoursToolRules: true,
  honoursGrants: true,
  slashCommands: true,
  endsWithResultEvent: true,
  skillsDir: '.claude/skills',
  supportsWsl: false,
  binaries: BINARIES,
  probeArgs: ['--version'],
  // Studio's real runs used the 2.x line; 2.1.302 is the build checked on 2026-10-25 (see docs/portability.md).
  minVersion: '2.0.0',
  findHelp: buildFindHelp(BINARIES, { windows: ['If nothing is printed, look in %USERPROFILE%\\.local\\bin or %APPDATA%\\npm.'], macos: ['If nothing is printed, look in ~/.local/bin or run: npm root -g'], linux: ['If nothing is printed, look in ~/.local/bin or run: npm root -g'] }),
  buildArgs: (ctx: AgentRunContext) => [
    ...(ctx.prompt.length > PROMPT_ARG_LIMIT ? ['-p'] : ['-p', ctx.prompt]),
    '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'dontAsk',
    // The run's own file holds the guard's file plus a few keys (see profile.ts); without one the guard's file is used as it is.
    '--settings', ctx.profile?.settingsFile ?? GUARD_SETTINGS,
    // What the person accepted in the chat is added; everything else that needs a decision is refused outright (a refusal rule beats an allow rule).
    // A list flag with no rules after it would take the next flags as rules (the CLI reads every word up to the next flag it knows as one), so an empty list leaves the flag out.
    ...listFlag('--allowedTools', [...ctx.allowedTools, ...claudeRules(grantedPrefixes(ctx.granted ?? []))]),
    ...listFlag('--disallowedTools', claudeRules(withheldPrefixes(ctx.granted ?? []))),
    '--append-system-prompt', ctx.style,
    ...(ctx.profile?.args ?? []),
    ...((ctx.model ?? ctx.profile?.model) ? ['--model', (ctx.model ?? ctx.profile?.model) as string] : []),
    ...((ctx.effort ?? ctx.profile?.effort) ? ['--effort', (ctx.effort ?? ctx.profile?.effort) as string] : []),
    // Documented print-mode flag: ends the run after this many agentic turns.
    ...(ctx.maxTurns ? ['--max-turns', String(ctx.maxTurns)] : []),
    // Changing into a folder is only possible when the tool is allowed to see it.
    ...ctx.extraDirs.flatMap((dir) => ['--add-dir', dir]),
    ...(ctx.sessionId ? ['--resume', ctx.sessionId] : []),
  ],
  buildInput: (ctx: AgentRunContext) => (ctx.prompt.length > PROMPT_ARG_LIMIT ? ctx.prompt : undefined),
  // Claude Code names the aliases it accepts and the effort levels in its own help, so both are read from there.
  // The models come from `/model` (what the person sees in Claude Code), the effort levels from `--help`; an older CLI that cannot answer `/model` falls back to the aliases in `--help`.
  catalog: async ({ ask }) => {
    const [helpText, pickerText, modelText] = await Promise.all([ask(['--help']), ask(CLAUDE_INIT_ARGS, CLAUDE_INIT_REQUEST), ask(['-p', '/model', '--no-session-persistence'])]);
    const help = parseClaudeHelp(helpText ?? '');
    const picker = parseClaudeInitialize(pickerText ?? '');
    const listed = parseClaudeModelCommand(modelText ?? '');
    const models = picker.models.length > 0 ? picker.models : listed.models.length > 0 ? listed.models : help.models;
    return { models, efforts: picker.efforts.length > 0 ? picker.efforts : help.efforts, ...(listed.current ? { current: listed.current } : {}) };
  },
  setup: { install: ['Install Claude Code by following its official installation guide for your system.', 'Open a new terminal and run: claude --version. A version number means it is installed.'], signIn: ['Run: claude', 'Sign in when it asks, then close it. You only do this once.'] },
  // Signatures of Claude Code's own messages when a stored session cannot be resumed (checked: `--resume requires a valid session ID...` and `No conversation found with session ID`).
  resumeFailed: (stderr) => /--resume requires a valid session|No conversation found with session ID/i.test(stderr),
  parseLine: parseStreamLine,
  prepareRun: (host, ctx) => claudeProfile(GUARD_SETTINGS, host, ctx),
  // The brickwright and plumbline subagents (.claude/agents) may not start subagents of their own.
  // A helper working in the background holds back the CLI's result until it is done, but only for ten minutes after the answer: then the CLI stops it
  // (checked with 2.1.327). 0 removes that limit; Studio's run time limit and Stop still end a helper that never finishes.
  launchEnv: (ctx) => ({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0', ...ctx.profile?.env }),
};
