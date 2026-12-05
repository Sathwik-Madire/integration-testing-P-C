// The command guard Studio gives every run, whichever engine it builds on (Camunda).
//
// A run has no one at the keyboard to approve a command, so a fixed list of allowed commands keeps failing the
// first time Claude needs a harmless one it was not told about. This guard turns that around: any command may
// run unless it deletes files, changes version control, reaches a machine other than this one, shuts something
// down, or runs code it cannot be checked for. A refusal carries a reason, so Claude can take another route.
//
// This is a best-effort review of the command line, NOT a sandbox. Output redirects (`> file`), tee, sort -o and
// find -fprint are confined to the working folder by their spelling (no absolute path, `..`, drive, device name or
// variable), but cp, mv, the Write and Edit tools, symbolic links and what a script file does once it runs are not
// checked, and a determined caller can still find a spelling it does not recognise. Real isolation needs an OS
// sandbox or a container.
//
// It runs as a Claude Code hook, as `node guard.ts`. It imports nothing from this project so Node can run it
// directly, and it must not use TypeScript features that need compiling (enums, parameter properties).

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type Verdict = { allow: true } | { allow: false; reason: string };

const OK: Verdict = { allow: true };
const no = (reason: string): Verdict => ({ allow: false, reason });

// What is refused lives in agents/policy.json, so every coding agent Studio supports is held to the same rules.
export interface Policy {
  localHosts: string[];
  /** Folders of this repository (from its root) that a run may not change with the Edit or Write tools: Studio's own tools, code, skills and configuration. */
  protectedWrites?: { folders: string[]; reason: string };
  /** The programs an agent's own shell runs through (powershell, cmd): never forbidden as a whole by a generated deny list. */
  shellWrappers?: { names: string[]; reason: string };
  /** Regular expressions (sources) for how an agent words a refusal in its final message. */
  denialPhrases?: string[];
  /** What needs the person's decision in the chat first, by id (see permissions.ts). */
  permissionClasses?: Record<string, { id: string; title: string; explanation: string; offer: boolean; effects: string[]; prefixes: string[]; mentions: string[] }>;
  shells: string[];
  shellInputReason: string;
  /** The person's secret store: its commands, the words that name its token or files, and why a command that has one is refused. */
  secretStore: { commands: string[]; mentions: string[]; reason: string };
  wrappers: { names: string[]; globBlocked: string[] };
  dynamicCommandReason: string;
  blocked: { names: string[]; reason: string }[];
  readOnlySubcommands: { names: string[]; allow: string[]; skipValues: string[]; reason: string }[];
  deniedArguments: { names: string[]; match: 'any' | 'subcommand'; arguments: string[]; patterns?: string[]; globs?: string[]; reason: string }[];
  subagents: { stateScript: string; stateChangingVerbs: string[]; reason: string };
  nonLocal: {
    curl: string;
    c8ctl: { names: string[]; localProfile: string; profileFlags: string[]; reason: string };
    envPrefixes: string[];
    envReason: string;
  };
  curl: {
    valueShort: string;
    valueLong: string[];
    deniedShort: string;
    deniedLong: string[];
    routeReason: string;
    fileShort: string;
    fileLong: string[];
    bareShort: string;
    bareLong: string[];
    writeOutDenied: string[];
    discardTargets: string[];
    outputReason: string;
    /** Parts of a Studio address that only the person may call, from their own page. */
    personOnly: string[];
    /** Regular expressions (sources) for such an address, matched against its path. */
    personOnlyPatterns: string[];
    /** The path under which an address must be written out in full, so the two lists above can be applied to it. */
    personOnlyBase: string;
    personOnlyReason: string;
  };
  /** Git options that run programs: patterns for the options before the subcommand, and for any option. */
  gitConfig: { optionPatterns: string[]; anyOptionPatterns: string[]; reason: string };
  environment: { deniedPrefixes: string[]; reason: string };
  redirects: { discardTargets: string[]; reservedNames: string; reason: string };
  outputWriters: { names: string[]; positional: boolean; flags: string[] }[];
  nestedShellReason: string;
  packageRunners: {
    direct: Record<string, string>;
    viaSubcommand: Record<string, Record<string, string>>;
    refusedSubcommands: Record<string, string[]>;
    packageFlags: string[];
    codeFlags: string[];
    allow: Record<string, string[]>;
    reason: string;
  };
  inlineCode: {
    allowedShapes: Record<string, string[]>;
    flags: Record<string, string[]>;
    riskyPattern: string;
    reason: string;
    refused: { flags: Record<string, string[]>; programFirst: string[]; reason: string };
  };
}

