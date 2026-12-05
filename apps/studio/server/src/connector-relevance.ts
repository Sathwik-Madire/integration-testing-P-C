import type { ConnectorOptionsView, ConnectorStepView } from '../../shared/types.js';
import type { ConnectorStep } from './connector-choices.js';
import type { Candidates } from './template-library.js';
import { directionOf, type TemplateText } from './template-text.js';

/**
 * Which of the connectors on offer fit a connector step, for any kind of connector and in any language. Nothing here knows a protocol, a product or a
 * synonym: the words of the step are looked for in what each template says about itself (its name, description, keywords and the labels of its settings; see
 * template-text.ts). Three things keep that honest:
 *   - every word is weighted by how rare it is among all the connectors on offer, so "service" or "request", which appear everywhere, count for almost
 *     nothing, while a word only a few use decides; a word counts more in the name than in the description, and more in the
 *     description than in the settings;
 *   - a connector fits for one of two reasons: it speaks the step's protocol (its words show the protocol clearly, settings included), or its name or description
 *     covers enough of the system the step names (a quarter of the telling words, counting a word no connector knows as the most telling of all). One word shared
 *     by chance, or found only in a setting, is never enough;
 *   - whether a template sends data or waits for something comes from the BPMN element types it is made for, never from its name.
 */
export interface Doc extends TemplateText {
  source: 'orkest' | 'hub' | 'builtin' | 'community';
  templateId: string;
}

/** A light stem, by suffix only: plural and the common endings go, so "payments" meets "payment". It is not a word list. */
function stem(w: string): string {
  if (w.length > 6) return w.replace(/(ations|ation|ements|ement|ings|ing|ers|er|ies|ied|ed|es|s)$/, (m) => (m === 'ies' || m === 'ied' ? 'y' : ''));
  if (w.length > 3) return w.replace(/s$/, '');
  return w;
}

/** The words of a text, as stems. A name in camel case is kept whole as well as in its parts ("FooBar" gives foobar, foo and bar). */
export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    const parts = raw.replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2').replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').toLowerCase().split(' ');
    for (const w of new Set([raw.toLowerCase(), ...parts])) if (w.length >= 2) out.push(stem(w));
  }
  return out;
}

/** A word matches when it is the same stem, or when one begins the other and both are long enough not to be chance (notific... / notification). */
const touches = (set: Set<string>, k: string): boolean => {
  if (set.has(k)) return true;
  if (k.length < 5) return false;
  for (const t of set) if (t.length >= 5 && (t.startsWith(k) || k.startsWith(t))) return true;
  return false;
};

interface Prepared { head: Set<string>; mid: Set<string>; body: Set<string>; all: Set<string>; applies: string[] }

/** All the connectors on offer, ready to be scored: how rare each word is is worked out over this whole set. */
export class Corpus {
  private readonly docs = new Map<string, Prepared>();
  private readonly idfs = new Map<string, number>();

  constructor(docs: Doc[]) {
    for (const d of docs) {
      const head = new Set(tokens(d.head));
      const mid = new Set(tokens(d.mid));
      const body = new Set(tokens(d.body));
      this.docs.set(`${d.source}:${d.templateId}`, { head, mid, body, all: new Set([...head, ...mid, ...body]), applies: d.applies });
    }
  }

  has(key: string): boolean {
    return this.docs.has(key);
  }

  /** How telling a word is: high when few connectors use it, near nothing when most do. At least 30 connectors are assumed, so a very small set is not over-trusted. */
  idf(k: string): number {
    const known = this.idfs.get(k);
    if (known !== undefined) return known;
    let df = 0;
    for (const d of this.docs.values()) if (touches(d.all, k)) df++;
    const n = Math.max(this.docs.size, 30);
    const value = df === 0 ? 0 : Math.log(1 + (n - df + 0.5) / (df + 0.5));
    this.idfs.set(k, value);
    return value;
  }

  /** How telling a word is when no connector uses it at all: the most telling a word can be (the step names something nothing on offer knows). */
  missing(): number {
    return Math.log(1 + (Math.max(this.docs.size, 30) + 0.5) / 0.5);
  }

  /**
   * How much one word of the step counts for this connector: how telling it is, times where it is found (name 3, description 2, settings 1). A word found only in the
   * settings (`settings: false`) counts for nothing: it can show a connector speaks a protocol, but not that the connector is for the system a step names.
   */
  private contribution(k: string, d: Prepared, settings: boolean): number {
    return this.idf(k) * (touches(d.head, k) ? 3 : touches(d.mid, k) ? 2 : settings && touches(d.body, k) ? 1 : 0);
  }

