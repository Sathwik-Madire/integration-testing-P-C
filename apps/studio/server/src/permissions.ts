import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POLICY, type Policy } from './guard.js';

/**
 * What an agent may only do after the person says yes in the chat. The classes (what they are called, how they are explained, which commands
 * belong to them) are data in agents/policy.json (`permissionClasses`); nothing here names a command. Every class is refused until it is decided.
 */
export interface PermissionClass {
  id: string;
  title: string;
  explanation: string;
  /** False when Studio cannot grant it from the chat (a folder outside the project): it is never offered as a question. */
  offer: boolean;
  /** What accepting opens in an agent's own launch: `network`, `packageCaches`. */
  effects: string[];
  /** Command prefixes, words separated by one space (`npm install`). */
  prefixes: string[];
  /** Words a final message may use when it talks about this class, for an agent whose events say nothing structured. */
  mentions: string[];
  /** True when a command aimed at this computer (localhost) never counts. */
  localExempt?: boolean;
}

export type PermissionStatus = 'pending' | 'allowed' | 'declined';

export const classesOf = (policy: Policy = POLICY): PermissionClass[] => Object.values((policy.permissionClasses ?? {}) as Record<string, PermissionClass>);
export const classById = (id: string, policy: Policy = POLICY): PermissionClass | null => classesOf(policy).find((c) => c.id === id) ?? null;

// ---------------------------------------------------------------- reading a command (the prefix is all that ever leaves)

/** Splits a command line into words, keeping a quoted part together (without its quotes). */
export function words(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  let has = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || current !== '') out.push(current);
      current = '';
      has = false;
    } else current += ch;
  }
  if (has || current !== '') out.push(current);
  return out;
}

const programOf = (token: string): string => {
  const base = token.replace(/\\/g, '/').split('/').pop() ?? token;
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, '').toLowerCase();
};

const COMMAND_FLAGS = new Set(['-c', '-lc', '-command', '-/c', '/c', '/k', '-cl']);

/** The command inside a shell wrapper (`powershell.exe -Command '<command>'`, `bash -lc "<command>"`), or the line itself when there is none. */
export function innerCommand(line: string, policy: Policy = POLICY): string {
  const tokens = words(line.trim());
  const shells = new Set([...(policy.shellWrappers?.names ?? []), ...policy.shells]);
  if (tokens.length < 3 || !shells.has(programOf(tokens[0]))) return line;
  const at = tokens.findIndex((t, i) => i > 0 && COMMAND_FLAGS.has(t.toLowerCase()));
  if (at < 0) return line;
  return innerCommand(tokens.slice(at + 1).join(' '), policy);
}

/** One word of the class's prefix against the command's: case does not matter. */
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function matches(prefix: string[], program: string, args: string[]): boolean {
  if (!same(prefix[0], program)) return false;
  const rest = prefix.slice(1);
  if (rest.length === 0) return true;
  // A prefix that is one flag (gradle --refresh-dependencies) matches anywhere; a goal such as mvn dependency:get may follow other goals.
  if (rest.length === 1 && rest[0].startsWith('-')) return args.some((a) => same(a, rest[0]));
  if (rest.length === 1 && rest[0].includes(':')) return args.some((a) => same(a, rest[0]));
  // Otherwise the words follow the program, after any flags the person's command puts first (npm --prefix x install).
  const flagsInPrefix = rest.some((r) => r.startsWith('-'));
  const tail = flagsInPrefix ? args : args.filter((_, i) => !(args[i].startsWith('-') && args.slice(0, i + 1).every((a) => a.startsWith('-'))));
  return rest.every((r, i) => tail[i] !== undefined && same(tail[i], r));
}

export interface Classified {
  classId: string;
  /** The matched prefix only (`npm install`): never an argument, a path or what the command printed. */
  prefix: string;
}

/**
 * Which class a command belongs to, or null. A shell wrapper is looked through; a chain (`cd x && npm install`) is read part by part.
 * Only the matched prefix is returned, so nothing of the command's arguments leaves.
 */
export function classify(command: string, policy: Policy = POLICY): Classified | null {
  const locals = policy.localHosts.map((h) => h.toLowerCase());
  const parts = innerCommand(command, policy).split(/&&|\|\||;|\||\r?\n/);
  for (const part of parts) {
    const tokens = words(part.trim());
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (tokens.length === 0) continue;
    const program = programOf(tokens[0]);
    const args = tokens.slice(1);
    for (const cls of classesOf(policy)) {
      for (const prefix of cls.prefixes) {
        if (!matches(prefix.split(/\s+/), program, args)) continue;
        if (cls.localExempt && locals.some((h) => part.toLowerCase().includes(h))) continue;
        return { classId: cls.id, prefix };
      }
    }
  }
  return null;
}

