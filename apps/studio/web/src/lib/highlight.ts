/**
 * Syntax colouring for the code viewer, with no parser and no library: comments, strings, numbers, keywords, types,
 * calls, XML tags and attributes, object keys, punctuation, shell variables and Markdown headings. It is a lexer,
 * not a grammar, so it can be wrong at the edges (a regular expression literal, a nested template string), but
 * the runs always join back to exactly the text it was given.
 */
export type TokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'type' | 'function' | 'tag' | 'attr' | 'punct' | 'variable';
export interface Token {
  kind: TokenKind;
  text: string;
}

interface Syntax {
  line?: string;
  /** A pattern for a line comment that a fixed prefix cannot describe (batch files). */
  lineRe?: string;
  block?: [string, string];
  quotes: string;
  keywords?: Set<string>;
  /** Keywords are matched without regard to case (SQL, batch files). */
  ci?: boolean;
  numbers: boolean;
  tags?: boolean;
  /** Capitalised names are types, and a name followed by `(` is a call. */
  types?: boolean;
  /** `@Name` is an annotation or decorator. */
  annotations?: boolean;
  /** Keys at the start of a line, before `:` or `=` (YAML, properties). */
  keys?: boolean;
  /** Runs of these characters are punctuation. */
  punct?: string;
  variable?: string;
  markdown?: boolean;
}

const words = (list: string) => new Set(list.split(' '));
const C_FAMILY = words(
  'abstract as async await boolean break case catch class const continue data default do double else enum export extends false final finally float for fun ' +
    'function if implements import in instanceof int interface let long new null object override package private protected public return short static super ' +
    'switch this throw throws true try type typealias val var void when while yield',
);
const SCRIPT = words(
  'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass ' +
    'raise return True try while with yield',
);
const SHELL = words('if then else elif fi for while until do done case esac in function echo exit export local set return source unset readonly shift test');
const BATCH = words('if else for in do echo set setlocal endlocal goto call exit not exist errorlevel off on rem pause shift start cd mkdir del copy move type');
const SQL = words(
  'select from where and or not in is null like between join inner left right outer full cross on as group by order having limit offset insert into values update ' +
    'set delete create alter drop table index view unique primary key foreign references constraint default check add column distinct union all exists case when ' +
    'then else end asc desc begin commit rollback true false int integer bigint smallint varchar char text boolean date timestamp numeric decimal serial uuid ' +
    'if cascade with returning schema database',
);
const LITERALS = words('true false null');

const PUNCT_C = '[{}()\\[\\];,.:?!=+*%&|^~<>]+';
const PUNCT_DATA = '[{}\\[\\]:,]+';
const SCRIPTING: Omit<Syntax, 'quotes' | 'numbers'> = { line: '//', block: ['/*', '*/'], keywords: C_FAMILY, types: true, punct: PUNCT_C };

const SYNTAX: Record<string, Syntax> = {
  java: { ...SCRIPTING, quotes: '"\'', numbers: true, annotations: true },
  kt: { ...SCRIPTING, quotes: '"\'', numbers: true, annotations: true },
  js: { ...SCRIPTING, quotes: '"\'`', numbers: true },
  jsx: { ...SCRIPTING, quotes: '"\'`', numbers: true },
  ts: { ...SCRIPTING, quotes: '"\'`', numbers: true, annotations: true },
  tsx: { ...SCRIPTING, quotes: '"\'`', numbers: true, annotations: true },
  gradle: { ...SCRIPTING, quotes: '"\'', numbers: true },
  css: { block: ['/*', '*/'], quotes: '"\'', numbers: true, punct: '[{}();:,]+' },
  sql: { line: '--', block: ['/*', '*/'], quotes: '\'"', keywords: SQL, ci: true, numbers: true, punct: '[(),;.=<>*+]+' },
  json: { quotes: '"', keywords: LITERALS, numbers: true, punct: PUNCT_DATA },
  yaml: { line: '#', quotes: '"\'', keywords: LITERALS, numbers: true, keys: true, punct: '[\\[\\]{},]+' },
  properties: { line: '#', quotes: '', numbers: false, keys: true },
  toml: { line: '#', quotes: '"\'', keywords: LITERALS, numbers: true, keys: true, punct: '[\\[\\]{},=]+' },
  py: { line: '#', quotes: '"\'', keywords: SCRIPT, types: true, annotations: true, numbers: true, punct: PUNCT_C },
  sh: { line: '#', quotes: '"\'', keywords: SHELL, numbers: false, variable: '\\$\\{[^}\\n]*\\}|\\$[A-Za-z_]\\w*|\\$[0-9@#?*!$-]', punct: '[|&;<>(){}\\[\\]=]+' },
  bat: { lineRe: '(?:@?rem\\b|::)[^\\n]*', quotes: '"', keywords: BATCH, ci: true, numbers: false, variable: '%[^%\\s]+%|%~?\\d', punct: '[|&<>()]+' },
  xml: { block: ['<!--', '-->'], quotes: '"\'', numbers: false, tags: true, punct: '\\/?>|\\?>|=' },
  html: { block: ['<!--', '-->'], quotes: '"\'', numbers: false, tags: true, punct: '\\/?>|\\?>|=' },
  md: { quotes: '', numbers: false, markdown: true },
};

