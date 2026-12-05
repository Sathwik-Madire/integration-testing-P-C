export interface DmnDecision {
  id: string;
  name: string;
  /** A decision table, a single expression, or something else (for example a decision made only of other decisions). */
  kind: 'table' | 'expression' | 'other';
  /** The expression's text, for `kind: 'expression'`. */
  text?: string;
}

const children = (parent: Element, name: string) => [...parent.children].filter((c) => c.localName === name);

/** The decisions a DMN file declares, in file order. Text that is not DMN gives an empty list. */
export function readDecisions(xml: string): DmnDecision[] {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch {
    return [];
  }
  if (doc.getElementsByTagName('parsererror').length > 0) return [];
  return [...doc.getElementsByTagNameNS('*', 'decision')].map((d): DmnDecision => {
    const base = { id: d.getAttribute('id') ?? '', name: d.getAttribute('name') ?? '' };
    if (children(d, 'decisionTable').length > 0) return { ...base, kind: 'table' };
    const expression = children(d, 'literalExpression')[0];
    if (expression === undefined) return { ...base, kind: 'other' };
    return { ...base, kind: 'expression', text: children(expression, 'text')[0]?.textContent ?? '' };
  });
}

/** The decision a card is about: matched by id, then by name; the first one when nothing matches or none is named. */
export function pickDecision<T extends { id?: string; name?: string }>(items: T[], wanted: string | undefined): T | undefined {
  if (wanted === undefined || wanted === '') return items[0];
  return items.find((i) => i.id === wanted) ?? items.find((i) => i.name === wanted) ?? items[0];
}

/** `pickDecision` over a file's decisions, preferring decision tables when nothing matches the wanted one. */
export function findDecision(decisions: DmnDecision[], wanted: string | undefined): DmnDecision | undefined {
  return pickDecision([...decisions.filter((d) => d.kind === 'table'), ...decisions.filter((d) => d.kind !== 'table')], wanted);
}
