import type { CamundaElement, MigrationStatus, PegaMigrationReport } from '../../../../shared/pega-migration-report';

/** One line per result, for the legend at the top of the report. No result is ever shown as a bare "difference": the line says what is different. */
export const RESULT_MEANING: Record<MigrationStatus, string> = {
  migrated: 'Same as Pega: it was carried over into Camunda exactly as it is in Pega.',
  difference: 'Changed: it was carried over, but it works differently in Camunda. The line next to it says exactly what is different.',
  yet_to_migrate: 'Not done yet: it is not in the Camunda process yet.',
  not_migrated: 'Not carried over: it is deliberately left out. The line next to it says why.',
  decision: 'Needs your decision: we cannot tell what is right without you.',
};

/** The plain meaning of each result, as a count label (for example "4 same as Pega"). */
export const COUNT_WORDS: Record<MigrationStatus, string> = {
  migrated: 'same as Pega', difference: 'changed (see what is different)', yet_to_migrate: 'not done yet', not_migrated: 'not carried over', decision: 'needs your decision',
};

/** The short word on a result chip. Results with a labelled line of their own (a difference, not carried over, a decision) show no chip word. */
export const CHIP_WORD: Record<MigrationStatus, string> = { migrated: 'Carried over as is', difference: '', yet_to_migrate: 'Not done yet', not_migrated: '', decision: '' };

/** The labelled line that carries the exact difference, the reason or the question. */
export const LINE_LABEL: Record<Exclude<MigrationStatus, 'migrated'>, string> = {
  difference: 'What is different:', yet_to_migrate: 'Not done yet:', not_migrated: 'Not carried over:', decision: 'Needs your decision:',
};

