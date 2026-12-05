import fs from 'node:fs';
import path from 'node:path';
import type { AgentAdapter } from './agents/types.js';

export interface SkillsStatus {
  dir: string;
  count: number;
  expected: number;
  state: 'ready' | 'short' | 'missing';
}

const SOURCE = '.claude/skills';

/** Folders directly inside `dir` that hold a SKILL.md; 0 when `dir` does not exist. */
function countSkills(dir: string): number {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md'))).length;
  } catch {
    return 0;
  }
}

/** Reads how many skills the agent's own folder holds against `.claude/skills`. Read-only: it never creates or writes. */
export function skillsStatus(repoRoot: string, agent: AgentAdapter): SkillsStatus {
  const expected = countSkills(path.join(repoRoot, SOURCE));
  const folder = path.join(repoRoot, agent.skillsDir);
  const count = countSkills(folder);
  const state = !fs.existsSync(folder) ? 'missing' : count < expected ? 'short' : 'ready';
  return { dir: agent.skillsDir, count, expected, state };
}
