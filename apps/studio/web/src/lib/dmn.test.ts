// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { findDecision, pickDecision, readDecisions } from './dmn';

const NS = 'xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/"';
const file = (body: string) => `<?xml version="1.0"?><definitions ${NS} id="d" name="d" namespace="x">${body}</definitions>`;
const table = (id: string, name: string) => `<decision id="${id}" name="${name}"><decisionTable id="t_${id}"><input id="i"><inputExpression id="ie"><text>x</text></inputExpression></input><output id="o" name="y"/></decisionTable></decision>`;
const literal = (id: string, name: string, text: string) => `<decision id="${id}" name="${name}"><literalExpression id="l_${id}"><text>${text}</text></literalExpression></decision>`;

describe('readDecisions', () => {
  it('lists each decision with its id, name and whether it is a table or an expression', () => {
    const xml = file(table('a', 'Alpha') + literal('b', 'Beta', 'x + 1'));
    expect(readDecisions(xml)).toEqual([
      { id: 'a', name: 'Alpha', kind: 'table' },
      { id: 'b', name: 'Beta', kind: 'expression', text: 'x + 1' },
    ]);
  });

  it('marks a decision with neither as other, and returns nothing for text that is not XML', () => {
    expect(readDecisions(file('<decision id="c" name="Gamma"/>'))).toEqual([{ id: 'c', name: 'Gamma', kind: 'other' }]);
    expect(readDecisions('this is not xml <<<')).toEqual([]);
    expect(readDecisions('')).toEqual([]);
  });
});

describe('pickDecision', () => {
  const items = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }];
  it('finds the wanted decision by id first, then by name', () => {
    expect(pickDecision(items, 'b')).toBe(items[1]);
    expect(pickDecision(items, 'Alpha')).toBe(items[0]);
  });
  it('falls back to the first decision when nothing matches or nothing is wanted', () => {
    expect(pickDecision(items, 'zzz')).toBe(items[0]);
    expect(pickDecision(items, undefined)).toBe(items[0]);
    expect(pickDecision([], 'a')).toBeUndefined();
  });
});

describe('findDecision', () => {
  it('prefers a decision table over other decisions when nothing matches', () => {
    const all = [{ id: 'e', name: 'E', kind: 'expression' as const }, { id: 't', name: 'T', kind: 'table' as const }];
    expect(findDecision(all, 'nope')?.id).toBe('t');
    expect(findDecision(all, 'e')?.id).toBe('e');
  });
});