  /** How well a connector fits a step, and whether it fits at all (see the top of this file). `score` ranks the ones that fit. */
  fit(words: StepWords, key: string): { fits: boolean; score: number; related: boolean } {
    const d = this.docs.get(key);
    if (!d) return { fits: false, score: 0, related: false };
    let protocol = 0;
    for (const k of words.protocol) protocol += this.contribution(k, d, true);
    let system = 0;
    let matched = 0;
    let possible = 0;
    let telling = 0;
    let named = false;
    for (const k of words.system) {
      const c = this.contribution(k, d, false);
      system += c;
      if (c > 0) matched += this.idf(k);
      if (c > 0 && this.idf(k) >= TELLING) telling++;
      if (touches(d.head, k) && this.idf(k) >= NAMED) named = true;
      possible += this.idf(k) > 0 ? this.idf(k) : this.missing();
    }
    const speaksProtocol = protocol >= MIN_CONTRIBUTION;
    // A long, wordy step dilutes the share it covers; two different telling words found in the name or description are evidence enough on their own.
    const coversSystem = system >= MIN_CONTRIBUTION && ((possible > 0 && matched / possible >= MIN_COVERAGE) || telling >= MIN_TELLING || named);
    return { fits: speaksProtocol || coversSystem, score: protocol + system, related: system >= MIN_CONTRIBUTION };
  }

  direction(key: string): 'inbound' | 'outbound' | 'unknown' {
    return directionOf(this.docs.get(key)?.applies ?? []);
  }
}

/** The words a step is about, in two sets: its protocol, and the system it talks to (with the hint the requirements gave). */
interface StepWords { protocol: Set<string>; system: Set<string> }

/**
 * The requirements graph writes `protocol` as one of the protocols it names or "other" (.claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py): "other" is its own way to say that no protocol
 * was named. It is read as that, not as a word to look for in templates. This is the one value of the graph's format known here; no word of any language is.
 */
const NO_PROTOCOL_NAMED = 'other';

const stepWords = (step: Pick<ConnectorStep, 'protocol' | 'targetSystem' | 'ootbTemplateHint'>): StepWords => ({
  protocol: new Set(step.protocol.trim().toLowerCase() === NO_PROTOCOL_NAMED ? [] : tokens(step.protocol)),
  system: new Set(tokens(`${step.targetSystem} ${step.ootbTemplateHint}`)),
});

/** The union of several steps' words (alternatives for one decision step). */
const joined = (members: ConnectorStep[]): StepWords => ({
  protocol: new Set(members.flatMap((m) => [...stepWords(m).protocol])),
  system: new Set(members.flatMap((m) => [...stepWords(m).system])),
});

/** What a word must add up to for a connector to count as speaking the protocol or naming the system, and the share of the system's telling words it must cover. */
const MIN_CONTRIBUTION = 3;
const MIN_COVERAGE = 0.25;
const TELLING = 2.5;
const MIN_TELLING = 2;
/** A word this rare among the connectors, found in a connector's own name, is the step naming that connector. */
const NAMED = 3;
/** A connector that has some of the step's words in its name or description and scores this share of the best fit's score is shown beside it (a wordy step still finds its alternatives). */
const RELATIVE = 0.7;
const MAX_PER_SOURCE = 8;

type Source = Doc['source'];

/** The corpus entry for a candidate: a Hub template Orkest already holds is read from Orkest's copy, which has the whole template. */
function keyFor(source: Source, templateId: string, corpus: Corpus, inOrkest = false): string {
  return inOrkest && corpus.has(`orkest:${templateId}`) ? `orkest:${templateId}` : `${source}:${templateId}`;
}

const DIRECTION: Record<string, string> = { outbound: 'Sends data out', inbound: 'Receives data' };
const PROTOCOL = (p: string): string => (p === '' || p === 'other' ? 'other protocol' : p.length <= 5 ? p.toUpperCase() : p);
const capital = (t: string): string => (t === '' ? t : t[0].toUpperCase() + t.slice(1));

/** What the person reads for a step: the system it talks to, and in plain words what the connector does with it. */
function describeStep(step: ConnectorStep): { title: string; subtitle: string } {
  return {
    title: step.targetSystem.trim() !== '' ? step.targetSystem.trim() : step.connectorNodeId,
    subtitle: `${DIRECTION[step.direction] ?? step.direction} · ${PROTOCOL(step.protocol)}`,
  };
}

/**
 * Steps that are alternatives for one decision step ("<A> assessment provider", "<B> assessment provider") are shown as one:
 * the words they share at the end name the decision step, and what comes before names each alternative.
 */
function describeGroup(members: ConnectorStep[]): { title: string; labels: string[] } {
  const words = members.map((m) => m.targetSystem.replace(/\(.*?\)/g, ' ').trim().split(/\s+/).filter(Boolean));
  const shortest = Math.min(...words.map((w) => w.length));
  let k = 0;
  while (k < shortest - 1 && words.every((w) => w[w.length - 1 - k].toLowerCase() === words[0][words[0].length - 1 - k].toLowerCase())) k++;
  if (k === 0) return { title: members.map((m) => m.targetSystem.trim() || m.connectorNodeId).join(' / '), labels: members.map((m) => m.targetSystem.trim() || m.connectorNodeId) };
  return { title: capital(words[0].slice(words[0].length - k).join(' ')), labels: words.map((w) => w.slice(0, w.length - k).join(' ')) };
}

