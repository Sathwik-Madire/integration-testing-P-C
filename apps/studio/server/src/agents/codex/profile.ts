import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentRunConfig, type AgentRunConfig } from '../../config.js';
import { hiddenSkills, projectSkillNames, readJson, readText, text } from '../run-profile.js';
import type { RunHost, RunProfile, AgentRunContext } from '../types.js';

// How one Codex run is started so it costs less (docs/token-reduction-plan.md, R1 and R3), with `-c` overrides of its own configuration for this run
// only. The person's config.toml stays loaded: it holds their sign-in choices, the sandbox mode and the project trust that the project's rules and
// hooks depend on (so `--ignore-user-config` is never used). Nothing here touches the sandbox, the rules or the permission grants.

/** The settings written before the first `[table]` of a config.toml: enough to read the few plain values needed here. */
function topLevel(toml: string, key: string): string | undefined {
  const head = toml.split(/^\s*\[/m)[0];
  return new RegExp(`^${key}\\s*=\\s*["']?([^"'#\\r\\n]+)`, 'm').exec(head)?.[1].trim();
}

/** The tool servers the person set up, by name; only plain names, which can be written into an override. */
const mcpServers = (toml: string): string[] => [...toml.matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)].map((m) => m[1]);

/** The names of the skills in a folder of the person's own, a few levels deep; the CLI's own `.system` folder is switched off as a whole. */
function skillNamesIn(folder: string, depth = 0): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.name.startsWith('.')) return [];
    const full = path.join(folder, e.name);
    if (e.name === 'SKILL.md') {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readText(full))?.[1] ?? '';
      const name = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(front)?.[1] ?? path.basename(folder);
      return [name];
    }
    return depth < 4 && (e.isDirectory() || e.isSymbolicLink()) ? skillNamesIn(full, depth + 1) : [];
  });
}

/** The context window of the model this run uses: the person's own setting, else the CLI's own model list; undefined when neither says. */
function windowOf(codexHome: string, toml: string, model: string | undefined): number | undefined {
  const own = Number(topLevel(toml, 'model_context_window'));
  if (own > 0) return own;
  const list = readJson(path.join(codexHome, 'models_cache.json')).models;
  const found = Array.isArray(list) ? (list as { slug?: unknown; context_window?: unknown }[]).find((m) => m.slug === model) : undefined;
  return typeof found?.context_window === 'number' ? found.context_window : undefined;
}

/** `skills.config=[...]`, cut to a length a command line can carry. */
function skillsOff(skills: string[], maxChars: number): string[] {
  const entries: string[] = [];
  let length = 0;
  for (const name of skills) {
    const entry = `{name=${JSON.stringify(name)},enabled=false}`;
    if ((length += entry.length + 1) > maxChars) break;
    entries.push(entry);
  }
  return entries.length > 0 ? [`skills.config=[${entries.join(',')}]`] : [];
}

export function codexProfile(host: RunHost, ctx: AgentRunContext, shared: AgentRunConfig = agentRunConfig()): RunProfile {
  const config = shared.codex;
  const home = host.home ?? os.homedir();
  const codexHome = text(host.env.CODEX_HOME) ?? path.join(home, '.codex');
  // Inside WSL the agent reads another computer's files: nothing is taken from this one.
  const toml = host.wsl ? '' : readText(path.join(codexHome, 'config.toml'));
  const overrides: string[] = [];

  const compact = host.autoCompactTokens ?? shared.autoCompactTokens;
  if (compact > 0 && !host.wsl) {
    const window = windowOf(codexHome, toml, ctx.model ?? topLevel(toml, 'model'));
    const own = Number(topLevel(toml, 'model_auto_compact_token_limit'));
    // Codex compacts on its own below its window; a size at or above the window would only get in the way of that.
    if (window !== undefined && compact < window && !(own > 0 && own <= compact)) overrides.push(`model_auto_compact_token_limit=${compact}`);
  }

  if (host.isolation ?? shared.isolation) {
    overrides.push(...config.featuresOff.map((feature) => `features.${feature}=false`));
    if (!config.bundledSkills) overrides.push('skills.bundled.enabled=false');
    const project = new Set(projectSkillNames(host.repoRoot));
    const folders = [...config.personalSkillFolders.inCodexHome.map((f) => path.join(codexHome, f)), ...config.personalSkillFolders.inHome.map((f) => path.join(home, f))];
    const mine = host.wsl ? [] : folders.flatMap((folder) => skillNamesIn(folder)).filter((name) => !project.has(name));
    // Other engines' skills come first: when the list has to be cut, those are the ones sure to be unneeded.
    overrides.push(...skillsOff([...new Set([...hiddenSkills(host.repoRoot, host.engines, shared), ...mine.sort()])], config.maxSkillListChars));
    overrides.push(...mcpServers(toml).map((name) => `mcp_servers.${name}.enabled=false`));
  }

  return { args: overrides.flatMap((o) => ['-c', o]), env: {} };
}