export const POLICY: Policy = JSON.parse(readFileSync(new URL('./agents/policy.json', import.meta.url), 'utf-8'));

const LOCAL_HOSTS = new Set(POLICY.localHosts);
const NEVER = new Map(POLICY.blocked.flatMap((rule) => rule.names.map((name) => [name, rule.reason] as const)));
const SHELLS = new Set(POLICY.shells);
const WRAPPERS = new Set(POLICY.wrappers.names);
const PROGRAM_FIRST = new Set(POLICY.inlineCode.refused.programFirst);

// Inline code cannot be reviewed like a script file, so anything in it that deletes, connects or starts other programs is refused.
const RISKY_INLINE = new RegExp(POLICY.inlineCode.riskyPattern, 'i');

// Words that only shape the control flow of the command that follows, and so are skipped to find it.
const FLOW = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Stands in a word for a $( ) or backtick substitution, whose result is not known. simpleCommands() hides it again.
const SUBSTITUTED = '\u0001';
// A command word with any of these is not written out: a variable, a glob, brace expansion or a substitution.
const NOT_WRITTEN_OUT = /[$`*?[\]{}\u0001]/;

function scan(source: string): string[][] {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote = '';

  const endWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const closing = (from: number): number => {
    let depth = 0;
    for (let i = from; i < source.length; i++) {
      if (source[i] === '(') depth++;
      if (source[i] === ')' && --depth === 0) return i;
    }
    return source.length;
  };

  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\' && (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))) {
      i += source[i + 1] === '\r' ? 2 : 1; // a backslash at the end of a line continues it
      continue;
    }
    if (c === '$' && source[i + 1] === '(') {
      const end = closing(i + 1);
      nested.push(source.slice(i + 2, end));
      i = end;
      word += SUBSTITUTED;
      started = true;
      continue;
    }
    if (c === '`') {
      const end = source.indexOf('`', i + 1);
      const stop = end === -1 ? source.length : end;
      nested.push(source.slice(i + 1, stop));
      i = stop;
      word += SUBSTITUTED;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      else if (c === '\\' && /["$`\\]/.test(source[i + 1] ?? '')) word += source[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    // A backslash is kept as it is (Windows paths use it) unless it escapes a space or a quote.
    if (c === '\\' && /[ "'$`]/.test(source[i + 1] ?? '')) {
      word += source[++i];
      started = true;
      continue;
    }
    if (/\s/.test(c) && c !== '\n') {
      endWord();
      continue;
    }
    if (c === '>' || c === '<') {
      // A redirection is its own word (`2>`, `>>`, `>&1`), so a command word never carries one and its target is the next word.
      if (!(started && /^(?:\d+|&)$/.test(word))) endWord();
      const op = /^(?:>>|>\||>&|>|<<<|<<-?|<&|<>|<)/.exec(source.slice(i))?.[0] ?? c;
      word += op;
      started = true;
      i += op.length - 1;
      if (op.endsWith('&')) {
        const fd = /^(?:\d+-?|-)/.exec(source.slice(i + 1))?.[0] ?? '';
        word += fd;
        i += fd.length;
      }
      endWord();
      continue;
    }
    const redirect = c === '&' && source[i + 1] === '>';
    if (c === ';' || c === '|' || c === '\n' || c === '(' || c === ')' || (c === '&' && !redirect)) {
      endCommand();
      continue;
    }
    word += c;
    started = true;
  }
  endCommand();
  for (const inner of nested) commands.push(...scan(inner));
  return commands;
}

/** configuration/openbao.json: where the secret store listens and the folder it keeps its files in. Nothing here when the file cannot be read. */
const STORE: { port?: number; homeFolder?: string } = (() => {
  try {
    const read = (name: string) => JSON.parse(readFileSync(new URL(`../../../../configuration/${name}.json`, import.meta.url), 'utf-8')) as Record<string, unknown>;
    return { port: read('ports').openbao as number, homeFolder: read('openbao').homeFolder as string };
  } catch {
    return {};
  }
})();

/** The ports the secret store may answer on: the configured address and BAO_ADDR. */
function storePorts(): string[] {
  const ports = [STORE.port === undefined ? undefined : `:${STORE.port}`, process.env.BAO_ADDR].map((address) => /:(\d+)\/?$/.exec(address?.trim() ?? '')?.[1]);
  return [...new Set(ports.filter((port): port is string => port !== undefined))];
}

/** The names of the secret store: its token, its files, its folder and its commands. */
const storeNames = (): string[] => [...POLICY.secretStore.mentions, ...(STORE.homeFolder ? [STORE.homeFolder] : [])];

/** The same, and its address on this machine as it is usually written, for a rule that can only match words (OpenCode). */
export function secretStoreWords(): string[] {
  return [...storeNames(), ...storePorts().flatMap((port) => ['127.0.0.1', 'localhost', '[::1]'].map((host) => `${host}:${port}`))];
}

/** Whether a command line names the secret store, in whatever program: as typed, or once its quotes are taken away. */
function namesSecretStore(commandLine: string): boolean {
  const text = [commandLine, ...scan(commandLine).map((words) => words.join(' '))].join('\n').replaceAll('\\', '/').toLowerCase();
  if (storeNames().some((word) => text.includes(word.toLowerCase()))) return true;
  // Any other spelling of this machine, with the port written with leading zeros or not.
  return storePorts().some((port) => new RegExp(`(?:localhost|127(?:\\.\\d+)+|0\\.0\\.0\\.0|\\[::1?\\]):0*${port}(?!\\d)`).test(text));
}

/** Splits a command line into its simple commands, including anything inside $( ) and backticks. Quotes are respected. */
export function simpleCommands(source: string): string[][] {
  return scan(source).map((words) => words.map((w) => w.replaceAll(SUBSTITUTED, '')));
}

const baseName = (path: string): string =>
  (path.normalize('NFKC').split(/[\\/]/).pop() ?? path).toLowerCase().replace(/[. ]+$/, '').replace(/\.(exe|cmd|bat|ps1|com)$/, '');

/** A redirection word split into its operator and the target stuck to it (empty when the target is the next word). */
function parseRedirect(word: string): { op: string; rest: string } | undefined {
  const match = /^(?:\d*|&)(>>|>\||>&|>|<<<|<<-?|<&|<>|<)([^]*)$/.exec(word);
  return match ? { op: match[1], rest: match[2] } : undefined;
}

/** A redirection among the words: 0 is none, 1 carries its own target (`2>&1`, `>file`), 2 takes the next word as its target. */
function redirectionOf(word: string): 0 | 1 | 2 {
  const match = parseRedirect(word);
  if (!match) return 0;
  return match.rest === '' ? 2 : 1;
}

const DISCARD = new Set(POLICY.redirects.discardTargets);
const RESERVED = new RegExp(POLICY.redirects.reservedNames, 'i');

/** Whether an output target stays inside the working folder, written out in full: relative, no `..`, drive, device or variable. */
function confined(target: string): boolean {
  const t = target.normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2060\ufeff]/g, '');
  if (DISCARD.has(t.toLowerCase())) return true;
  if (t === '' || NOT_WRITTEN_OUT.test(t) || /^[\\/~]/.test(t) || /^[a-z]:/i.test(t) || t.includes(':')) return false;
  return t.split(/[\\/]/).every((part) => {
    const name = part.replace(/[. ]+$/, '');
    return !(part.length > 1 && /^\.+$/.test(part)) && !RESERVED.test(name.split('.')[0]);
  });
}