const TAG = /\s*\[\s*(?:plan decision|plan assumption|assumption|decision|open question|conflict)[^\]]*\]\s*/gi;
/** Internal pointers into the plan or interview: "plan decision Q5", "interview decision 1", "conflict C2", "plan section 4.1", "element 4". */
const PTR = String.raw`(?:(?:plan|interview)\s+)?(?:decision|assumption|conflict|question)\s+[QAC]?\d+|(?:plan\s+)?section\s+\d+(?:\.\d+)*|element\s+\d+`;
const PTR_LIST = new RegExp(String.raw`(?:\b(?:the|a|an)\s+)?(?<![A-Za-z0-9_])(?:${PTR})(?:\s*(?:,|;|&|\band\b)\s*(?:${PTR}))*`, 'gi');
const REF_BARE = /(?<![A-Za-z0-9_])[QAC]\d{1,3}(?![A-Za-z0-9_])/g;
const PLAN_MARK = /\(\s*plan\s*(?:[,;]\s*)?/gi;
/** A pointer that is the subject of a sentence ("plan decision Q5 sends ...") is replaced by these words, so the sentence still reads. */
export const POINTER_SUBJECT = 'the design';
const NOT_A_VERB = /^\s+(?!(?:and|or|but|so|in|of|to|for|on|at|by|with|as)\b)[a-z]/;
const FOUR_EYES_CHECK = /(?:\b(?:a|an|the)\s+)?four[- ]eyes\s+(?:execution\s+|task\s+)?listeners?/gi;
const FOUR_EYES_CHECK_WORDS = 'the automatic check that the checker is a different person than the maker';
const ID_PREFIX = String.raw`(?:(?:Service|User|Script|Send|Receive|Manual|BusinessRule|Call)Task|(?:Start|End|Boundary|IntermediateCatch|IntermediateThrow)Event|(?:Exclusive|Inclusive|Parallel|EventBased)?Gateway|Flow|Activity|SubProcess|Process|Event|Task)_\w+`;
const ID_IN_PARENS = new RegExp(String.raw`\s*\(\s*${ID_PREFIX}(?:\s*[,;]\s*${ID_PREFIX})*\s*\)`, 'g');
const ID_WITH_ARTICLE = new RegExp(String.raw`(?:(?<![A-Za-z0-9])(the|a|an)\s+)?(?<![A-Za-z0-9])${ID_PREFIX}`, 'gi');
const CAMEL = /[A-Z]+(?![a-z])|[A-Z][a-z]+|[a-z]+/g;
/** A variable, counter, field or property named in prose, and any camelCase or snake_case identifier left over: technical, not business wording. */
const CAMEL_ID = String.raw`[a-z]+(?:[A-Z][a-z0-9]+)+`;
const PASCAL_ID = String.raw`(?:[A-Z][a-z0-9]+){2,}`;
const NAMED_VARIABLE_PAREN = /\s*\(\s*(?:counter|variable|field|property|attribute|flag)\s+[^)]*\)/gi;
const NAMED_VARIABLE = new RegExp(String.raw`(?:\b(?:the\s+)?(?:counter|variable|field|property|attribute)\s+)\.?(?:${CAMEL_ID}|${PASCAL_ID}|[a-z]+_\w+|\.[A-Za-z]\w*)\b`, 'gi');
const IDENTIFIER = new RegExp(String.raw`(?<![A-Za-z0-9_\u201c])(?:${CAMEL_ID}|${PASCAL_ID}|[a-z]+_[a-z0-9_]+)(?![A-Za-z0-9_\u201d])`, 'g');
const ALL_CAPS = /(?<![A-Za-z0-9_])[A-Z]{8,}(?![A-Za-z0-9_])/g;
/** Technical words a business user does not read, replaced by plain ones. The one table; longer phrases come first. */
export const JARGON: readonly (readonly [RegExp, string])[] = [
  [/\b(?:incoming|inbound) (?:sequence )?flows?\b/gi, 'path coming in'],
  [/\b(?:outgoing|outbound) (?:sequence )?flows?\b/gi, 'path going out'],
  [/\bsequence flows?\b/gi, 'path'],
  [/\bsub-?flows?\b/gi, 'separate flow'],
  [/\b(?:exclusive|inclusive|parallel) gateways?\b/gi, 'choice between paths'],
  [/\bgateways?\b/gi, 'choice between paths'],
  [/\b(?:execution |task )?listeners?\b/gi, 'automatic check'],
  [/\bdelegates?\b/gi, 'automatic step'],
  [/\bservice tasks?\b/gi, 'automatic step'],
  [/\bBPMN\b/g, 'process diagram'],
];
const DOUBLE_ARTICLE = /\b(?:a|an|the)\s+(the|a|an)\b/gi;
const LEADING_CONJUNCTION = /^(?:and|but|or|so|then)\b[\s;,:]*/i;
const LEFTOVER = /[A-Za-z0-9]+_[A-Za-z0-9_]+|(?<![A-Za-z0-9])[QAC]\d+(?![A-Za-z0-9])|\b(?:plan decision|interview decision|plan section|assumption|conflict)\b|\belement\s+\d|\(\s*plan\b|\{\{|\$\{/i;
/** Wording that shows a removal left a hole: a dangling article or preposition, a stray bracket or mark. */
const BROKEN = /\b(?:a|an|the)\s+(?:a|an|the)\b|\b(?:is|are|of|to|and|or|with|by|as|for|from|the|a|an)\s*[.,;)]|\bthe\s+(?:ends|is|are)\b|\(\s*[;,:]|\(\s*\)|\s[,;.:)]|[;,]\s*[;,]|\.\s*[;,]/i;
export const MIN_PLAIN = 4;

const flat = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const titleCase = (w: string): string => w.charAt(0) + w.slice(1).toLowerCase();

/** The readable names of the Pega workflows by flattened name, so an ALL-CAPS rule name can be shown as its flow name (CLAIMINTAKE becomes Claim Intake). */
export const workflowNames = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((n) => n.replace(/\s*\([^)]*\)/g, '').trim()).filter((n) => n !== '').map((n) => [flat(n), n]));

/** Punctuation and grammar left behind by the removals: empty brackets, marks beside brackets, doubled or spaced marks, a leading conjunction, a small first letter. */
export function tidy(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i += 1) out = out.replace(/\(\s*[;,:]+\s*/g, '(').replace(/\s*\(\s*\)/g, '');
  out = out.replace(/[;,:]\s*\)/g, ')').replace(/\(\s+/g, '(').replace(DOUBLE_ARTICLE, (_m, second: string) => second)
    .replace(/\s+([,.;:)])/g, '$1').replace(/([,;:])(?:\s*[,;:])+/g, '$1').replace(/\.\s*[,;:]+/g, '.');
  out = out.replace(/\s+/g, ' ').replace(/^[\s;,:]+|[\s;,:]+$/g, '');
  for (let prev = ''; prev !== out;) { prev = out; out = out.replace(LEADING_CONJUNCTION, '').replace(/^[\s;,:]+/, ''); }
  return out.replace(/(^|[.!?]\s+)([a-z])/g, (_m, lead: string, c: string) => lead + c.toUpperCase());
}

