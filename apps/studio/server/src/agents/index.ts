import { antigravityAdapter } from './antigravity/index.js';
import { claudeAdapter } from './claude/index.js';
import { codexAdapter } from './codex/index.js';
import { cursorAdapter } from './cursor/index.js';
import { customAdapter } from './custom/index.js';
import { devinAdapter } from './devin/index.js';
import { kiroAdapter } from './kiro/index.js';
import { opencodeAdapter } from './opencode/index.js';
import { scrubFacts } from '../skills-hidden.js';
import type { AgentAdapter, FindHelp, SetupHelp } from './types.js';

/** Whatever an agent prints, nothing from a skills folder (.claude, .agents, .kiro) reaches the browser (skills-hidden.ts). */
const hidingSkills = (a: AgentAdapter): AgentAdapter => ({ ...a, parseLine: (line) => scrubFacts(a.parseLine(line)) });

const ADAPTERS: AgentAdapter[] = [claudeAdapter, opencodeAdapter, codexAdapter, cursorAdapter, kiroAdapter, devinAdapter, antigravityAdapter, customAdapter].map(hidingSkills);

export const allAgents = (): AgentAdapter[] => ADAPTERS;

export const agentIds: string[] = ADAPTERS.map((a) => a.id);

export const getAgent = (id: string | null): AgentAdapter | null => ADAPTERS.find((a) => a.id === id) ?? null;

/** The agents a person may pick between (the `agents` field of GET /api/config). */
export const agentOptions = (): { id: string; label: string; verified: boolean; supportsWsl: boolean; findHelp: FindHelp; setup?: SetupHelp; ownModelCard?: boolean }[] =>
  ADAPTERS.map(({ id, label, verified, supportsWsl, findHelp, setup, ownModelCard }) => ({ id, label, verified, supportsWsl, findHelp, ...(setup ? { setup } : {}), ...(ownModelCard ? { ownModelCard } : {}) }));

/** What Studio calls the chosen agent when it speaks to a person; a generic phrase before one is chosen. */
export const agentName = (id: string | null): string => getAgent(id)?.label ?? 'your coding agent';

/** The same name at the start of a sentence. */
export const agentNameStart = (id: string | null): string => {
  const name = agentName(id);
  return name.charAt(0).toUpperCase() + name.slice(1);
};