/** Every output redirection of a simple command (`>`, `>>`, `&>`, `>&file`, `>|`, `<>`) must write inside the working folder. */
function judgeRedirects(words: string[]): Verdict {
  for (let i = 0; i < words.length; i++) {
    const r = parseRedirect(words[i]);
    if (!r) continue;
    const target = r.rest !== '' ? r.rest : (words[++i] ?? '');
    if (!r.op.includes('>')) continue;
    if (r.op.endsWith('&') && /^(?:\d+-?|-)$/.test(target)) continue;
    if (!confined(target)) return no(POLICY.redirects.reason);
  }
  return OK;
}

/** Programs that write a file named by a flag or an argument (tee, sort -o, find -fprint): the file is confined like a redirect. */
function judgeOutputWriter(exe: string, args: string[]): Verdict {
  for (const rule of POLICY.outputWriters) {
    if (!rule.names.includes(exe)) continue;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const redirect = redirectionOf(arg);
      if (redirect) {
        if (redirect === 2) i++;
        continue;
      }
      let target: string | undefined;
      if (arg === '--') continue;
      if (rule.flags.includes(arg)) {
        target = args[++i] ?? '';
      } else {
        const long = rule.flags.find((f) => f.startsWith('--') && arg.startsWith(`${f}=`));
        const short = rule.flags.find((f) => /^-[A-Za-z]$/.test(f) && /^-[^-]/.test(arg) && arg.includes(f[1]));
        if (long) target = arg.slice(long.length + 1);
        else if (short) target = arg.slice(arg.indexOf(short[1]) + 1) || (args[++i] ?? '');
        else if (rule.positional && !arg.startsWith('-')) target = arg;
      }
      if (target !== undefined && target !== '-' && !confined(target)) return no(POLICY.redirects.reason);
    }
  }
  return OK;
}