/** The class an agent's final message is about when it says something was refused and names the kind of thing (installing, the internet). Null when it does not. */
export function classFromText(text: string, policy: Policy = POLICY): string | null {
  const lower = text.toLowerCase();
  const refused = (policy.denialPhrases ?? []).some((p) => new RegExp(p, 'i').test(lower));
  if (!refused) return null;
  const hit = classesOf(policy).find((c) => c.offer && c.mentions.some((m) => lower.includes(m.toLowerCase())));
  return hit?.id ?? null;
}

// ---------------------------------------------------------------- what an agent's launch is given

/** The effects the granted classes open (`network`, `packageCaches`). */
export const effectsOf = (granted: string[], policy: Policy = POLICY): Set<string> =>
  new Set(classesOf(policy).filter((c) => granted.includes(c.id)).flatMap((c) => c.effects));

/**
 * The prefixes (as word lists) of every class that is NOT granted: what a run is held back from until the person decides. A program on its own in a class
 * that exempts this computer (curl) is left out: it is also how a run checks its own local server, and the guard already keeps it to this computer.
 */
export const withheldPrefixes = (granted: string[], policy: Policy = POLICY): string[][] =>
  classesOf(policy).filter((c) => !granted.includes(c.id)).flatMap((c) => c.prefixes.filter((p) => !(c.localExempt && !/\s/.test(p))).map((p) => p.split(/\s+/)));

/** The prefixes of the granted classes. */
export const grantedPrefixes = (granted: string[], policy: Policy = POLICY): string[][] =>
  classesOf(policy).filter((c) => granted.includes(c.id)).flatMap((c) => c.prefixes.map((p) => p.split(/\s+/)));

/** A prefix in Claude Code's own rule syntax: the bare command and the command with anything after it. */
export const claudeRules = (prefixes: string[][]): string[] => prefixes.flatMap((p) => [`Bash(${p.join(' ')})`, `Bash(${p.join(' ')} *)`]);

// ---------------------------------------------------------------- the person's decisions, kept per project

export interface Decisions {
  /** Classes the person accepted for this project. */
  allowed: string[];
  /** Classes the person declined for this project (asked again only if the person later allows it). */
  declined: string[];
}

/** Where decisions live: Studio's own data folder, never the repository or the project. STUDIO_PERMISSIONS_DIR overrides it (tests). */
export const permissionsDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.STUDIO_PERMISSIONS_DIR ? path.resolve(env.STUDIO_PERMISSIONS_DIR) : path.join(os.homedir(), '.orkest-studio', 'permissions');

export class PermissionStore {
  constructor(private readonly dir: string = permissionsDir()) {}

  private file(slug: string): string {
    return path.join(this.dir, `${slug.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  decisions(slug: string): Decisions {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(slug), 'utf-8')) as Partial<Decisions>;
      const known = new Set(classesOf().map((c) => c.id));
      const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && known.has(x)) : []);
      return { allowed: list(raw.allowed), declined: list(raw.declined) };
    } catch {
      return { allowed: [], declined: [] };
    }
  }

  granted(slug: string): string[] {
    return this.decisions(slug).allowed;
  }

  private write(slug: string, d: Decisions): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(slug), JSON.stringify(d, null, 2) + '\n', 'utf-8');
  }

  allow(slug: string, classId: string): void {
    const d = this.decisions(slug);
    this.write(slug, { allowed: [...new Set([...d.allowed, classId])], declined: d.declined.filter((c) => c !== classId) });
  }

  decline(slug: string, classId: string): void {
    const d = this.decisions(slug);
    this.write(slug, { allowed: d.allowed.filter((c) => c !== classId), declined: [...new Set([...d.declined, classId])] });
  }

  /** Forgets a project's decisions (the project was deleted). */
  forget(slug: string): void {
    try {
      fs.rmSync(this.file(slug), { force: true });
    } catch {
      /* nothing to remove */
    }
  }
}

// ---------------------------------------------------------------- the words the person reads

/** What the agent is told after a decision, with `continue` first so a resumed conversation treats it as the person's answer. */
export function decisionNote(cls: PermissionClass, decision: 'allow' | 'decline'): string {
  return decision === 'allow'
    ? `continue\n(Studio note: the person allowed "${cls.title}" for this project. You may now do it, and keep the commands plain and one at a time.)`
    : `continue\n(Studio note: the person declined "${cls.title}". Do not try it again. Carry on without it, or say in one plain sentence what you need and suggest another way.)`;
}

/** The honest line under a card about what this agent can do with a yes. */
export function honestyLine(agentLabel: string, native: boolean): string | null {
  return native ? null : `${agentLabel} keeps its own list of blocked commands that Studio cannot change from here, so it may still refuse after you accept. If it does, Studio says so.`;
}

/** The title and sentence for a class an agent's own launch could not honour even after a yes. */
export const stillBlockedText = (agentLabel: string, cls: PermissionClass): string =>
  `${agentLabel} still cannot do this, even though you allowed it: it keeps its own list of blocked commands that Studio cannot change from here (${cls.title.toLowerCase()}). I carried on without it; tell me how you would like to continue.`;