/** A reason from the mapping or the person's plan in words a business user reads: pointers into the plan or interview, ids and technical words removed or rewritten, Pega rule names and "four-eyes" explained, stray punctuation and a leading "and" cleaned. */
export function plainReason(text: string | null | undefined, names: Record<string, string> = {}): string {
  let out = (text ?? '')
    .replace(TAG, ' ')
    .replace(PTR_LIST, (m: string, offset: number, whole: string) => (NOT_A_VERB.test(whole.slice(offset + m.length)) ? POINTER_SUBJECT : ''))
    .replace(REF_BARE, '')
    .replace(PLAN_MARK, '(')
    .replace(FOUR_EYES_CHECK, FOUR_EYES_CHECK_WORDS)
    .replace(/(?:the )?four[- ]eyes(?: principle| check| rule)?/gi, 'the rule that the checker must be a different person than the maker')
    .replace(/(?<![A-Za-z])p[xyz][A-Z]\w*/g, 'a standard Pega rule')
    .replace(ID_IN_PARENS, '')
    .replace(ID_WITH_ARTICLE, (m: string, article: string | undefined) => {
      const tail = m.slice(article ? m.search(/\S+$/) : 0).split('_').slice(1).join('_');
      return /\d/.test(tail) ? '' : `${article ? `${article} ` : ''}\u201c${(tail.replace(/_/g, ' ').match(CAMEL) ?? []).join(' ').toLowerCase()}\u201d`;
    })
    .replace(NAMED_VARIABLE_PAREN, '')
    .replace(NAMED_VARIABLE, '')
    .replace(IDENTIFIER, '')
    .replace(ALL_CAPS, (w: string) => names[flat(w)] ?? titleCase(w));
  for (const [pattern, words] of JARGON) out = out.replace(pattern, words);
  return tidy(out);
}

/** True when the wording says something and holds no id, pointer, template mark or hole left by a removal. */
export const MIN_WORDS_AROUND_NAME = 3;
export const isPlain = (text: string): boolean => {
  if (text.length < MIN_PLAIN || LEFTOVER.test(text) || BROKEN.test(text) || new RegExp(ALL_CAPS.source).test(text)) return false;
  // A sentence that is only a name taken from an id says nothing: it needs words of its own around the quoted name.
  return !text.includes('“') || text.replace(/“[^”]*”/g, '').split(/\s+/).filter(Boolean).length >= MIN_WORDS_AROUND_NAME;
};

const PEGA_KIND_WORDS: Record<string, string> = {
  start: 'stage start', end: 'end of the flow', assignment: 'task for a person', decision: 'decision', subprocess: 'separate flow', utility: 'automatic step',
  connector: 'connection to another system', integration: 'connection to another system', wait: 'wait', timer: 'timer', split: 'split into paths',
  join: 'point where paths come back together', workflow: 'workflow', condition: 'condition between steps',
};
/** Written in full when Pega has a shape that Camunda does not mirror one to one. */
const GENERATED_DIFFERENCE: Record<string, string> = {
  start: "Pega's stage start has no matching shape in Camunda; the task starts from the previous step instead.",
  end: "Pega's stage end has no end event of its own in Camunda; the process moves on along the path to the next step.",
  condition: 'A condition between two Pega steps is not a separate shape in Camunda; the path between the steps carries it.',
};

/** What a result line needs to word a difference when the reason alone is not enough. */
export interface SentenceContext { pegaType?: string; camundaPlain?: string; /** The Pega item's own name. */ name?: string; /** The Camunda process name, for a workflow. */ camundaName?: string; /** True when several Pega workflows become one process. */ shared?: boolean; /** The report's workflow names (see reportNames), so a Pega rule name in a reason reads as its flow's name. */ names?: Record<string, string> }