/** The host of a URL, or of a bare `host:port/path` as curl reads it. Brackets mark an IPv6 address. */
function hostOfTarget(target: string): string {
  const authority = target.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? '';
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  // Anything after the closing bracket but a port makes it something else (`[::1]x`), which is never a local host.
  if (host.startsWith('[')) return (/^(\[[^\]]*\])(?::\d*)?$/.exec(host)?.[1] ?? host).toLowerCase();
  return host.replace(/:\d*$/, '').toLowerCase();
}

const isLocal = (target: string): boolean => LOCAL_HOSTS.has(hostOfTarget(target));

// What curl (braces, ranges) or the shell (variables, substitutions) rewrites before the request is sent.
const EXPANDS = /[{}[\]$\u0001]/;

/** Whether an address on this machine is one only the person may call, or is spelled so that this cannot be told. */
function isPersonOnly(target: string): boolean {
  const c = POLICY.curl;
  // Read as the server would: percent codes decoded, letters in either case, and without the backslashes the shell drops.
  const read = (text: string) => text.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replaceAll('\\', '').toLowerCase();
  if (c.personOnly.some((part) => read(target).includes(part))) return true;
  const typed = target.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/?#]*/, '').split(/[?#]/)[0];
  // curl and the server ignore empty and "." parts of a path.
  const path = read(typed).replace(/\/(?:\.?\/)+/g, '/');
  const at = path.search(EXPANDS);
  if (at === -1) {
    const resolved = new URL(path, 'http://localhost').pathname;
    return c.personOnlyPatterns.some((pattern) => new RegExp(pattern).test(resolved));
  }
  // Only what stands before the first such character is known: it has to show that the address is somewhere else.
  const written = path.slice(0, at);
  return path.includes('..') || c.personOnlyBase.startsWith(written) || written.startsWith(c.personOnlyBase);
}

/** A long option as typed (`--prox`) names a listed one when it is that option or an abbreviation of it. */
const names = (typed: string, listed: string[]): boolean => typed.length >= 4 && listed.some((option) => option.startsWith(typed));

function judgeCurl(args: string[]): Verdict {
  const c = POLICY.curl;
  const toThisMachine = (target: string): Verdict => {
    if (!isLocal(target)) return no(POLICY.nonLocal.curl);
    return isPersonOnly(target) ? no(c.personOnlyReason) : OK;
  };
  const discarded = (target: string): Verdict => (c.discardTargets.includes(target.toLowerCase()) ? OK : no(c.outputReason));
  let rest = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!rest) {
      const redirect = redirectionOf(arg);
      if (redirect) {
        if (redirect === 2) i++;
        continue;
      }
    }
    if (arg === '--' && !rest) {
      rest = true;
      continue;
    }
    if (!rest && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const value = () => (eq === -1 ? (args[++i] ?? '') : arg.slice(eq + 1));
      if (names(name, c.deniedLong)) return no(c.routeReason);
      if (c.bareLong.includes(name)) return no(c.outputReason);
      if (c.fileLong.includes(name)) {
        const verdict = discarded(value());
        if (!verdict.allow) return verdict;
      } else if (name === '--url') {
        const verdict = toThisMachine(value());
        if (!verdict.allow) return verdict;
      } else if (c.valueLong.includes(name)) {
        const v = value();
        if (name === '--write-out' && c.writeOutDenied.some((part) => v.toLowerCase().includes(part))) return no(c.outputReason);
      }
      continue;
    }
    if (!rest && arg.startsWith('-') && arg.length > 1) {
      for (let k = 1; k < arg.length; k++) {
        const flag = arg[k];
        if (c.deniedShort.includes(flag)) return no(c.routeReason);
        if (c.bareShort.includes(flag)) return no(c.outputReason);
        if (c.valueShort.includes(flag)) {
          const value = arg.slice(k + 1) || (args[++i] ?? '');
          if (flag === 'w' && c.writeOutDenied.some((part) => value.toLowerCase().includes(part))) return no(c.outputReason);
          if (c.fileShort.includes(flag)) {
            const verdict = discarded(value);
            if (!verdict.allow) return verdict;
          }
          break;
        }
      }
      continue;
    }
    const verdict = toThisMachine(arg);
    if (!verdict.allow) return verdict;
  }
  return OK;
}

