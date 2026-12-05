import { describe, expect, it } from 'vitest';
import { gitDecision, parseGitignore } from '../src/ignore.js';

const decide = (rules: string, rel: string, isDir = false) => gitDecision(parseGitignore(rules), rel, isDir);

describe('the .gitignore subset', () => {
  const table: [string, string, string, boolean, boolean | null][] = [
    ['a plain name, at any depth', 'secret.txt', 'secret.txt', false, true],
    ['a plain name, at any depth', 'secret.txt', 'a/b/secret.txt', false, true],
    ['a plain name does not match a longer one', 'secret.txt', 'secret.txt.bak', false, null],
    ['blank and comment lines do nothing', '\n# secret.txt\n\n', 'secret.txt', false, null],
    ['a trailing slash matches folders only', 'cache/', 'cache', true, true],
    ['a trailing slash matches folders only', 'cache/', 'cache', false, null],
    ['an extension glob', '*.ext', 'x/y.ext', false, true],
    ['an extension glob stops at the dot', '*.ext', 'y.ext2', false, null],
    ['a question mark is one character', 'a?c.txt', 'abc.txt', false, true],
    ['a question mark is not a slash', 'a?c.txt', 'a/c.txt', false, null],
    ['a character class', 'f[0-2].txt', 'f1.txt', false, true],
    ['a negated character class', 'f[!0-2].txt', 'f1.txt', false, null],
    ['a leading slash anchors to the file folder', '/top.txt', 'top.txt', false, true],
    ['a leading slash anchors to the file folder', '/top.txt', 'a/top.txt', false, null],
    ['an inner slash anchors too', 'docs/out.txt', 'docs/out.txt', false, true],
    ['an inner slash anchors too', 'docs/out.txt', 'x/docs/out.txt', false, null],
    ['a leading double star matches at any depth', '**/gen', 'a/b/gen', true, true],
    ['a trailing double star matches everything inside', 'gen/**', 'gen/a/b.txt', false, true],
    ['a middle double star matches zero or more folders', 'a/**/z.txt', 'a/z.txt', false, true],
    ['a middle double star matches zero or more folders', 'a/**/z.txt', 'a/b/c/z.txt', false, true],
    ['a later negation re-includes', '*.log\n!keep.log', 'keep.log', false, false],
    ['a later negation re-includes', '*.log\n!keep.log', 'other.log', false, true],
    ['the last matching rule wins', '!keep.log\n*.log', 'keep.log', false, true],
    ['regex characters in a name are literal', 'a+b(1).txt', 'a+b(1).txt', false, true],
    ['windows line endings', '*.log\r\nout/\r\n', 'x.log', false, true],
  ];
  it.each(table)('%s: %s vs %s', (_label, rules, rel, isDir, expected) => {
    expect(decide(rules, rel, isDir)).toBe(expected);
  });
});
