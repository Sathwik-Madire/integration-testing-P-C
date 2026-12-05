import fs from 'node:fs';
import path from 'node:path';
import type { DataClassFile, DataColumn, DataLink, DataMigration, DataModel, DataTable, DataVariable } from '../../shared/types.js';
import { createIgnore } from './ignore.js';
import { LAYOUT } from './config.js';

// The data model of a generated project, read from files that are already there: the database design document
// (its fenced sql blocks), the migrations, a Prisma schema, the backend plan's process-to-code table and the BPMN.
// Everything here only parses text. No SQL, command or project code is ever executed.

const MAX_SQL_BYTES = 1024 * 1024;
const MAX_TABLES = 200;
const MAX_MIGRATIONS = 100;
const MAX_ENTRIES = 20_000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

// ------------------------------------------------------------------ DDL reader

interface Tok { k: 'id' | 'word' | 'str' | 'p'; v: string }

const WORD = /[\p{L}\p{N}_$]+/uy;
const DOLLAR = /\$[A-Za-z_]*\$/y;

/** Splits SQL into words, quoted identifiers, strings and punctuation; comments are dropped. */
function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const closing = (from: number, quote: string): { text: string; end: number } => {
    let text = '';
    let j = from;
    while (j < sql.length) {
      if (sql[j] === quote) {
        if (sql[j + 1] === quote) { text += quote; j += 2; continue; }
        return { text, end: j + 1 };
      }
      text += sql[j];
      j += 1;
    }
    return { text, end: j };
  };
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '-' && sql[i + 1] === '-') { const nl = sql.indexOf('\n', i); i = nl < 0 ? sql.length : nl + 1; continue; }
    if (c === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 2; continue; }
    if (c === "'") { const r = closing(i + 1, "'"); out.push({ k: 'str', v: r.text }); i = r.end; continue; }
    if (c === '"' || c === '`') { const r = closing(i + 1, c); out.push({ k: 'id', v: r.text }); i = r.end; continue; }
    if (c === '[' && !/[\p{L}\p{N}_)\]]/u.test(sql[i - 1] ?? ' ') && sql[i + 1] !== ']') {
      const end = sql.indexOf(']', i + 1);
      if (end > 0 && !sql.slice(i + 1, end).includes('\n')) { out.push({ k: 'id', v: sql.slice(i + 1, end) }); i = end + 1; continue; }
    }
    if (c === '$') {
      DOLLAR.lastIndex = i;
      const tag = DOLLAR.exec(sql);
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        out.push({ k: 'str', v: '' });
        i = end < 0 ? sql.length : end + tag[0].length;
        continue;
      }
    }
    WORD.lastIndex = i;
    const word = WORD.exec(sql);
    if (word) { out.push({ k: 'word', v: word[0] }); i += word[0].length; continue; }
    out.push({ k: 'p', v: c });
    i += 1;
  }
  return out;
}

const is = (t: Tok | undefined, word: string) => t !== undefined && t.k === 'word' && t.v.toUpperCase() === word;
const isP = (t: Tok | undefined, p: string) => t !== undefined && t.k === 'p' && t.v === p;
const isName = (t: Tok | undefined) => t !== undefined && (t.k === 'id' || t.k === 'word');

