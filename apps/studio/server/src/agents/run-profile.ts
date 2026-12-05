import fs from 'node:fs';
import path from 'node:path';
import { agentRunConfig, type AgentRunConfig } from '../config.js';

// What every adapter's `prepareRun` shares: reading small files that may be missing, and which project skills a run does not need.

export type Json = Record<string, unknown>;
export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

export function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
}

export function readJson(file: string): Json {
  try {
    const parsed: unknown = JSON.parse(readText(file));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const names = (folder: string, keep: (entry: fs.Dirent) => string | null): string[] => {
  try {
    return fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => keep(e) ?? []);
  } catch {
    return [];
  }
};

/** Every skill and command of the repository, by name. */
export function projectSkillNames(repoRoot: string): string[] {
  const claude = path.join(repoRoot, '.claude');
  return [...new Set([
    ...names(path.join(claude, 'skills'), (e) => (e.isDirectory() ? e.name : null)),
    ...names(path.join(claude, 'commands'), (e) => (e.name.endsWith('.md') ? e.name.slice(0, -3) : null)),
  ])];
}

/** `temporal-*` names every skill that starts that way; anything else names one skill. */
const matches = (pattern: string, name: string): boolean => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

/** Every string anywhere in a value: the skills a manifest block names, however it nests them. */
const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : isRecord(value) ? Object.values(value).flatMap(strings) : [];

/** The repository's skills and commands that belong only to engines this run does not build on. */
export function hiddenSkills(repoRoot: string, engines: string[], config: AgentRunConfig = agentRunConfig()): string[] {
  const manifest = readJson(path.join(repoRoot, '.claude', 'skill-manifest.json')).engines;
  const used = new Set(engines.flatMap((id) => strings(isRecord(manifest) ? manifest[id] : undefined)));
  const patterns = (inUse: boolean) => config.otherEngineSkills.filter((family) => family.usedBy.some((id) => engines.includes(id)) === inUse).flatMap((family) => family.skills);
  const unused = patterns(false);
  // A skill two families name stays when either of them is in use.
  const wanted = patterns(true);
  return projectSkillNames(repoRoot).filter((name) => unused.some((p) => matches(p, name)) && !wanted.some((p) => matches(p, name)) && !used.has(name)).sort();
}
