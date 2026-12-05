/**
 * The words a connector template says about itself, read from the template file and nothing else: its name and id, its description, its keywords and
 * category, and the labels of its groups and settings (a protocol shows in a setting label even when the name does not say it).
 * Relevance is worked out from this text, so no list of related words is kept anywhere. `applies` is the BPMN element types the template is for, which
 * says whether it sends data (a task) or waits for something (a start, boundary or intermediate catch event, or a receive task).
 */
export interface TemplateText {
  /** Name and id: what the connector is called. */
  head: string;
  /** Description, keywords and category: what its author says it does. */
  mid: string;
  /** Group and setting labels: what it asks for. Clipped, so one large template does not outweigh the others. */
  body: string;
  /**
   * The BPMN element types the template is made for: the one it creates by default (`elementType.value`) when it names one, else its `appliesTo`. A template for
   * an intermediate event can be switched between catching and throwing; what it creates by default is what it is for.
   */
  applies: string[];
}

const MAX_BODY = 6000;
const strings = (v: unknown): string[] => (typeof v === 'string' && v.trim() !== '' ? [v] : []);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function templateText(template: unknown): TemplateText {
  const t = object(template);
  const category = typeof t.category === 'string' ? t.category : object(t.category).name;
  const groups = list(t.groups).flatMap((g) => strings(object(g).label));
  const settings = list(t.properties).flatMap((p) => {
    const prop = object(p);
    return [...strings(prop.label), ...strings(prop.description), ...strings(prop.tooltip), ...list(prop.choices).flatMap((c) => strings(object(c).name))];
  });
  return {
    head: [...strings(t.name), ...strings(t.id)].join(' '),
    mid: [...strings(t.description), ...list(t.keywords).flatMap(strings), ...list(object(t.metadata).keywords).flatMap(strings), ...strings(category)].join(' '),
    body: [...groups, ...settings].join(' ').slice(0, MAX_BODY),
    applies: strings(object(t.elementType).value).length > 0 ? strings(object(t.elementType).value) : list(t.appliesTo).flatMap(strings),
  };
}

/**
 * The BPMN element types that wait for something to happen rather than do something. A template made only for these is an inbound connector; one
 * made for a task (or for no type that waits) sends data out. This is BPMN's own meaning of the element types, not a list of words.
 */
const WAITING = new Set(['bpmn:StartEvent', 'bpmn:IntermediateCatchEvent', 'bpmn:BoundaryEvent', 'bpmn:ReceiveTask']);

/** inbound: made only for elements that wait; outbound: for something that does work; unknown: the template's types are not known. */
export function directionOf(applies: string[]): 'inbound' | 'outbound' | 'unknown' {
  if (applies.length === 0) return 'unknown';
  return applies.every((a) => WAITING.has(a)) ? 'inbound' : 'outbound';
}
