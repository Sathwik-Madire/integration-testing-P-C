import { describe, expect, it } from 'vitest';
import { tokenize } from './highlight';

const kinds = (text: string, language: string) => tokenize(text, language).filter((t) => t.kind !== 'plain').map((t) => [t.kind, t.text]);
const only = (text: string, language: string, ...wanted: string[]) => kinds(text, language).filter(([k]) => wanted.includes(k as string));

describe('tokenize', () => {
  it('gives back the same text it was given, whatever the language', () => {
    const text = 'class A { // note\n  String s = "x\\"y"; /* a\n b */ int n = 42; }\n<a b="c"/> # x\n';
    for (const language of ['java', 'kt', 'ts', 'tsx', 'js', 'xml', 'json', 'yaml', 'properties', 'sql', 'md', 'sh', 'bat', 'text', 'py']) {
      expect(tokenize(text, language).map((t) => t.text).join('')).toBe(text);
    }
  });

  it('marks keywords, strings, numbers and comments in Java', () => {
    expect(only('public int n = 42; // count\nString s = "a";', 'java', 'keyword', 'number', 'comment', 'string')).toEqual([
      ['keyword', 'public'], ['keyword', 'int'], ['number', '42'], ['comment', '// count'], ['string', '"a"'],
    ]);
  });

  it('marks types, calls, annotations and punctuation in Java and Kotlin', () => {
    expect(only('@Override public String name() { return Other.make(x); }', 'java', 'type', 'function')).toEqual([
      ['type', '@Override'], ['type', 'String'], ['function', 'name'], ['type', 'Other'], ['function', 'make'],
    ]);
    expect(only('fun load(id: Long): User = repo.find(id)', 'kt', 'keyword', 'type', 'function')).toEqual([
      ['keyword', 'fun'], ['function', 'load'], ['type', 'Long'], ['type', 'User'], ['function', 'find'],
    ]);
    expect(only('a(b);', 'java', 'punct')).toEqual([['punct', '('], ['punct', ');']]);
  });

  it('colours TypeScript, TSX and JavaScript alike, with template strings', () => {
    const ts = 'export const App = (p: Props) => `hi ${p.name}`; // done';
    for (const language of ['ts', 'tsx', 'js', 'jsx']) {
      expect(only(ts, language, 'keyword', 'type', 'string', 'comment')).toEqual([
        ['keyword', 'export'], ['keyword', 'const'], ['type', 'App'], ['type', 'Props'], ['string', '`hi ${p.name}`'], ['comment', '// done'],
      ]);
    }
  });

  it('does not mistake a word that contains a keyword, or a keyword in a string, for one', () => {
    expect(only('interface x = "class"', 'java', 'keyword', 'string')).toEqual([['keyword', 'interface'], ['string', '"class"']]);
    expect(only('classify', 'java', 'keyword')).toEqual([]);
  });

  it('follows a block comment across lines, and one that never closes', () => {
    expect(only('a /* one\ntwo */ b', 'js', 'comment')).toEqual([['comment', '/* one\ntwo */']]);
    expect(only('a /* one\ntwo', 'js', 'comment')).toEqual([['comment', '/* one\ntwo']]);
  });

  it('marks XML tags, attributes, values, punctuation and comments', () => {
    expect(kinds('<!-- hi --><bpmn:task id="a"/>', 'xml')).toEqual([
      ['comment', '<!-- hi -->'], ['tag', '<bpmn:task'], ['attr', 'id'], ['punct', '='], ['string', '"a"'], ['punct', '/>'],
    ]);
    expect(only('<?xml version="1.0"?>', 'xml', 'tag', 'attr', 'punct')).toEqual([['tag', '<?xml'], ['attr', 'version'], ['punct', '='], ['punct', '?>']]);
    expect(only('</a>', 'xml', 'tag', 'punct')).toEqual([['tag', '</a'], ['punct', '>']]);
  });

  it('tells JSON keys from values', () => {
    expect(kinds('{"a": [1, "b", true, null]}', 'json')).toEqual([
      ['punct', '{'], ['attr', '"a"'], ['punct', ':'], ['punct', '['], ['number', '1'], ['punct', ','], ['string', '"b"'], ['punct', ','],
      ['keyword', 'true'], ['punct', ','], ['keyword', 'null'], ['punct', ']}'],
    ]);
  });

  it('marks YAML keys, values and comments, and properties keys', () => {
    expect(kinds('server:\n  port: 8080 # http\n  name: "x"\nok: true', 'yaml')).toEqual([
      ['attr', 'server'], ['attr', '  port'], ['number', '8080'], ['comment', '# http'], ['attr', '  name'], ['string', '"x"'], ['attr', 'ok'], ['keyword', 'true'],
    ]);
    expect(kinds('# note\nspring.port=8080', 'properties')).toEqual([['comment', '# note'], ['attr', 'spring.port']]);
    expect(only('- name: a', 'yaml', 'attr')).toEqual([['attr', '- name']]);
  });

  it('marks SQL keywords in any case, strings, numbers and comments', () => {
    expect(only("SELECT id FROM loan where amount > 10 -- big\n/* c */ ORDER BY id; 'x'", 'sql', 'keyword', 'number', 'comment', 'string')).toEqual([
      ['keyword', 'SELECT'], ['keyword', 'FROM'], ['keyword', 'where'], ['number', '10'], ['comment', '-- big'], ['comment', '/* c */'], ['keyword', 'ORDER'], ['keyword', 'BY'], ['string', "'x'"],
    ]);
  });

  it('marks Markdown headings, quotes, inline code and list markers', () => {
    expect(kinds('# Title\n> note\n- item with `code`\n1. next', 'md')).toEqual([
      ['tag', '# Title'], ['comment', '> note'], ['punct', '-'], ['string', '`code`'], ['punct', '1.'],
    ]);
  });

  it('marks shell variables, comments and keywords, and batch files', () => {
    expect(kinds('#!/bin/sh\nif [ -z "$HOME" ]; then echo ${NAME}; fi', 'sh')).toEqual([
      ['comment', '#!/bin/sh'], ['keyword', 'if'], ['punct', '['], ['string', '"$HOME"'], ['punct', '];'], ['keyword', 'then'], ['keyword', 'echo'],
      ['variable', '${NAME}'], ['punct', ';'], ['keyword', 'fi'],
    ]);
    expect(only('@echo off\nREM note\nset X=%PATH%\n:: other', 'bat', 'keyword', 'comment', 'variable')).toEqual([
      ['keyword', 'echo'], ['keyword', 'off'], ['comment', 'REM note'], ['keyword', 'set'], ['variable', '%PATH%'], ['comment', ':: other'],
    ]);
  });

  it('leaves plain text alone', () => {
    expect(kinds('if x // y # z', 'text')).toEqual([]);
  });

  it('leaves very large text unmarked so the page stays quick', () => {
    expect(tokenize('int x;'.repeat(60_000), 'java')).toHaveLength(1);
  });
});
