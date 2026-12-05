// Turns the names a project is built from (classes, variables, tables, columns) into words a person reads.

/** Words that are always written in capitals, whatever case the source used ("Http" and "http" become "HTTP"). */
const ACRONYMS = new Set([
  'http', 'https', 'api', 'sla', 'id', 'ids', 'dmn', 'bpmn', 'url', 'uri', 'sql', 'ui', 'json', 'xml', 'rest', 'db',
  'csv', 'pdf', 'sso', 'jwt', 'uuid', 'dto', 'smtp', 'sms', 'ssl', 'tls', 'ftp', 'cpu', 'pii', 'crm', 'erp', 'hr',
]);

const hasLower = (text: string) => /\p{Ll}/u.test(text);
const upperFirst = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** The last dotted segment: "a.b.C" becomes "C". */
const lastSegment = (name: string) => name.split('.').filter((part) => part.trim() !== '').pop() ?? '';

function wordsOf(name: string): string[] {
  const words: string[] = [];
  for (const chunk of name.split(/[\s_-]+/)) {
    const parts = chunk.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{N}+|\p{L}+/gu) ?? [];
    const chunkWords: string[] = [];
    for (const part of parts) {
      // Digits stay with the word they follow: "V2", "ticket2". After a separator they stand alone: "level 2".
      if (/^\p{N}+$/u.test(part) && chunkWords.length > 0) chunkWords[chunkWords.length - 1] += part;
      else chunkWords.push(part);
    }
    words.push(...chunkWords);
  }
  return words;
}

/** "assignmentStatus" and "assignment_status" become "Assignment status"; acronyms keep their capitals; a package prefix is dropped. */
export function humanize(name: string): string {
  const own = lastSegment(name.trim());
  const mixedCase = hasLower(own);
  const words = wordsOf(own).map((word) => {
    if (ACRONYMS.has(word.toLowerCase()) || /^\p{L}\d+$/u.test(word)) return word.toLocaleUpperCase();
    if (mixedCase && /^\p{Lu}{2,}$/u.test(word)) return word;
    return word.toLocaleLowerCase();
  });
  return upperFirst(words.join(' '));
}

/** What a test suite checked: the same words, without the "Test" or "Tests" that only says it is a test. */
export function humanizeCheck(name: string): string {
  const own = lastSegment(name.trim().replace(/\.(test|spec)\.[A-Za-z]+$/, ''));
  const stripped = own.replace(/(?<=[\p{L}\p{N}])Tests?$/u, '').replace(/(?<=\p{Ll})IT$/u, '');
  return humanize(stripped === '' ? own : stripped);
}

const IRREGULAR: Record<string, string> = { people: 'person', children: 'child', men: 'man', women: 'woman', data: 'data' };

/** "Ticket events" becomes "ticket event", for a sentence like "Each ticket event belongs to one ticket". */
export function singular(words: string): string {
  const lower = lowerFirst(words);
  const parts = lower.split(' ');
  const last = parts[parts.length - 1] ?? '';
  let one = IRREGULAR[last.toLowerCase()] ?? last;
  if (one !== last) return [...parts.slice(0, -1), one].join(' ');
  if (/[^aeiou]ies$/i.test(last)) one = last.replace(/ies$/i, 'y');
  else if (/(ss|us|is)$/i.test(last)) one = last;
  else if (/(sses|uses|xes|ches|shes|zes)$/i.test(last)) one = last.replace(/es$/i, '');
  else if (/ses$/i.test(last)) one = last.replace(/s$/i, '');
  else if (/s$/i.test(last) && last.length > 2) one = last.slice(0, -1);
  parts[parts.length - 1] = one;
  return parts.join(' ');
}

/** Lowers the first letter of a sentence fragment, except for an acronym. */
export function lowerFirst(text: string): string {
  const first = text.split(' ')[0] ?? '';
  return /^\p{Lu}{2,}\d*$/u.test(first) || /^\p{L}\d+$/u.test(first) ? text : text.charAt(0).toLocaleLowerCase() + text.slice(1);
}

/** "a, b and c". */
export function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const FILE_NAME = /\b([\w-]+)\.(?:json|bpmn|dmn|form|xml|ya?ml|java|tsx?|md)\b/g;
const CODE_TOKEN = /\b[a-z]+(?:_[a-z0-9]+)+\b|\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g;

/**
 * A sentence a tool wrote, with the code words in it turned into words: a tag becomes "the setting", a file name "the ... file", a
 * namespace prefix goes, and snake_case and camelCase read as plain words. The exact text belongs in a closed "Technical details".
 */
export function plainText(text: string): string {
  return text
    .replace(/<[^<>]*>/g, 'the setting')
    .replace(FILE_NAME, (_all, stem: string) => `the ${humanize(stem).toLocaleLowerCase()} file`)
    .replace(/\b[A-Za-z]+:([A-Za-z]\w*)/g, '$1')
    .replace(CODE_TOKEN, (token) => humanize(token).toLocaleLowerCase());
}