function closeOf(ts: Tok[], open: number): number {
  let depth = 0;
  for (let i = open; i < ts.length; i += 1) {
    if (isP(ts[i], '(')) depth += 1;
    else if (isP(ts[i], ')')) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits at top-level commas. */
function splitTop(ts: Tok[]): Tok[][] {
  const parts: Tok[][] = [];
  let cur: Tok[] = [];
  let depth = 0;
  for (const t of ts) {
    if (isP(t, '(')) depth += 1;
    if (isP(t, ')')) depth -= 1;
    if (depth === 0 && isP(t, ',')) { parts.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

/** A possibly qualified name; the table is the last part. */
function readName(ts: Tok[], from: number): { name: string; next: number } | null {
  if (!isName(ts[from])) return null;
  let i = from;
  let name = ts[i].v;
  while (isP(ts[i + 1], '.') && isName(ts[i + 2])) { name = ts[i + 2].v; i += 2; }
  return { name, next: i + 1 };
}

function nameList(ts: Tok[], open: number): { names: string[]; next: number } | null {
  if (!isP(ts[open], '(')) return null;
  const close = closeOf(ts, open);
  if (close < 0) return null;
  return { names: splitTop(ts.slice(open + 1, close)).map((p) => p[0]?.v).filter((n): n is string => n !== undefined), next: close + 1 };
}

function render(ts: Tok[]): string {
  let text = '';
  for (const t of ts) {
    const piece = t.k === 'str' ? `'${t.v}'` : t.v;
    const word = (s: string) => /[\p{L}\p{N}_$')]$/u.test(s);
    if (text !== '' && word(text) && /^[\p{L}\p{N}_$']/u.test(piece)) text += ' ';
    text += piece;
  }
  return text;
}

const TYPE_STOP = new Set(['NOT', 'NULL', 'PRIMARY', 'REFERENCES', 'DEFAULT', 'UNIQUE', 'CHECK', 'CONSTRAINT', 'GENERATED', 'COLLATE', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'COMMENT', 'ON', 'IDENTITY', 'AS', 'KEY']);
const TABLE_LEVEL = new Set(['PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'CONSTRAINT', 'EXCLUDE', 'FULLTEXT', 'SPATIAL', 'LIKE']);

const keyOf = (name: string) => name.toLowerCase();

/** Lower case, letters and digits only, trailing plural removed: "audit_events" and "AuditEvent" are the same name. */
export const sameName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');

class Ddl {
  readonly tables = new Map<string, DataTable>();
  truncated = false;

  /** Applies one script in order; returns the names of the tables it created. */
  apply(sql: string, file?: string): string[] {
    const created: string[] = [];
    let statement: Tok[] = [];
    const run = () => {
      if (statement.length > 0) this.statement(statement, file, created);
      statement = [];
    };
    for (const t of tokenize(sql)) {
      if (isP(t, ';')) run();
      else statement.push(t);
    }
    run();
    return created;
  }

  private statement(ts: Tok[], file: string | undefined, created: string[]) {
    if (is(ts[0], 'CREATE')) {
      let i = 1;
      while (['OR', 'REPLACE', 'GLOBAL', 'LOCAL', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'UNIQUE'].some((w) => is(ts[i], w))) i += 1;
      if (is(ts[i], 'TABLE') && !ts.slice(0, i).some((t) => is(t, 'UNIQUE'))) return this.createTable(ts, i + 1, file, created);
      if (is(ts[i], 'INDEX')) return this.createIndex(ts, i + 1, ts.slice(0, i).some((t) => is(t, 'UNIQUE')));
    } else if (is(ts[0], 'ALTER') && is(ts[1], 'TABLE')) {
      this.alterTable(ts);
    } else if (is(ts[0], 'DROP') && is(ts[1], 'TABLE')) {
      let i = 2;
      if (is(ts[i], 'IF')) i += 2;
      for (const part of splitTop(ts.slice(i))) {
        const n = readName(part, 0);
        if (n) this.tables.delete(keyOf(n.name));
      }
    }
  }

  private createTable(ts: Tok[], from: number, file: string | undefined, created: string[]) {
    let i = from;
    if (is(ts[i], 'IF')) i += 3;
    const named = readName(ts, i);
    if (!named) return;
    if (!this.tables.has(keyOf(named.name)) && this.tables.size >= MAX_TABLES) { this.truncated = true; return; }
    const table: DataTable = { name: named.name, columns: [], indexes: [] };
    if (file !== undefined) table.file = file;
    this.tables.set(keyOf(named.name), table);
    created.push(named.name);
    if (!isP(ts[named.next], '(')) { table.partial = true; return; }
    const close = closeOf(ts, named.next);
    const body = ts.slice(named.next + 1, close < 0 ? ts.length : close);
    if (close < 0) table.partial = true;
    for (const item of splitTop(body)) {
      if (!this.tableItem(table, item)) table.partial = true;
    }
  }

  /** One entry of a CREATE TABLE body. False when it could not be understood. */
  private tableItem(table: DataTable, item: Tok[]): boolean {
    if (item.length === 0) return true;
    const first = item[0];
    const keyword = first.k === 'word' ? first.v.toUpperCase() : '';
    const indexLike = (keyword === 'KEY' || keyword === 'INDEX') && (isP(item[1], '(') || (isName(item[1]) && isP(item[2], '(')));
    if (TABLE_LEVEL.has(keyword) || indexLike) {
      this.constraint(table, keyword === 'CONSTRAINT' ? item.slice(isName(item[1]) ? 2 : 1) : item);
      return true;
    }
    return this.column(table, item);
  }

  private column(table: DataTable, item: Tok[]): boolean {
    if (!isName(item[0])) return false;
    let i = 1;
    const type: Tok[] = [];
    while (i < item.length) {
      const t = item[i];
      if (t.k === 'word' && TYPE_STOP.has(t.v.toUpperCase())) break;
      if (isP(t, '(')) {
        const close = closeOf(item, i);
        const end = close < 0 ? item.length : close;
        const inner = splitTop(item.slice(i + 1, end)).map(render).join(', ');
        type.push({ k: 'word', v: `(${inner})` });
        i = close < 0 ? item.length : close + 1;
        continue;
      }
      if (!isName(t) && !isP(t, '[') && !isP(t, ']')) return false;
      type.push(t);
      i += 1;
    }
    if (type.length === 0 || !isName(type[0])) return false;
    const rest = item.slice(i);
    let notNull = false;
    let primaryKey = false;
    let references: DataColumn['references'];
    for (let k = 0; k < rest.length; k += 1) {
      if (is(rest[k], 'NOT') && is(rest[k + 1], 'NULL')) notNull = true;
      else if (is(rest[k], 'PRIMARY') && is(rest[k + 1], 'KEY')) primaryKey = true;
      else if (is(rest[k], 'REFERENCES')) {
        const target = readName(rest, k + 1);
        if (target) {
          const cols = nameList(rest, target.next);
          references = this.target(target.name, cols?.names[0]);
        }
      }
    }
    const typeText = type.map((t, n) => (t.v.startsWith('(') || t.v === '[' || t.v === ']' || n === 0 ? t.v : ` ${t.v}`)).join('');
    const column: DataColumn = { name: item[0].v, type: typeText, primaryKey, nullable: !(notNull || primaryKey) };
    if (references) column.references = references;
    const existing = table.columns.findIndex((c) => c.name === column.name);
    if (existing >= 0) table.columns[existing] = column;
    else table.columns.push(column);
    return true;
  }

  /** The table and column a foreign key points at; a missing column is the target's key. */
  private target(name: string, column: string | undefined, position = 0): { table: string; column: string } {
    const found = this.tables.get(keyOf(name));
    const key = found?.columns.filter((c) => c.primaryKey)[position]?.name;
    return { table: found?.name ?? name, column: column ?? key ?? '' };
  }

  /** PRIMARY KEY, FOREIGN KEY and the table-level entries that carry nothing the model shows. */
  private constraint(table: DataTable, ts: Tok[]) {
    if (is(ts[0], 'PRIMARY') && is(ts[1], 'KEY')) {
      for (const name of nameList(ts, 2)?.names ?? []) {
        const col = table.columns.find((c) => c.name === name);
        if (col) { col.primaryKey = true; col.nullable = false; }
      }
    } else if (is(ts[0], 'FOREIGN') && is(ts[1], 'KEY')) {
      const own = nameList(ts, 2);
      if (!own || !is(ts[own.next], 'REFERENCES')) return;
      const target = readName(ts, own.next + 1);
      if (!target) return;
      const theirs = target ? nameList(ts, target.next) : null;
      own.names.forEach((name, n) => {
        const col = table.columns.find((c) => c.name === name);
        if (col) col.references = this.target(target.name, theirs?.names[n], n);
      });
    }
  }

  private createIndex(ts: Tok[], from: number, unique: boolean) {
    let i = from;
    if (is(ts[i], 'CONCURRENTLY')) i += 1;
    if (is(ts[i], 'IF')) i += 3;
    let name = '';
    if (!is(ts[i], 'ON') && isName(ts[i])) { name = ts[i].v; i += 1; }
    if (!is(ts[i], 'ON')) return;
    i += 1;
    if (is(ts[i], 'ONLY')) i += 1;
    const target = readName(ts, i);
    if (!target) return;
    let open = target.next;
    while (open < ts.length && !isP(ts[open], '(')) open += 1;
    const close = closeOf(ts, open);
    if (close < 0) return;
    const table = this.tables.get(keyOf(target.name));
    if (!table) return;
    const cols = splitTop(ts.slice(open + 1, close)).map(render).join(', ');
    table.indexes.push(`${unique ? 'unique ' : ''}${name ? `${name} ` : ''}(${cols})`);
  }

  private alterTable(ts: Tok[]) {
    let i = 2;
    if (is(ts[i], 'IF')) i += 2;
    if (is(ts[i], 'ONLY')) i += 1;
    const named = readName(ts, i);
    const table = named ? this.tables.get(keyOf(named.name)) : undefined;
    if (!named || !table) return;
    for (const action of splitTop(ts.slice(named.next))) {
      let k = 0;
      if (is(action[0], 'ADD')) {
        k = 1;
        if (is(action[k], 'COLUMN')) k += 1;
        if (is(action[k], 'IF')) k += 3;
        if (is(action[k], 'CONSTRAINT')) this.constraint(table, action.slice(isName(action[k + 1]) ? k + 2 : k + 1));
        else if (TABLE_LEVEL.has(action[k]?.v.toUpperCase() ?? '')) this.constraint(table, action.slice(k));
        else this.column(table, action.slice(k));
      } else if (is(action[0], 'DROP') && is(action[1], 'COLUMN')) {
        k = 2;
        if (is(action[k], 'IF')) k += 2;
        const gone = action[k]?.v;
        table.columns = table.columns.filter((c) => c.name !== gone);
      }
    }
  }
}

/** Reads CREATE TABLE, CREATE INDEX, ALTER TABLE and DROP TABLE from SQL text, in order. Anything else is ignored. */
export function parseDdl(sql: string): { tables: DataTable[]; created: string[] } {
  const ddl = new Ddl();
  const created = ddl.apply(sql);
  return { tables: [...ddl.tables.values()], created };
}

// ------------------------------------------------------------------ Prisma schema

/** `model` blocks of a schema.prisma as tables: `@@map` names the table, relation fields are not columns. */
function parsePrisma(text: string, file: string): DataTable[] {
  const blocks = [...text.matchAll(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)].map((m) => ({ model: m[1], body: m[2] }));
  const tableOf = new Map(blocks.map((b) => [b.model, /@@map\(\s*"([^"]+)"\s*\)/.exec(b.body)?.[1] ?? b.model]));
  const tables: DataTable[] = [];
  for (const { model, body } of blocks) {
    const table: DataTable = { name: tableOf.get(model)!, columns: [], indexes: [], file };
    const relations: { fields: string[]; target: string; to: string[] }[] = [];
    for (const raw of body.split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (line === '') continue;
      if (line.startsWith('@@')) {
        const list = /\(\s*\[([^\]]*)\]/.exec(line)?.[1].split(',').map((s) => s.trim()).filter(Boolean) ?? [];
        if (line.startsWith('@@id')) for (const n of list) { const c = table.columns.find((x) => x.name === n); if (c) { c.primaryKey = true; c.nullable = false; } }
        if (line.startsWith('@@index')) table.indexes.push(`(${list.join(', ')})`);
        continue;
      }
      const field = /^(\w+)\s+(\w+)(\?|\[\])?(.*)$/.exec(line);
      if (!field) { table.partial = true; continue; }
      const [, name, base, mark = '', attrs] = field;
      if (tableOf.has(base)) {
        const rel = /@relation\([^)]*fields:\s*\[([^\]]*)\][^)]*references:\s*\[([^\]]*)\]/.exec(attrs);
        if (rel) relations.push({ fields: rel[1].split(',').map((s) => s.trim()), target: base, to: rel[2].split(',').map((s) => s.trim()) });
        continue;
      }
      const primaryKey = /@id\b/.test(attrs);
      table.columns.push({ name, type: mark === '[]' ? `${base}[]` : base, primaryKey, nullable: mark === '?' && !primaryKey });
    }
    for (const rel of relations) {
      rel.fields.forEach((f, n) => {
        const col = table.columns.find((c) => c.name === f);
        if (col) col.references = { table: tableOf.get(rel.target)!, column: rel.to[n] ?? '' };
      });
    }
    tables.push(table);
  }
  return tables;
}

// ------------------------------------------------------------------ files

const read = (file: string, limit = MAX_TEXT_BYTES): string | null => {
  try {
    return fs.statSync(file).size > limit ? null : fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
};

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The newest `<anything>-<stage>-vN.md` in docs/, else in the pipeline's own artifacts folder. */
function latestDocument(projectDir: string, stages: string[]): string | null {
  const pattern = new RegExp(String.raw`-(?:${stages.join('|')})-v(\d+)\.md$`);
  const folders = [LAYOUT.docs, ...stages.map((s) => `${LAYOUT.state}/artifacts/${s}`)];
  for (const folder of folders) {
    const found = listDir(path.join(projectDir, ...folder.split('/')))
      .map((name) => ({ name, version: Number(pattern.exec(name)?.[1] ?? -1) }))
      .filter((f) => f.version >= 0)
      .sort((a, b) => b.version - a.version || a.name.localeCompare(b.name));
    if (found.length > 0) return `${folder}/${found[0].name}`;
  }
  return null;
}

interface Found { sql: string[]; prisma: string[]; bpmn: string[]; classes: string[] }

/** Walks the project with the shared ignore rules, collecting only the files this model reads. */
function walk(projectDir: string): Found {
  const ignore = createIgnore(projectDir);
  const found: Found = { sql: [], prisma: [], bpmn: [], classes: [] };
  let count = 0;
  const visit = (rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(projectDir, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile())) continue;
      const entryRel = rel === '' ? e.name : `${rel}/${e.name}`;
      if (ignore.ignores(entryRel, e.isDirectory())) continue;
      count += 1;
      if (count > MAX_ENTRIES) return;
      if (e.isDirectory()) { visit(entryRel); continue; }
      const lower = e.name.toLowerCase();
      if (lower.endsWith('.sql') && /(^|\/)migrations?\//i.test(entryRel) && !entryRel.includes('/src/test/')) found.sql.push(entryRel);
      else if (lower === 'schema.prisma') found.prisma.push(entryRel);
      else if (lower.endsWith('.bpmn')) found.bpmn.push(entryRel);
      else if (/\.(java|kt|ts)$/.test(lower) && !entryRel.includes('/src/test/') && !/\.(test|spec|d)\.ts$/.test(lower) && !/Tests?\.(java|kt)$/.test(e.name)) found.classes.push(entryRel);
    }
  };
  visit('');
  return found;
}

/** Flyway `V1.2__x`, a numeric prefix, or a Prisma timestamp folder: the order a migration runs in. */
function versionOf(rel: string): number[] {
  const parts = rel.split('/');
  const name = parts[parts.length - 1];
  const candidate = name === 'migration.sql' ? parts[parts.length - 2] : name;
  const m = /^[Vv]?(\d+(?:[._]\d+)*)(?:__|_|-|\.|$)/.exec(candidate);
  return m ? m[1].split(/[._]/).map(Number) : [Number.POSITIVE_INFINITY];
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0 && !Number.isNaN(d)) return d;
  }
  return 0;
}

// ------------------------------------------------------------------ process side: plan table, bpmn, bindings

interface PlanRow { elements: string[]; className: string; reads: string[]; writes: string[] }

const clean = (cell: string) => cell.replace(/[`*]/g, '').trim();

/** Variable names in a Reads or Writes cell; "none", "header x" and prose are left out. */
function variablesIn(cell: string): string[] {
  const text = clean(cell).replace(/\([^)]*\)/g, ' ');
  if (/^(none|n\/a|-+|—|–|)$/i.test(text.trim())) return [];
  return text.split(/[,;]/).map((p) => p.trim()).filter((p) => /^[A-Za-z_][\w.-]*$/.test(p) && !/^header$/i.test(p));
}

/** Rows of the markdown table whose header has Reads and Writes columns (the backend plan's process-to-code table). */
function planRows(markdown: string): PlanRow[] {
  const rows: PlanRow[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim().startsWith('|')) continue;
    let end = i;
    while (end < lines.length && lines[end].trim().startsWith('|')) end += 1;
    const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    const header = cells(lines[i]).map((h) => clean(h).toLowerCase());
    const reads = header.findIndex((h) => h === 'reads');
    const writes = header.findIndex((h) => h === 'writes');
    if (reads >= 0 && writes >= 0) {
      const find = (re: RegExp, fallback: number) => { const n = header.findIndex((h) => re.test(h)); return n >= 0 ? n : fallback; };
      const element = find(/element|step/, 0);
      const klass = header.findIndex((h) => /worker|class|handler/.test(h));
      for (let r = i + 2; r < end; r += 1) {
        const row = cells(lines[r]);
        const names = clean(row[element] ?? '').split(/\s+\/\s+/).map((n) => n.trim()).filter(Boolean);
        if (names.length === 0) continue;
        rows.push({ elements: names, className: klass >= 0 ? clean(row[klass] ?? '') : '', reads: variablesIn(row[reads] ?? ''), writes: variablesIn(row[writes] ?? '') });
      }
    }
    i = end;
  }
  return rows;
}

const decode = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const squash = (text: string) => decode(text).replace(/\s+/g, ' ').trim().toLowerCase();
const TASKS = /^(task|serviceTask|userTask|sendTask|receiveTask|scriptTask|businessRuleTask|manualTask|callActivity|subProcess|adHocSubProcess|transaction)$/;

function bpmnElements(xml: string): { id: string; name: string }[] {
  const elements: { id: string; name: string }[] = [];
  for (const m of xml.matchAll(/<(?:[\w-]+:)?(\w+)\b([^>]*)>/g)) {
    if (!TASKS.test(m[1])) continue;
    const id = /\bid\s*=\s*"([^"]*)"/.exec(m[2])?.[1];
    const name = /\bname\s*=\s*"([^"]*)"/.exec(m[2])?.[1];
    if (id) elements.push({ id, name: name === undefined ? id : decode(name).replace(/\s+/g, ' ').trim() });
  }
  return elements;
}

function workerBindings(projectDir: string): { owningClass: string; bpmnElementId: string }[] {
  const dir = path.join(projectDir, LAYOUT.requirements);
  const file = listDir(dir).find((n) => n.endsWith('-design-bindings.json'));
  const text = file ? read(path.join(dir, file)) : null;
  try {
    const list = (JSON.parse(text ?? '') as { workerBindings?: unknown }).workerBindings;
    return (Array.isArray(list) ? list : []).flatMap((b: { owningClass?: unknown; bpmnElementId?: unknown }) =>
      typeof b?.owningClass === 'string' && typeof b?.bpmnElementId === 'string' ? [{ owningClass: b.owningClass, bpmnElementId: b.bpmnElementId }] : []);
  } catch {
    return [];
  }
}

interface Step { id: string; name: string }

/** The diagram steps behind one plan row: by name in the BPMN, and by the worker class in the bindings. */
function stepsOf(row: PlanRow, bpmn: { id: string; name: string }[], bindings: { owningClass: string; bpmnElementId: string }[]): Step[] {
  const byName = new Map(bpmn.map((e) => [squash(e.name), e.id]));
  const steps: Step[] = row.elements.map((name) => ({ id: byName.get(squash(name)) ?? '', name }));
  const bound = row.className === '' ? [] : bindings.filter((b) => new RegExp(`\\b${b.owningClass.split('.').pop()!.replace(/[^\w$]/g, '')}\\b`).test(row.className)).map((b) => b.bpmnElementId);
  const extra = [...new Set(bound)].filter((id) => !steps.some((s) => s.id === id));
  if (steps.length === 1 && steps[0].id === '' && extra.length === 1) steps[0].id = extra.shift()!;
  for (const id of extra) steps.push({ id, name: bpmn.find((e) => e.id === id)?.name ?? id });
  return steps;
}

function variablesOf(rows: PlanRow[]): DataVariable[] {
  const vars = new Map<string, DataVariable>();
  const note = (name: string, kind: 'writtenBy' | 'readBy', who: string[]) => {
    const v = vars.get(name) ?? { name, writtenBy: [], readBy: [] };
    vars.set(name, v);
    for (const w of who) if (!v[kind].includes(w)) v[kind].push(w);
  };
  for (const row of rows) {
    for (const name of row.reads) note(name, 'readBy', row.elements);
    for (const name of row.writes) note(name, 'writtenBy', row.elements);
  }
  return [...vars.values()];
}

function linksOf(tables: DataTable[], rows: PlanRow[], bpmn: { id: string; name: string }[], bindings: { owningClass: string; bpmnElementId: string }[]): DataLink[] {
  const links: DataLink[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    for (const row of rows) {
      const steps = stepsOf(row, bpmn, bindings);
      for (const access of ['reads', 'writes'] as const) {
        const hit = row[access].find((v) => sameName(v) === sameName(table.name));
        if (hit === undefined) continue;
        for (const step of steps) {
          const key = `${table.name}|${step.id || step.name}|${access}`;
          if (seen.has(key)) continue;
          seen.add(key);
          links.push({ table: table.name, elementId: step.id, elementName: step.name, access, inferred: hit !== table.name });
        }
      }
    }
  }
  return links;
}

// ------------------------------------------------------------------ the model

const SUFFIXES = /(repository|entity|dao|model)$/;

function classesOf(tables: DataTable[], files: string[]): DataClassFile[] {
  const out: DataClassFile[] = [];
  for (const table of tables) {
    for (const file of files) {
      const name = path.basename(file).replace(/\.[^.]+$/, '');
      if (sameName(name.toLowerCase().replace(SUFFIXES, '')) === sameName(table.name)) out.push({ table: table.name, name, file });
    }
  }
  return out;
}

const SQL_BLOCK = /```[ \t]*(?:sql|postgres|postgresql|pgsql|mysql|plpgsql)[ \t]*\r?\n([\s\S]*?)```/gi;

/**
 * The data model of one project folder. `source` is the migrations when the project has them, otherwise the database
 * design document, otherwise none; pass `'design'` to read the designed tables even when migrations exist.
 */
export function readDataModel(projectDir: string, _slug: string, prefer?: 'design'): DataModel {
  let truncated = false;
  const found = walk(projectDir);

  // The design: fenced sql blocks of the newest database design document.
  const designFile = latestDocument(projectDir, ['db-design']);
  const designText = designFile ? read(path.join(projectDir, ...designFile.split('/'))) : null;
  const design = new Ddl();
  if (designFile && designText) {
    design.apply([...designText.matchAll(SQL_BLOCK)].map((m) => m[1]).join('\n'));
    for (const t of design.tables.values()) t.file = designFile;
  }
  truncated ||= design.truncated;

  // The build: migrations in version order, then the Prisma schema for models no migration created.
  const built = new Ddl();
  const ordered = [...found.sql].sort((a, b) => compareVersions(versionOf(a), versionOf(b)) || a.localeCompare(b));
  const migrations: DataMigration[] = [];
  for (const file of ordered) {
    if (migrations.length >= MAX_MIGRATIONS) { truncated = true; break; }
    const sql = read(path.join(projectDir, ...file.split('/')), MAX_SQL_BYTES);
    if (sql === null) { truncated = true; continue; }
    migrations.push({ file, order: migrations.length + 1, tables: built.apply(sql, file) });
  }
  const schemaTables = found.prisma.flatMap((file) => {
    const text = read(path.join(projectDir, ...file.split('/')), MAX_SQL_BYTES);
    return text === null ? [] : parsePrisma(text, file);
  });
  for (const t of schemaTables) {
    if (built.tables.has(keyOf(t.name))) continue;
    if (built.tables.size >= MAX_TABLES) { truncated = true; break; }
    built.tables.set(keyOf(t.name), t);
  }
  truncated ||= built.truncated;

  const designTables = [...design.tables.values()];
  const builtTables = [...built.tables.values()];
  const hasBuild = migrations.length > 0 || schemaTables.length > 0;
  const source: DataModel['source'] = prefer !== 'design' && hasBuild ? 'migrations' : designTables.length > 0 ? 'design' : 'none';
  const tables = source === 'migrations' ? builtTables : source === 'design' ? designTables : [];

  const gaps: DataModel['gaps'] = { designedNotBuilt: [], builtNotDesigned: [] };
  if (hasBuild && designTables.length > 0) {
    const builtNames = new Set(builtTables.map((t) => sameName(t.name)));
    const designNames = new Set(designTables.map((t) => sameName(t.name)));
    gaps.designedNotBuilt = designTables.filter((t) => !builtNames.has(sameName(t.name))).map((t) => t.name);
    gaps.builtNotDesigned = builtTables.filter((t) => !designNames.has(sameName(t.name))).map((t) => t.name);
  }

  const planFile = latestDocument(projectDir, ['backend-plan', 'worker-plan']);
  const rows = planFile ? planRows(read(path.join(projectDir, ...planFile.split('/'))) ?? '') : [];
  const bpmnFile = [...found.bpmn].sort((a, b) => Number(b.startsWith('resources/')) - Number(a.startsWith('resources/')) || a.localeCompare(b))[0];
  const bpmn = bpmnFile ? bpmnElements(read(path.join(projectDir, ...bpmnFile.split('/'))) ?? '') : [];

  return {
    source,
    tables,
    links: tables.length > 0 && rows.length > 0 ? linksOf(tables, rows, bpmn, workerBindings(projectDir)) : [],
    migrations: source === 'migrations' ? migrations : [],
    classes: classesOf(tables, found.classes),
    gaps,
    variables: variablesOf(rows),
    truncated,
  };
}
