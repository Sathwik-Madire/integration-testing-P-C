import { describe, expect, it } from 'vitest';
import type { DataColumn, DataLink, DataTable } from '../../../shared/types';
import { belongsTo, createsSentence, gapSentences, holds, listWithMore, usedBySentences, variableLine } from './dataWords';

const col = (name: string, extra: Partial<DataColumn> = {}): DataColumn => ({ name, type: 'TEXT', primaryKey: false, nullable: true, ...extra });
const table = (name: string, columns: DataColumn[]): DataTable => ({ name, columns, indexes: [] });
const link = (access: 'reads' | 'writes', elementName: string, inferred = false): DataLink => ({ table: 't', elementId: 'x', elementName, access, inferred });

describe('listWithMore', () => {
  it.each([
    [[], 4, ''],
    [['a'], 4, 'a'],
    [['a', 'b'], 4, 'a and b'],
    [['a', 'b', 'c'], 4, 'a, b and c'],
    [['a', 'b', 'c', 'd', 'e', 'f'], 4, 'a, b, c, d and 2 more'],
    [['a', 'b', 'c', 'd', 'e'], 4, 'a, b, c, d and 1 more'],
  ])('writes %j (max %i) as %j', (items, max, expected) => {
    expect(listWithMore(items, max)).toBe(expected);
  });
});

describe('holds', () => {
  it('names the columns in words and keeps acronyms', () => {
    expect(holds([col('id'), col('requester_name'), col('ticket_id')])).toBe('ID, requester name and ticket ID');
  });
  it('counts what it does not name', () => {
    expect(holds(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n) => col(n)))).toBe('a, b, c, d, e, f and 2 more');
  });
  it('is empty when no column could be read', () => {
    expect(holds([])).toBe('');
  });
});

describe('belongsTo', () => {
  const tickets = table('tickets', [col('id')]);
  it('says each row belongs to one row of the table a foreign key points at', () => {
    const events = table('ticket_events', [col('id'), col('ticket_id', { references: { table: 'tickets', column: 'id' } })]);
    expect(belongsTo(events)).toEqual(['Each ticket event belongs to one ticket.']);
    expect(belongsTo(tickets)).toEqual([]);
  });
  it('says it once for two keys to the same table, and in words for a table that points at itself', () => {
    const notes = table('notes', [col('a_id', { references: { table: 'tickets', column: 'id' } }), col('b_id', { references: { table: 'tickets', column: 'id' } })]);
    expect(belongsTo(notes)).toEqual(['Each note belongs to one ticket.']);
    const people = table('people', [col('manager_id', { references: { table: 'people', column: 'id' } })]);
    expect(belongsTo(people)).toEqual(['Each person can point to another person.']);
  });
});

describe('createsSentence', () => {
  it('names the tables a database change creates', () => {
    expect(createsSentence(['tickets', 'ticket_events'])).toBe('Creates tickets and ticket events.');
    expect(createsSentence(['tickets'])).toBe('Creates tickets.');
  });
  it('says it changes what is already stored when it creates nothing', () => {
    expect(createsSentence([])).toBe('Changes what is already stored.');
  });
});

describe('gapSentences', () => {
  it('says what the design has that the build lacks, and the other way round', () => {
    expect(gapSentences({ designedNotBuilt: ['audit_events'], builtNotDesigned: [] })).toEqual(['The design includes audit events, but the build does not create it yet.']);
    expect(gapSentences({ designedNotBuilt: ['audit_events', 'agents'], builtNotDesigned: ['notes'] })).toEqual([
      'The design includes audit events and agents, but the build does not create them yet.',
      'The build creates notes, which the design does not mention.',
    ]);
    expect(gapSentences({ designedNotBuilt: [], builtNotDesigned: [] })).toEqual([]);
  });
});

describe('usedBySentences', () => {
  it('says which steps write and read a table, and which only probably do', () => {
    expect(usedBySentences([link('writes', 'Assign ticket'), link('reads', 'Log it'), link('reads', 'Notify', true)])).toEqual([
      'Written by Assign ticket; read by Log it.',
      'Probably also used by Notify.',
    ]);
    expect(usedBySentences([link('reads', 'Log it')])).toEqual(['Read by Log it.']);
    expect(usedBySentences([link('reads', 'Log it', true), link('writes', 'Log it', true)])).toEqual(['Probably used by Log it.']);
    expect(usedBySentences([])).toEqual([]);
  });
});

describe('variableLine', () => {
  it('says only what is known about who sets and who uses a piece of information', () => {
    expect(variableLine({ name: 'ticket', writtenBy: ['Validate ticket'], readBy: ['Ticket triage', 'Ticket assignment'] })).toBe('Set by Validate ticket; used by Ticket triage and Ticket assignment.');
    expect(variableLine({ name: 'ticket', writtenBy: [], readBy: ['Assign ticket'] })).toBe('Used by Assign ticket.');
    expect(variableLine({ name: 'ticket', writtenBy: ['Assign ticket'], readBy: [] })).toBe('Set by Assign ticket.');
    expect(variableLine({ name: 'ticket', writtenBy: [], readBy: [] })).toBeNull();
  });
});