/** The first word that is not an option, leaving out the values of the options that take one (`git -C dir status`). */
function subcommandOf(args: string[], takesValue: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (takesValue.includes(args[i])) i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return '';
}

function judgeShell(args: string[]): Verdict {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const redirect = redirectionOf(arg);
    if (redirect) {
      if (arg.replace(/^\d*/, '').startsWith('<')) return no(POLICY.shellInputReason);
      if (redirect === 2) i++;
      continue;
    }
    if (arg === '-' || /^\/dev\//.test(arg)) return no(POLICY.shellInputReason);
    if (arg === '--') return i + 1 < args.length ? OK : no(POLICY.shellInputReason);
    if (arg.startsWith('--')) {
      if (arg === '--rcfile' || arg === '--init-file') i++;
      continue;
    }
    if (arg.startsWith('-') || arg.startsWith('+')) {
      const cluster = /^[-+][A-Za-z]*/.exec(arg)?.[0] ?? '';
      const at = cluster.indexOf('c');
      if (at !== -1) {
        // The code is the next word, or the text stuck to the flag (`-c"rm x"` reads as `-crm x`).
        // What it would run is judged first so a refusal names the real reason; a string that passes is refused all the same.
        for (const code of [arg.slice(at + 1), args[i + 1] ?? '']) {
          const verdict = code ? judge(code) : OK;
          if (!verdict.allow) return verdict;
        }
        return no(POLICY.nestedShellReason);
      }
      if (cluster.includes('s')) return no(POLICY.shellInputReason);
      if (/^[-+][A-Za-z]*[oO]$/.test(arg)) i++;
      continue;
    }
    return OK; // a script file: the rest are its arguments
  }
  return no(POLICY.shellInputReason);
}

function judgeEnvironment(assignment: string): Verdict {
  const [name, ...rest] = assignment.split('=');
  const upper = name.normalize('NFKC').toUpperCase();
  if (POLICY.environment.deniedPrefixes.some((prefix) => upper.startsWith(prefix))) return no(POLICY.environment.reason);
  if (!POLICY.nonLocal.envPrefixes.some((prefix) => upper.startsWith(prefix))) return OK;
  const value = rest.join('=');
  return value === '' || value === POLICY.nonLocal.c8ctl.localProfile || isLocal(value) ? OK : no(POLICY.nonLocal.envReason);
}

function judgeC8ctl(args: string[]): Verdict {
  const { profileFlags, localProfile, reason } = POLICY.nonLocal.c8ctl;
  const profiles: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const long = profileFlags.find((flag) => flag.startsWith('--') && arg.startsWith(`${flag}=`));
    const short = profileFlags.find((flag) => !flag.startsWith('--') && arg.startsWith(flag) && arg.length > flag.length);
    if (long) profiles.push(arg.slice(long.length + 1));
    else if (short) profiles.push(arg.slice(short.length));
    else if (profileFlags.includes(arg)) profiles.push(args[i + 1] ?? '');
    else if (arg === 'use' && args[i + 1] === 'profile' && args[i + 2] !== undefined) profiles.push(args[i + 2]);
  }
  return profiles.every((profile) => profile === localProfile) ? OK : no(reason);
}

