import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentRunConfig, type AgentRunConfig } from '../../config.js';
import { hiddenSkills, isRecord, readJson, text, type Json } from '../run-profile.js';
import type { AgentRunContext, RunHost, RunProfile } from '../types.js';

// How one Claude Code run is started so it costs less (docs/token-reduction-plan.md, R1 to R3): it compacts a long conversation, starts no forked
// helper and does not load the person's own Claude Code setup. The values are in configuration/agent-run.json. Nothing here removes the command
// guard, a permission rule or a gate: the run's settings file is the guard's own file with a few keys added.

/** Whether the person's settings really hold something under `a.b`: an empty object, list or text does not count. */
function holds(settings: Json, dotted: string): boolean {
  const value = dotted.split('.').reduce<unknown>((at, key) => (isRecord(at) ? at[key] : undefined), settings);
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.values(value).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined));
  return value !== undefined && value !== null && value !== false && value !== '';
}

/** The person's own preferences that are not about tools or skills, each only when its value is the kind Claude Code accepts: one bad value would make it ignore the whole file, guard included. */
function carriedOver(settings: Json, config: AgentRunConfig['claude']): Json {
  return Object.fromEntries(
    Object.entries(config.carryOverUserSettings).flatMap(([key, kind]) => {
      const value = settings[key];
      const fits = kind === 'text' ? text(value) !== undefined : Number.isInteger(value) && (value as number) > 0;
      return fits ? [[key, value]] : [];
    }),
  );
}

/** Writes the run's settings file through a temporary file; undefined when it could not be written, so the run keeps the guard's own file. */
function writeSettings(file: string, body: Json): string | undefined {
  const content = JSON.stringify(body, null, 2) + '\n';
  try {
    // Another run of the same engines may be reading it: an unchanged file is left alone.
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === content) return file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, file);
    return file;
  } catch {
    return undefined;
  }
}

export function claudeProfile(guardSettings: string, host: RunHost, _ctx: AgentRunContext, shared: AgentRunConfig = agentRunConfig()): RunProfile {
  const config = shared.claude;
  const compact = host.autoCompactTokens ?? shared.autoCompactTokens;
  const profile: RunProfile = {
    args: [],
    env: {
      ...(compact > 0 ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compact) } : {}),
      ...(config.forkSubagents ? {} : { CLAUDE_CODE_FORK_SUBAGENT: '0' }),
    },
  };
  if (!(host.isolation ?? shared.isolation)) return profile;

  const folder = text(host.env.CLAUDE_CONFIG_DIR) ?? path.join(host.home ?? os.homedir(), '.claude');
  const mine = readJson(path.join(folder, 'settings.json'));
  // Sign-in, provider, network and the person's own safety rules live there too: when any is set, their settings stay loaded.
  const keepMine = config.keepUserSettingsWhen.some((key) => holds(mine, key));

  profile.args = [
    ...(keepMine ? [] : ['--setting-sources', config.settingSources]),
    ...(config.strictMcp ? ['--strict-mcp-config'] : []),
    // One comma-separated word: the flag reads every following word as a tool name.
    '--tools', config.tools.join(','),
  ];
  if (!config.autoMemory) profile.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';

  // Without their settings loaded, their own default model and effort would be lost, so both are always named.
  if (!keepMine) {
    const model = host.model ?? text(host.env.ANTHROPIC_MODEL) ?? text(mine.model) ?? config.defaultModel;
    const perModel = isRecord(mine.modelSettings) && isRecord(mine.modelSettings[model]) ? (mine.modelSettings[model] as Json).effortLevel : undefined;
    const effort = host.effort ?? [host.env.CLAUDE_CODE_EFFORT_LEVEL, perModel, mine.effortLevel].map(text).find((e) => e !== undefined && config.effortLevels.includes(e)) ?? config.defaultEffort;
    profile.model = model;
    profile.effort = effort;
  }

  const hidden = hiddenSkills(host.repoRoot, host.engines, shared);
  const guard = readJson(guardSettings);
  // Without the guard's own keys the file is not written at all. They come last, so nothing replaces them.
  if (guard.hooks !== undefined) {
    const name = host.engines.join('+').replace(/[^A-Za-z0-9+_-]/g, '') || 'run';
    profile.settingsFile = writeSettings(path.join(host.studioDir, 'claude-run', `settings-${name}.json`), {
      ...(keepMine ? {} : carriedOver(mine, config)),
      ...(config.disableBundledSkills ? { disableBundledSkills: true } : {}),
      ...(hidden.length > 0 ? { skillOverrides: Object.fromEntries(hidden.map((s) => [s, 'off'])) } : {}),
      ...guard,
    });
  }
  return profile;
}
