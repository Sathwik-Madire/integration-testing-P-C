import fs from 'node:fs';
import path from 'node:path';
import { engineIds, stagesFor } from '../src/engines.js';

/**
 * The scanner behind no-hardcoded-literals.test.ts and `npm run hardcode:baseline`. It reads the source of server/src and shared as text (no import, no run)
 * and counts, per file and per rule, the places that write down what the registry, configuration/ports.json or configuration/paths.json already say:
 *
 *   engine    a quoted engine id (the registry's ids and the seven Studio has always shipped)
 *   stage     a quoted stage id of any engine
 *   version   a Camunda version written as a number (8.6 to 8.10, 7.2x)
 *   hostport  `127.0.0.1:NNNN` or `localhost:NNNN`
 *   folder    a layout folder (BRD, projects, backups, requirements, docs, .agents) joined into a path or written into a path-like string
 *
 * What exists today is recorded in hardcode-baseline.json; the test only lets those counts go down.
 */
export const STUDIO = path.resolve(import.meta.dirname, '..', '..');

export const RULES = ['engine', 'stage', 'version', 'hostport', 'folder'] as const;
export type Rule = (typeof RULES)[number];
export type Counts = Record<string, Partial<Record<Rule, number>>>;
export interface Hit { file: string; line: number; rule: Rule; text: string }

/** Where the literals are meant to live (the registry, the configuration readers and the one table of Pega row ids). Not scanned. */
export const EXEMPT_FILES = new Set(['server/src/engines.ts', 'server/src/config.ts', 'shared/pega-rows.ts']);

/** Per line: words that equal an id without being one. Explicit and small; add to it only with a reason. */
export const LINE_ALLOW: RegExp[] = [
  // An agent CLI's own convention for where it reads skills (Codex, Cursor, Devin, Antigravity), not Orkest's project layout.
  /skillsDir: '\.agents\/skills'/,
  // URL routes and the Pega service's URLs, not folders.
  /"\/projects\/check"/, /\/v1\/projects\/\$\{/,
  // Claude Code's own session folder under the home directory, and its encoded project names.
  /'\.claude', 'projects'/, /encoded\.charAt/,
];

const ENGINES = new Set<string>([...engineIds, 'camunda', 'camunda7', 'pega-camunda8', 'pega-camunda7', 'temporal', 'kogito', 'migration']);
const STAGES = new Set<string>(engineIds.flatMap((id) => (stagesFor(id) ?? []).map((s) => s.id)));
const QUOTED = /(['"`])([A-Za-z0-9.-]+)\1/g;
const VERSION = [/\b8\.(?:6|7|8|9|10)\b/, /\b7\.2\d(?:\.\d+)?\b/];
const HOSTPORT = /(?:127\.0\.0\.1|localhost):\d+/;
const FOLDERS = ['BRD', 'projects', 'backups', 'requirements', 'docs', '.agents'];
const FOLDER_QUOTED = new RegExp(`(['"\`])(?:${FOLDERS.map((f) => f.replace('.', '\\.')).join('|')})\\1`);
const FOLDER_PATHLIKE = new RegExp(`(?:^|[^\\w.-])(?:${FOLDERS.map((f) => f.replace('.', '\\.')).join('|')})/[\\w$.{}-]`);
const JOINS = /\bpath\.(?:join|resolve)\(|\bjoin\(|\bresolve\(/;

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

function files(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'test', 'tests'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function scanFile(rel: string, text: string): Hit[] {
  const hits: Hit[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (isComment(line) || LINE_ALLOW.some((re) => re.test(line))) return;
    const add = (rule: Rule) => hits.push({ file: rel, line: i + 1, rule, text: line.trim().slice(0, 140) });
    for (const m of line.matchAll(QUOTED)) {
      if (ENGINES.has(m[2])) add('engine');
      else if (STAGES.has(m[2])) add('stage');
    }
    if (VERSION.some((re) => re.test(line))) add('version');
    if (HOSTPORT.test(line)) add('hostport');
    if ((FOLDER_QUOTED.test(line) && JOINS.test(line)) || FOLDER_PATHLIKE.test(line)) add('folder');
  });
  return hits;
}

export function scanAll(): Hit[] {
  return ['server/src', 'shared'].flatMap((root) =>
    files(path.join(STUDIO, root)).flatMap((full) => {
      const rel = path.relative(STUDIO, full).split(path.sep).join('/');
      return EXEMPT_FILES.has(rel) ? [] : scanFile(rel, fs.readFileSync(full, 'utf-8'));
    }),
  );
}

export function countsOf(hits: Hit[]): Counts {
  const counts: Counts = {};
  for (const h of hits) {
    counts[h.file] ??= {};
    counts[h.file][h.rule] = (counts[h.file][h.rule] ?? 0) + 1;
  }
  return counts;
}

export const BASELINE_FILE = path.join(STUDIO, 'server', 'test', 'hardcode-baseline.json');

export const readBaseline = (): Counts => (JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8')) as { counts: Counts }).counts;

export function writeBaseline(counts: Counts): void {
  const sorted = Object.fromEntries(Object.keys(counts).sort().map((f) => [f, Object.fromEntries(RULES.filter((r) => counts[f][r]).map((r) => [r, counts[f][r]]))]));
  const note = 'Ratchet for no-hardcoded-literals.test.ts: per file and rule, how many hard-coded literals exist today. A count may only go down. Update deliberately with `npm run hardcode:baseline` (in apps/studio).';
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify({ _comment: note, counts: sorted }, null, 2)}\n`);
}