/** The index of the first word that starts inline code, in any spelling: `-c`, `-Ic`, `-pe`, `-c"code"`, `--eval=code`. */
function inlineAt(args: string[], flags: string[]): number {
  const shorts = flags.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1]);
  const longs = flags.filter((f) => f.startsWith('--'));
  return args.findIndex((a) => {
    if (flags.includes(a)) return true;
    if (a.startsWith('--')) return longs.includes(a.split('=')[0]);
    const letters = /^-[A-Za-z]*/.exec(a)?.[0].slice(1) ?? '';
    return [...letters].some((letter) => shorts.includes(letter));
  });
}

/** An interpreter that reads its program from stdin, a here-document or a here-string has nothing to review. */
const readsStdin = (args: string[]): boolean => args.length === 0 || args.includes('-') || args.some((a) => a.replace(/^\d*/, '').startsWith('<'));

function judgeInterpreter(exe: string, interpreter: string, args: string[]): Verdict {
  const { flags, refused } = POLICY.inlineCode;
  const key = (map: Record<string, string[]>) => (Object.hasOwn(map, exe) ? exe : Object.hasOwn(map, interpreter) ? interpreter : undefined);
  const inline = key(flags);
  const never = key(refused.flags);
  const programFirst = PROGRAM_FIRST.has(exe) || PROGRAM_FIRST.has(interpreter);
  if (!inline && !never && !programFirst) return OK;
  if (readsStdin(args)) return no(never || programFirst ? refused.reason : POLICY.inlineCode.reason);
  // Only the options before the script or module count: what follows belongs to that program (`node x.js -p 8080`, `pytest -c f`).
  const stop = args.findIndex((a) => a === '-m' || /\.(?:[cm]?js|[cm]?ts|pyw?)$/i.test(a));
  const head = stop === -1 ? args : args.slice(0, stop);
  if (never && inlineAt(head, refused.flags[never]) !== -1) return no(refused.reason);
  if (programFirst && !args.some((a) => a === '-f' || a.startsWith('--file'))) return no(refused.reason);
  if (inline && inlineAt(head, flags[inline]) !== -1) {
    // Inline code is refused unless it is exactly one of the narrow shapes the pipeline's own documents use.
    const shapes = (POLICY.inlineCode.allowedShapes[/^py/.test(inline) ? 'python' : inline] ?? []).map((p) => new RegExp(p));
    const exact = args.length === 2 && ['-c', '-e'].includes(args[0]) && shapes.some((p) => p.test(args[1]));
    if (!exact || RISKY_INLINE.test(args[1])) return no(POLICY.inlineCode.reason);
  }
  return OK;
}

/** The package a runner is asked to run, without its version: `vitest@1`, `@scope/name@2`. Paths and URLs are not packages. */
function packageName(spec: string): string | undefined {
  return /^(@[^/@:\\]+\/[^/@:\\]+|[^/@:\\]+)(?:@.*)?$/.exec(spec)?.[1];
}

/** `npx`, `npm exec`, `pnpm dlx`, `pipx run`, `uvx` ...: they fetch and run a package, so only the listed ones may run. */
function judgePackageRunner(exe: string, args: string[]): Verdict {
  const p = POLICY.packageRunners;
  const own = (map: Record<string, unknown>, key: string) => Object.hasOwn(map, key);
  let kind: string | undefined;
  let rest = args;
  if (own(p.direct, exe)) kind = p.direct[exe];
  else if (exe === 'uv' && args[0] === 'tool' && args[1] === 'run') [kind, rest] = ['python', args.slice(2)];
  else if (own(p.viaSubcommand, exe) || own(p.refusedSubcommands, exe)) {
    const at = args.findIndex((a, i) => !a.startsWith('-') && !['--prefix', '-w', '--workspace', '-C', '--cwd', '--dir'].includes(args[i - 1] ?? ''));
    const sub = at === -1 ? '' : args[at];
    if (p.refusedSubcommands[exe]?.includes(sub)) return no(p.reason);
    kind = own(p.viaSubcommand, exe) && own(p.viaSubcommand[exe], sub) ? p.viaSubcommand[exe][sub] : undefined;
    rest = args.slice(at + 1);
  }
  if (!kind) return OK;
  const allowed = p.allow[kind] ?? [];
  const checks = (spec: string) => {
    const name = packageName(spec);
    return name !== undefined && allowed.includes(name);
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') return rest[i + 1] !== undefined && checks(rest[i + 1]) ? OK : no(p.reason);
    if (p.codeFlags.some((f) => arg === f || arg.startsWith(`${f}=`) || (f.length === 2 && /^-[^-]/.test(arg) && arg.startsWith(f)))) return no(p.reason);
    const flag = p.packageFlags.find((f) => arg === f || (f.startsWith('--') && arg.startsWith(`${f}=`)));
    if (flag) {
      if (!checks(arg === flag ? (rest[++i] ?? '') : arg.slice(flag.length + 1))) return no(p.reason);
      continue;
    }
    if (arg.startsWith('-')) continue;
    return checks(arg) ? OK : no(p.reason);
  }
  return no(p.reason);
}

