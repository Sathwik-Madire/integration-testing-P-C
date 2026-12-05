import type { DataColumn, DataLink, DataTable, DataVariable } from '../../../shared/types';
import { humanize, joinWords, lowerFirst, singular } from './plainNames';

// Sentences about a project's data, built only from what the files say. Nothing here invents a meaning for a name.

/** "a, b, c and 2 more": the first few in words, the rest counted. */
export function listWithMore(items: string[], max = 4): string {
  if (items.length <= max) return joinWords(items);
  return `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
}

/** A table or column name as it reads inside a sentence: "ticket_events" becomes "ticket events". */
const inSentence = (name: string) => lowerFirst(humanize(name));

/** What a table holds, in words: "ID, requester name and status". Empty when no column could be read. */
export function holds(columns: DataColumn[], max = 6): string {
  return listWithMore(columns.map((c) => inSentence(c.name)), max);
}

/** One sentence per table a foreign key points at: "Each ticket event belongs to one ticket." */
export function belongsTo(table: DataTable): string[] {
  const own = singular(humanize(table.name));
  const targets = [...new Set(table.columns.flatMap((c) => (c.references ? [c.references.table] : [])))];
  return targets.map((target) => (target.toLowerCase() === table.name.toLowerCase()
    ? `Each ${own} can point to another ${own}.`
    : `Each ${own} belongs to one ${singular(humanize(target))}.`));
}

/** What a database change does, from the tables it creates. */
export function createsSentence(tables: string[]): string {
  return tables.length === 0 ? 'Changes what is already stored.' : `Creates ${joinWords(tables.map(inSentence))}.`;
}

/** The differences between the design and the build, one plain sentence each. */
export function gapSentences(gaps: { designedNotBuilt: string[]; builtNotDesigned: string[] }): string[] {
  const sentences: string[] = [];
  if (gaps.designedNotBuilt.length > 0) {
    sentences.push(`The design includes ${joinWords(gaps.designedNotBuilt.map(inSentence))}, but the build does not create ${gaps.designedNotBuilt.length === 1 ? 'it' : 'them'} yet.`);
  }
  if (gaps.builtNotDesigned.length > 0) {
    sentences.push(`The build creates ${joinWords(gaps.builtNotDesigned.map(inSentence))}, which the design does not mention.`);
  }
  return sentences;
}

/** Which process steps write and read a table. A step matched by name alone is only said to probably use it. */
export function usedBySentences(links: DataLink[]): string[] {
  const names = (access: DataLink['access'], inferred: boolean) => [...new Set(links.filter((l) => l.access === access && l.inferred === inferred).map((l) => l.elementName))];
  const sure = [
    ...(names('writes', false).length > 0 ? [`Written by ${listWithMore(names('writes', false))}`] : []),
    ...(names('reads', false).length > 0 ? [`${names('writes', false).length > 0 ? 'read' : 'Read'} by ${listWithMore(names('reads', false))}`] : []),
  ];
  const maybe = [...new Set([...names('writes', true), ...names('reads', true)])];
  return [
    ...(sure.length > 0 ? [`${sure.join('; ')}.`] : []),
    ...(maybe.length > 0 ? [`Probably ${sure.length > 0 ? 'also ' : ''}used by ${listWithMore(maybe)}.`] : []),
  ];
}

/** Who sets a piece of information and who uses it, or null when the plan says neither. */
export function variableLine(variable: DataVariable): string | null {
  const set = variable.writtenBy.length > 0 ? `Set by ${listWithMore(variable.writtenBy)}` : '';
  const used = variable.readBy.length > 0 ? `${set === '' ? 'Used' : 'used'} by ${listWithMore(variable.readBy)}` : '';
  const line = [set, used].filter(Boolean).join('; ');
  return line === '' ? null : `${line}.`;
}
