// A tolerant read of a BPMN diagram, shared by the build map and the test report. Nothing is validated.

const TASK_TYPES = new Set(['serviceTask', 'sendTask', 'receiveTask', 'scriptTask', 'userTask', 'businessRuleTask', 'callActivity', 'manualTask', 'task']);
const CONTAINERS = new Set(['subProcess', 'transaction', 'adHocSubProcess']);

export interface BpmnElement {
  id: string;
  name: string;
  type: string;
  isTask: boolean;
  jobType?: string;
  templateId?: string;
  decisionId?: string;
  hasScript?: boolean;
  calledElement?: string;
  /** The id of the subprocess this element sits in, when it sits in one. */
  parentId?: string;
}

/** True for a subprocess or transaction: a step that holds other steps. */
export const isContainer = (type: string) => CONTAINERS.has(type);

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const value = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : whole;
    }
    return entities[code.toLowerCase()] ?? whole;
  });

export function attributes(tag: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) found[m[1]] = decode(m[2] ?? m[3] ?? '');
  return found;
}

/** A tolerant read of the diagram: every element with an id, with the facts a task carries. Nothing is validated. */
export function parseBpmn(xml: string): BpmnElement[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const elements: BpmnElement[] = [];
  const open: (BpmnElement | null)[] = [];
  const tag = /<(\/?)([\w.-]+:)?([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (const m of text.matchAll(tag)) {
    const [, closing, , local, rest, selfClosing] = m;
    if (closing) {
      if (TASK_TYPES.has(local) || CONTAINERS.has(local)) open.pop();
      continue;
    }
    const attrs = attributes(rest);
    const top = open[open.length - 1] ?? null;
    const parentId = [...open].reverse().find((e) => e !== null && CONTAINERS.has(e.type))?.id;
    if (local === 'taskDefinition' && top) top.jobType = attrs.type;
    else if (local === 'calledDecision' && top) top.decisionId = attrs.decisionId;
    else if (local === 'script' && top && attrs.expression !== undefined) top.hasScript = true;
    if (TASK_TYPES.has(local) || CONTAINERS.has(local)) {
      let element: BpmnElement | null = null;
      if (attrs.id) {
        element = {
          id: attrs.id, name: (attrs.name ?? '').replace(/\s+/g, ' ').trim(), type: local, isTask: TASK_TYPES.has(local),
          templateId: attrs['zeebe:modelerTemplate'] || undefined, calledElement: attrs.calledElement || undefined, parentId,
        };
        elements.push(element);
      }
      if (!selfClosing) open.push(element);
    } else if (attrs.id && !local.startsWith('BPMN') && local !== 'definitions') {
      elements.push({ id: attrs.id, name: (attrs.name ?? '').replace(/\s+/g, ' ').trim(), type: local, isTask: false, parentId });
    }
  }
  return elements;
}