/** git options that make git run a program: configuration on the command line, an exec path, an external diff. */
function judgeGit(args: string[]): Verdict {
  const g = POLICY.gitConfig;
  const before = new RegExp(g.optionPatterns.join('|'));
  const any = new RegExp(g.anyOptionPatterns.join('|'));
  let sub = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!sub && ['-C', '--git-dir', '--work-tree', '--namespace'].includes(arg)) {
      i++;
      continue;
    }
    if (!sub && arg.startsWith('-') && before.test(arg)) return no(g.reason);
    if (arg.startsWith('-') && any.test(arg)) return no(g.reason);
    if (!arg.startsWith('-')) sub = true;
  }
  return OK;
}

function judgeSimple(input: string[], nested = false): Verdict {
  let words = [...input];
  // Assignments, control words and redirections (with their targets) come before the command: skip them to find it.
  while (words.length > 0) {
    const redirect = redirectionOf(words[0]);
    const simple = ASSIGNMENT.test(words[0]) || FLOW.has(words[0]);
    if (!simple && !redirect) break;
    const verdict = ASSIGNMENT.test(words[0]) ? judgeEnvironment(words[0]) : OK;
    if (!verdict.allow) return verdict;
    words = words.slice(simple ? 1 : redirect);
  }
  if (words.length === 0) return OK;
  if (NOT_WRITTEN_OUT.test(words[0]) && words[0] !== '[' && words[0] !== '[[') return no(POLICY.dynamicCommandReason);

  const exe = baseName(words[0]);
  // python3.12 is python, and so on
  const interpreter = exe.replace(/-?[0-9][0-9.]*$/, '');
  const args = words.slice(1);

  const never = NEVER.get(exe);
  if (never) return no(never);

  if (WRAPPERS.has(exe)) {
    // A wrapper runs the command after its own flags and values, which differ from one wrapper to the next, so
    // every later word is judged as if it began the command. The words inside one quoted argument (`env -S "rm x"`) too.
    if (nested) return OK;
    for (let i = 1; i < words.length; i++) {
      const verdict = judgeSimple(words.slice(i), true);
      if (!verdict.allow) return verdict;
      const inner = /\s/.test(words[i]) ? judge(words[i]) : OK;
      if (!inner.allow) return inner;
    }
    return OK;
  }
  if (SHELLS.has(exe)) return judgeShell(args);
  if (exe === 'curl') return judgeCurl(args);
  if (exe === 'export' || exe === 'declare' || exe === 'typeset') {
    for (const arg of args) {
      const verdict = ASSIGNMENT.test(arg) ? judgeEnvironment(arg) : OK;
      if (!verdict.allow) return verdict;
    }
  }
  if (exe === 'git') {
    const verdict = judgeGit(args);
    if (!verdict.allow) return verdict;
  }
  const runner = judgePackageRunner(exe, args);
  if (!runner.allow) return runner;
  const writer = judgeOutputWriter(exe, args);
  if (!writer.allow) return writer;
  for (const rule of POLICY.readOnlySubcommands) {
    if (rule.names.includes(exe) && !rule.allow.includes(subcommandOf(args, rule.skipValues))) return no(rule.reason);
  }
  const sub = subcommandOf(args, []);
  for (const rule of POLICY.deniedArguments) {
    if (!rule.names.includes(exe)) continue;
    const checked = rule.match === 'any' ? args : [sub];
    const patterns = (rule.patterns ?? []).map((p) => new RegExp(p));
    if (checked.some((a) => rule.arguments.includes(a) || patterns.some((p) => p.test(a)))) return no(rule.reason);
  }
  if (POLICY.nonLocal.c8ctl.names.includes(exe)) {
    const verdict = judgeC8ctl(args);
    if (!verdict.allow) return verdict;
  }
  return judgeInterpreter(exe, interpreter, args);
}