/** What is different, in a sentence made from the kinds involved, for when the mapping's own wording is empty or not plain. */
export function generatedDifference(pegaType?: string, camundaPlain?: string, ctx: Pick<SentenceContext, 'name' | 'camundaName' | 'shared'> = {}): string {
  const kind = (pegaType ?? '').toLowerCase();
  if (kind === 'workflow') {
    const q = (n: string) => `\u201c${n}\u201d`;
    const target = ctx.shared ? (ctx.camundaName ? `the single Camunda process ${q(ctx.camundaName)}` : 'the single Camunda process') : ctx.camundaName ? `the Camunda process ${q(ctx.camundaName)}` : 'a Camunda process';
    return `${ctx.name ? `The Pega flow ${q(ctx.name)}` : 'This Pega flow'} becomes part of ${target}${ctx.shared ? ' (all the Pega flows are one process).' : '.'}`;
  }
  if (GENERATED_DIFFERENCE[kind]) return GENERATED_DIFFERENCE[kind];
  const words = PEGA_KIND_WORDS[kind] ?? 'step';
  if (camundaPlain) return `Pega's ${words} becomes ${camundaPlain.charAt(0).toLowerCase()}${camundaPlain.slice(1)}.`;
  return `Pega's ${words} has no one-to-one shape in Camunda, so it is built in a different form.`;
}

/** The readable names of a report's workflows, for the wording of its reasons and conditions. */
export const reportNames = (r: PegaMigrationReport): Record<string, string> => workflowNames(r.workflows.map((w) => w.name));

/** The line beside a result: its label, then the exact difference, reason or question in plain words. Nothing for an item carried over as is. */
export function resultSentence(status: MigrationStatus, reason: string, ctx: SentenceContext = {}): string {
  const why = plainReason(reason, ctx.names);
  switch (status) {
    case 'migrated': return '';
    case 'difference': return `${LINE_LABEL.difference} ${isPlain(why) ? why : generatedDifference(ctx.pegaType, ctx.camundaPlain, ctx)}`;
    case 'decision': return `${LINE_LABEL.decision} ${why || 'a choice is needed before this can be carried over.'}`;
    case 'yet_to_migrate': return `${LINE_LABEL.yet_to_migrate} ${why || 'it is not in the Camunda process yet.'}`;
    case 'not_migrated': return `${LINE_LABEL.not_migrated} ${why || 'it is left out on purpose.'}`;
  }
}

const KIND: Record<string, string> = {
  start: 'Start', end: 'End', assignment: 'Task for a person', decision: 'Decision', subprocess: 'Another flow started from here', utility: 'Automatic step',
  connector: 'Connection to another system', integration: 'Connection to another system', wait: 'Wait', timer: 'Timer', split: 'Split into paths', join: 'Paths come back together',
};
export const pegaKind = (t?: string): string => (t ? KIND[t.toLowerCase()] ?? 'Step' : 'Step');

const ID_LIKE_NAME = new RegExp(String.raw`^(?:__\w+__|[A-Za-z]+\d+|[A-Z0-9_]{2,}|\S*_\S*|${CAMEL_ID}|${PASCAL_ID})$`);
const KIND_NOUN: Record<string, string> = {
  decision: 'decision', utility: 'automatic step', activity: 'automatic step', assignment: 'task for a person', subprocess: 'separate flow', connector: 'connection to another system',
  integration: 'connection to another system', wait: 'wait', timer: 'timer', split: 'split into paths', join: 'point where paths come back together',
};
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
export const END_WORDS = 'the end of the flow';
export const START_WORDS = 'the start of the flow';

/** False for an empty name, a placeholder such as [Utility] and an id (Decision1, ASSIGNMENT63, __END__, MakerReview): those are never shown. */
export const readableName = (name: string | null | undefined): boolean => { const t = (name ?? '').trim(); return t !== '' && !t.startsWith('[') && !ID_LIKE_NAME.test(t); };

type Flow = PegaMigrationReport['workflows'][number];
const idOf = (s: Flow['steps'][number]): string => s.pegaId.slice(s.pegaId.lastIndexOf('/') + 1);