function optionsFor(members: ConnectorStep[], all: Candidates, corpus: Corpus): ConnectorOptionsView {
  const words = joined(members);
  // A step that sends data out is never offered a template made only to wait for something in a process, and the other way round.
  const direction = members.every((m) => m.direction === 'inbound') ? 'inbound' : 'outbound';
  const scored = <T,>(source: Source, items: T[], id: (t: T) => string, inOrkest: (t: T) => boolean): { t: T; score: number; fits: boolean; related: boolean }[] =>
    items
      .map((t) => ({ t, key: keyFor(source, id(t), corpus, inOrkest(t)) }))
      .filter(({ key }) => ['unknown', direction].includes(corpus.direction(key)))
      .map(({ t, key }) => ({ t, ...corpus.fit(words, key) }));

  const orkest = scored('orkest', all.orkest, (o) => o.templateId, () => false);
  const hub = scored('hub', all.hub, (h) => h.templateId, (h) => h.inOrkest);
  const builtin = scored('builtin', all.builtin, (b) => b.templateId, () => false);
  const community = scored('community', all.community, (c) => c.templateId, () => false);
  const best = Math.max(0, ...[orkest, hub, builtin, community].flatMap((list) => list.filter((x) => x.fits).map((x) => x.score)));
  const fits = <T,>(items: { t: T; score: number; fits: boolean; related: boolean }[]): T[] =>
    items.filter((x) => x.fits || (x.related && best > 0 && x.score >= RELATIVE * best)).sort((a, b) => b.score - a.score).slice(0, MAX_PER_SOURCE).map((x) => x.t);

  // A Hub template Orkest already holds is the Orkest copy: shown once, under Orkest, with where it came from.
  const seen = new Set<string>();
  const heldHere: ConnectorOptionsView['orkest'] = [];
  for (const o of fits(orkest)) if (!seen.has(o.templateId) && seen.add(o.templateId)) heldHere.push({ templateId: o.templateId, name: o.name, version: o.version, origin: o.source });
  const hubFits = fits(hub);
  const builtinFits = fits(builtin);

  for (const h of hubFits) if (h.inOrkest && !seen.has(h.templateId) && seen.add(h.templateId)) heldHere.push({ templateId: h.templateId, name: h.name, version: h.orkestVersion ?? h.latestVersion, origin: 'hub' });
  const communityFits = fits(community);
  const hubView = (h: (typeof hubFits)[number]) => ({ templateId: h.templateId, name: h.name, latestVersion: h.latestVersion, inOrkest: false, orkestVersion: null });
  const builtinView = (b: (typeof builtinFits)[number]) => ({ templateId: b.templateId, name: b.name, version: b.version, versions: b.versions });
  return {
    orkest: heldHere,
    hub: hubFits.filter((h) => !h.inOrkest).map(hubView),
    builtin: builtinFits.map(builtinView),
    community: communityFits.map((c) => ({ templateId: c.templateId, name: c.name, vendor: c.vendor, url: c.url, version: c.version, hasTemplate: c.hasTemplate })),
  };
}

/** The card for one connector step, or for several that are alternatives for the same decision step: its title, and only the connectors that fit it. */
export function groupView(members: ConnectorStep[], all: Candidates, corpus: Corpus): ConnectorStepView {
  const primary = members[0];
  const options = optionsFor(members, all, corpus);
  const single = members.length === 1;
  const grouped = single ? null : describeGroup(members);
  const own = describeStep(primary);
  return {
    ...primary,
    title: grouped ? grouped.title : own.title,
    subtitle: grouped ? `${own.subtitle} · ${grouped.labels.join(' or ')}` : own.subtitle,
    options,
    noMatch: options.orkest.length + options.hub.length + options.builtin.length + options.community.length === 0,
    members: members.map((m, i) => ({ connectorNodeId: m.connectorNodeId, label: grouped ? grouped.labels[i] : own.title })),
    alternatives: !single,
  };
}

/** A single connector step with only the connectors that fit it. */
export const stepView = (step: ConnectorStep, all: Candidates, corpus: Corpus): ConnectorStepView => groupView([step], all, corpus);

/** Which alternative a picked connector belongs to: the member whose words it shares most (the first when none stands out). */
export function bestMember(members: ConnectorStep[], pick: { templateId: string }, all: Candidates, corpus: Corpus): ConnectorStep {
  const key = corpus.has(`orkest:${pick.templateId}`) ? `orkest:${pick.templateId}`
    : all.hub.some((h) => h.templateId === pick.templateId) ? `hub:${pick.templateId}` : `builtin:${pick.templateId}`;
  let best = members[0];
  let top = -1;
  for (const m of members) {
    const s = corpus.fit(stepWords(m), key).score;
    if (s > top) { best = m; top = s; }
  }
  return best;
}
