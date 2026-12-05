import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { chosenProjectSlug, projectSlug } from '../src/slug.js';

describe('names a person chooses', () => {
  it.each([
    ['accented letters', 'Crédito Ñandú'],
    ['CJK', '贷款审批 Loan'],
    ['an emoji ZWJ sequence', 'Team 👩‍💻 Desk'],
    ['a Persian name with ZWNJ', 'می‌خواهم Desk'],
  ])('accepts %s', (_l, name) => {
    expect(() => chosenProjectSlug(name)).not.toThrow();
  });

  it.each([
    ['NUL', 'a\u0000b'], ['tab', 'a\tb'], ['new line', 'a\nb'], ['soft hyphen', 'a­b'], ['Arabic letter mark', 'a؜b'],
    ['zero-width space', 'a​b'], ['LRM', 'a‎b'], ['RLM', 'a‏b'], ['line separator', 'a b'], ['paragraph separator', 'a b'],
    ['bidi override', 'a‮b'], ['bidi embedding', 'a‪b'], ['word joiner', 'a⁠b'], ['bidi isolate', 'a⁧b'], ['byte-order mark', 'a﻿b'], ['tag character', 'a\u{E0041}b'],
  ])('refuses %s', (_l, name) => {
    expect(() => chosenProjectSlug(name)).toThrow(HttpError);
  });

  it('leaves names that are already stored alone, so a lookup keeps its old behaviour', () => {
    expect(() => projectSlug('Credit‮Desk 2')).not.toThrow();
  });
});