/** One end of a condition in words: the step's own name in quotes, or its plain kind (with its position when several look alike), never its id. */
export function endpointLabel(w: Flow, id: string): string {
  if (id === '__END__') return END_WORDS;
  if (id === '__START__') return START_WORDS;
  const step = w.steps.find((s) => idOf(s) === id);
  if (!step) return 'another step';
  const kind = (step.pegaType ?? '').toLowerCase();
  if (kind === 'end') return END_WORDS;
  if (kind === 'start') return START_WORDS;
  if (readableName(step.name)) return `\u201c${step.name}\u201d`;
  const unnamed = w.steps.filter((s) => (s.pegaType ?? '').toLowerCase() === kind && !readableName(s.name));
  const noun = KIND_NOUN[kind] ?? 'step';
  const i = unnamed.indexOf(step);
  return unnamed.length > 1 ? `the ${ORDINALS[i] ?? `number ${i + 1}`} ${noun}` : `the ${noun}`;
}

/** A condition in words, "From X to Y", with when it applies only if the report states a readable condition. */
export function connectionName(w: Flow, c: Flow['connections'][number], names?: Record<string, string>): string {
  const when = readableName(c.when) || c.when.includes(' ') ? plainReason(c.when, names) : '';
  return `From ${c.fromLabel ?? endpointLabel(w, c.from)} to ${c.toLabel ?? endpointLabel(w, c.to)}${when ? `, when ${when}` : ''}`;
}

/** A Pega step name; a name like "[Utility]" is a placeholder, not a name. Returns the words to show and whether the kind is already in them. */
export function pegaStepName(name: string, type?: string): { text: string; kindIncluded: boolean } {
  const m = /^\[\s*([^\]]*?)\s*\]$/.exec(name.trim());
  if (!m) {
    if (readableName(name)) return { text: name, kindIncluded: false };
    return { text: `${pegaKind(type)} (no name in Pega)`, kindIncluded: true };
  }
  const kind = KIND[m[1].toLowerCase()] ?? pegaKind(type);
  return { text: `${kind} (no name in Pega)`, kindIncluded: true };
}

/** Where the Camunda side stands: no model yet, a model without the element, or the element in plain words. */
export function camundaSide(el: CamundaElement | null, status: MigrationStatus, modelBuilt: boolean): { text: string; built: boolean } {
  if (el) return { text: el.plain || el.name || el.type, built: true };
  if (status === 'not_migrated') return { text: 'Not carried over', built: false };
  if (!modelBuilt) return { text: 'Not built yet. It will be built in the Process design stage.', built: false };
  return { text: 'Planned but missing in the process', built: false };
}

export const modelBuilt = (r: PegaMigrationReport): boolean => r.technical.modelFiles.length > 0;

/** The Camunda product and version the report is about, for example "Camunda 7.24". */
export const camundaLabel = (r: PegaMigrationReport): string => {
  const family = r.title.replace(/^Migration to /, '');
  return r.camundaVersionSelected ? `Camunda ${r.camundaVersionSelected}` : family;
};

/** The heading of the report: what it is, in one phrase. */
export const movedTitle = (r: PegaMigrationReport): string => `What was moved from Pega to ${camundaLabel(r)}`;

/** The sentence under the heading: what the report holds and how to read it. */
export const movedExplanation = (r: PegaMigrationReport): string =>
  `This is what was carried over from your Pega project into ${camundaLabel(r)}. Each item says whether it is the same as in Pega and, when it is not, exactly what is different.`;

/** The sentence under a catalogue group: how many were found, or why nothing can be said. */
export function catalogueSentence(g: { count: number; status: 'found' | 'none_found' | 'unknown' }): string {
  if (g.status === 'unknown') return 'Not read: the export’s record list was not available, so this is unknown, not none.';
  if (g.status === 'none_found') return 'None found in the export.';
  return `${g.count} found in the export.`;
}

/** The names of a catalogue group as one line, with a count of the ones not listed. */
export const catalogueNames = (g: { names: string[]; namesMore: number }): string => (g.names.length === 0 ? '' : g.names.join(', ') + (g.namesMore > 0 ? ` and ${g.namesMore} more` : ''));