// Beyond this the colouring costs more than it helps, so the file is shown plain.
const MAX_HIGHLIGHTED = 200_000;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const compiled = new Map<string, RegExp>();
const COLON_AFTER = /\s*:/y;

function patternFor(language: string, syntax: Syntax): RegExp {
  const cached = compiled.get(language);
  if (cached) return cached;
  const parts: string[] = [];
  if (syntax.block) parts.push(`(?<comment>${escape(syntax.block[0])}[\\s\\S]*?(?:${escape(syntax.block[1])}|(?![\\s\\S])))`);
  if (syntax.line) parts.push(`(?<linecomment>${escape(syntax.line)}[^\\n]*)`);
  if (syntax.lineRe) parts.push(`(?<linecomment>${syntax.lineRe})`);
  if (syntax.markdown) {
    parts.push('(?<heading>^#{1,6}[ \\t].*)', '(?<quote>^>.*)', '(?<code>`[^`\\n]+`)', '(?<marker>^[ \\t]*(?:[-*+]|\\d+\\.)(?=[ \\t]))');
  }
  for (const q of syntax.quotes) {
    const body = q === '`' ? '[^`\\\\]' : `[^${q}\\\\\\n]`;
    parts.push(`(?<string${q === '"' ? 'd' : q === "'" ? 's' : 'b'}>${q}(?:\\\\[\\s\\S]|${body})*${q}?)`);
  }
  if (syntax.tags) parts.push('(?<tag></?[A-Za-z][\\w:.-]*|<[?!][A-Za-z][\\w-]*)', '(?<xattr>[A-Za-z_:][\\w:.-]*(?=\\s*=))');
  if (syntax.keys) parts.push('(?<key>^[ \\t]*(?:- )?[\\w.\\-/]+(?=[ \\t]*[:=]))');
  if (syntax.variable) parts.push(`(?<variable>${syntax.variable})`);
  if (syntax.annotations) parts.push('(?<annotation>@[A-Za-z_][\\w.]*)');
  parts.push('(?<word>[A-Za-z_$][\\w$]*)');
  if (syntax.numbers) parts.push('(?<number>\\b\\d[\\d_]*(?:\\.\\d+)?\\b)');
  if (syntax.punct) parts.push(`(?<punct>${syntax.punct})`);
  const regex = new RegExp(parts.join('|'), syntax.ci ? 'gmi' : 'gm');
  compiled.set(language, regex);
  return regex;
}

/** Splits text into runs to colour. The runs always join back to exactly the text that was given. */
export function tokenize(text: string, language: string): Token[] {
  const syntax = SYNTAX[language];
  if (!syntax || text.length > MAX_HIGHLIGHTED) return [{ kind: 'plain', text }];
  const tokens: Token[] = [];
  let at = 0;
  const push = (kind: TokenKind, start: number, end: number) => {
    if (end > start) tokens.push({ kind, text: text.slice(start, end) });
  };
  for (const match of text.matchAll(patternFor(language, syntax))) {
    const groups = match.groups ?? {};
    const start = match.index ?? 0;
    const end = start + match[0].length;
    let kind: TokenKind | null = null;
    if (groups.comment !== undefined || groups.linecomment !== undefined || groups.quote !== undefined) kind = 'comment';
    else if (groups.stringd !== undefined || groups.strings !== undefined || groups.stringb !== undefined) {
      COLON_AFTER.lastIndex = end;
      kind = (language === 'json' || language === 'yaml') && COLON_AFTER.test(text) ? 'attr' : 'string';
    } else if (groups.tag !== undefined || groups.heading !== undefined) kind = 'tag';
    else if (groups.xattr !== undefined || groups.key !== undefined) kind = 'attr';
    else if (groups.variable !== undefined) kind = 'variable';
    else if (groups.annotation !== undefined) kind = 'type';
    else if (groups.code !== undefined) kind = 'string';
    else if (groups.marker !== undefined || groups.punct !== undefined) kind = 'punct';
    else if (groups.number !== undefined) kind = 'number';
    else if (groups.word !== undefined) {
      const word = match[0];
      if (syntax.keywords?.has(syntax.ci ? word.toLowerCase() : word)) kind = 'keyword';
      else if (syntax.types && text[end] === '(') kind = 'function';
      else if (syntax.types && /^[A-Z]/.test(word)) kind = 'type';
    }
    if (kind === null || end === start) continue;
    push('plain', at, start);
    push(kind, start, end);
    at = end;
  }
  push('plain', at, text.length);
  return tokens;
}
