import { describe, expect, it } from 'vitest';
import { firstSentence, kindWords, protects, took } from './testWords';

describe('protects', () => {
  it.each([
    ['Assign ticket worker', 'each background step does its job'],
    ['HTTP assignment adapter', 'connection to the outside system'],
    ['Process controller', 'requests to the application are answered'],
    ['Assignment service', 'business rules give the right result'],
    ['Audit event', 'every action is recorded'],
    ['Audit log service', 'every action is recorded'],
    ['Ticket repository', 'saved and read back'],
    ['Ticket form', 'screen shows what it should'],
    ['Something else', 'keeps working as designed'],
    ['', 'keeps working as designed'],
  ])('says what %s protects in one plain sentence', (name, words) => {
    const sentence = protects(name);
    expect(sentence).toContain(words);
    expect(sentence).toMatch(/^What this protects: .+\.$/);
  });
});

describe('kindWords', () => {
  it('names each kind in plain words and nothing for an unknown one', () => {
    expect(kindWords('happy-path')).toBe('Normal path');
    expect(kindWords('gateway-branch')).toBe('Decision branch');
    expect(kindWords('dmn-rule')).toBe('Business rule');
    expect(kindWords('error-boundary')).toBe('Error handling');
    expect(kindWords('negative')).toBe('Rejected case');
    expect(kindWords(undefined)).toBeNull();
  });
});

describe('took', () => {
  it('says a duration in words', () => {
    expect(took(0)).toBe('Ran in under a second');
    expect(took(340)).toBe('Ran in under a second');
    expect(took(1000)).toBe('Ran in 1 second');
    expect(took(1234)).toBe('Ran in 1.2 seconds');
    expect(took(12_000)).toBe('Ran in 12 seconds');
    expect(took(95_000)).toBe('Ran in 1 minute 35 seconds');
    expect(took(120_000)).toBe('Ran in 2 minutes');
  });
});

describe('firstSentence', () => {
  const long = 'A critical ticket is escalated at once. The on-call manager is told and the ticket is marked urgent for the whole team.';
  it('keeps a short text whole and shortens a long one to its first sentence', () => {
    expect(firstSentence('A complete ticket is routed. And assigned.')).toBe('A complete ticket is routed. And assigned.');
    expect(firstSentence(long)).toBe('A critical ticket is escalated at once.');
  });
  it('keeps a long text with one sentence whole, and ignores dots inside words', () => {
    const one = 'The requester sends version 2.5 of the form with every required field filled in by the support portal today';
    expect(firstSentence(one)).toBe(one);
  });
});