export interface Listed { name: string; workflow: string; /** The finished line beside the item (label and reason), empty for an item carried over as is. */ sentence: string; status: MigrationStatus }


/** The three plain lists at the top of the report. Connections are listed as "From A to B". */
export function plainSummary(r: PegaMigrationReport): { unchanged: Listed[]; changed: Listed[]; todo: Listed[] } {
  const out = { unchanged: [] as Listed[], changed: [] as Listed[], todo: [] as Listed[] };
  const names = reportNames(r);
  const add = (status: MigrationStatus, name: string, workflow: string, reason: string, ctx?: SentenceContext) => {
    const l = { name, workflow, sentence: resultSentence(status, reason, { ...ctx, names }), status };
    (status === 'migrated' ? out.unchanged : status === 'difference' ? out.changed : out.todo).push(l);
  };
  for (const w of r.workflows) {
    if (w.isSystemFlow && w.status === 'not_migrated') { add(w.status, w.name, w.name, w.reason, workflowContext(r, w)); continue; }
    for (const s of w.steps) add(s.status, pegaStepName(s.name, s.pegaType).text, w.name, s.reason, { pegaType: s.pegaType, camundaPlain: s.camunda?.plain });
    for (const c of w.connections) add(c.status, connectionName(w, c, names), w.name, c.reason, { pegaType: 'condition', camundaPlain: c.camunda?.plain });
  }
  return out;
}

/** What the sentence about a whole workflow needs: its name, the Camunda process it joins, and whether several Pega flows become one process. */
export const workflowContext = (r: PegaMigrationReport, w: PegaMigrationReport['workflows'][number]): SentenceContext => ({ pegaType: 'workflow', camundaPlain: undefined, name: w.name, camundaName: w.camunda?.name || undefined, shared: r.workflows.length > 1, names: reportNames(r) });

/** Items of one count tile, for the expandable lists. */
export function itemsOf(r: PegaMigrationReport, what: 'workflows' | 'steps' | 'decisions' | 'conditions', only?: MigrationStatus): Listed[] {
  const keep = (s: MigrationStatus) => !only || s === only;
  const list: Listed[] = [];
  const names = reportNames(r);
  for (const w of r.workflows) {
    if (what === 'workflows' && keep(w.status)) list.push({ name: w.name, workflow: w.name, sentence: resultSentence(w.status, w.reason, workflowContext(r, w)), status: w.status });
    if (what === 'steps' || what === 'decisions') {
      for (const s of w.steps) if (keep(s.status) && (what === 'steps' || (s.pegaType ?? '').toLowerCase() === 'decision')) list.push({ name: pegaStepName(s.name, s.pegaType).text, workflow: w.name, sentence: resultSentence(s.status, s.reason, { pegaType: s.pegaType, camundaPlain: s.camunda?.plain, names }), status: s.status });
    }
    if (what === 'conditions') {
      for (const c of w.connections) if (keep(c.status)) list.push({ name: connectionName(w, c, names), workflow: w.name, sentence: resultSentence(c.status, c.reason, { pegaType: 'condition', camundaPlain: c.camunda?.plain, names }), status: c.status });
    }
  }
  return list;
}

/** A full sentence for one count tile. `none` explains what the thing is when the project has none. */
export function tileSentence(noun: string, meaning: string, c: { found: number; migrated: number; difference: number; yet_to_migrate: number; not_migrated: number; decision: number }): string {
  if (c.found === 0) return `${noun}: ${meaning} This project has none.`;
  const carried = c.migrated + c.difference;
  const rest = c.found - carried;
  const head = `${noun}: ${c.found} in Pega. ${carried === c.found ? `All ${c.found}` : `${carried} of ${c.found}`} ${carried === 1 ? 'is' : 'are'} planned in Camunda`;
  const changes = c.difference > 0 ? `; ${c.difference} ${c.difference === 1 ? 'is' : 'are'} changed (each says what is different)` : '; none change';
  const open = rest > 0 ? `. ${rest} ${rest === 1 ? 'is' : 'are'} not carried over or still to do` : '';
  return `${head}${changes}${open}.`;
}