/** Whether a command runs the generation-state script with a verb that records approvals or progress. */
function changesState(words: string[]): boolean {
  const { stateScript, stateChangingVerbs } = POLICY.subagents;
  const at = words.findIndex((w) => w.replaceAll('\\', '/').endsWith(stateScript));
  if (at !== -1 && words.slice(at + 1).some((w) => stateChangingVerbs.includes(w))) return true;
  // `bash -c "node .../engine.js approve"` hides the command inside one word
  return words.some((w) => /\s/.test(w) && scan(w).some(changesState));
}

/** Decides one Bash command line. Every simple command in it must pass. A subagent may also not change the generation state. */
export function judge(commandLine: string, who: { subagent?: boolean } = {}): Verdict {
  if (namesSecretStore(commandLine)) return no(POLICY.secretStore.reason);
  for (const words of scan(commandLine)) {
    const verdict = judgeSimple(words);
    if (!verdict.allow) return verdict;
    const redirects = judgeRedirects(words);
    if (!redirects.allow) return redirects;
    if (who.subagent && changesState(words)) return no(POLICY.subagents.reason);
  }
  return OK;
}

const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');

/** The real path of a file that may not exist yet: its deepest existing folder is resolved (so a symbolic link or a short Windows name cannot hide a folder), the rest is appended. */
function realPathOf(file: string): string {
  const tail: string[] = [];
  let head = file;
  for (;;) {
    try {
      return path.join(realpathSync.native(head), ...[...tail].reverse());
    } catch {
      const up = path.dirname(head);
      if (up === head) return file;
      tail.push(path.basename(head));
      head = up;
    }
  }
}

/**
 * Decides one Edit/Write/MultiEdit/NotebookEdit target. A run builds projects under projects/<slug>/; it has no reason to change the tools, code, skills or
 * configuration that check and run it (STUDIO-16: Studio runs those tools with its approval key in their environment). Judged on the real, absolute path.
 */
export function judgeFileWrite(filePath: string, cwd: string = process.cwd(), root: string = REPO_ROOT): Verdict {
  const rules = POLICY.protectedWrites;
  if (!rules || typeof filePath !== 'string' || filePath === '') return OK;
  const fold = (text: string): string => (process.platform === 'linux' ? text : text.toLowerCase());
  const target = fold(realPathOf(path.resolve(cwd, filePath)));
  const base = realPathOf(path.resolve(root));
  for (const folder of rules.folders) {
    const guarded = fold(path.join(base, ...folder.split('/')));
    if (target === guarded || target.startsWith(guarded + path.sep)) return no(rules.reason);
  }
  return OK;
}

/** The hook's answer, in the shape Claude Code reads from a PreToolUse hook. */
export function hookAnswer(payload: unknown): { hookSpecificOutput: Record<string, string> } {
  const input = payload as { tool_name?: unknown; cwd?: unknown; tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown }; agent_id?: unknown } | null;
  if (typeof input?.tool_name === 'string' && FILE_TOOLS.has(input.tool_name)) {
    const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const verdict = judgeFileWrite(typeof target === 'string' ? target : '', typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd());
    // A file the run may change is left to the normal permission rules: this hook only refuses.
    return { hookSpecificOutput: verdict.allow ? { hookEventName: 'PreToolUse' } : { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
  }
  const command = typeof input?.tool_input?.command === 'string' ? input.tool_input.command : '';
  // Claude Code adds agent_id (and agent_type) to the call of a subagent; the main agent's calls carry neither.
  const verdict = judge(command, { subagent: typeof input?.agent_id === 'string' && input.agent_id !== '' });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: verdict.allow ? 'allow' : 'deny',
      permissionDecisionReason: verdict.allow ? 'Checked by the Studio command guard.' : verdict.reason,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', () => {
    let payload: unknown = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      // an unreadable request is judged as an empty command, which has nothing to run
    }
    process.stdout.write(JSON.stringify(hookAnswer(payload)));
  });
}
