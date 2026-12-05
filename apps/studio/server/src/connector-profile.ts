import fs from 'node:fs';
import path from 'node:path';
import type { ConnectorFamily, ConnectorProfileView, EngineOptionView } from '../../shared/types.js';
import type { StoredChoice } from './connector-choices.js';
import { isCamunda8Profile } from './engines.js';
import { HttpError } from './errors.js';
import { buildVocabulary, type BadgeVocabulary } from '../../../../.claude/skills/view-process/scripts/viewer/implementation-badges.mjs';

/**
 * The connector profile of a project's kind: what its choices screen says, which lists it shows, and (for any kind that is not Camunda 8) the fixed set of
 * options of its own. The Camunda 8 lists (Orkest templates, Camunda Hub, built-in connectors, Camunda Marketplace) belong to the Camunda 8 profile only; a project
 * of another kind is never offered them, and a choice from them is refused. The words and options are data in connector-options.json, keyed by the profile name the
 * engine registry declares (configuration/connector-options.json) for the engine (`connectorFamilyOf`). All reading of that data is in this file.
 */
interface OptionData { id: string; label: string; explanation: string; details?: string; requirements: string[]; badge: string; minVersion?: string; appliesTo: string[] }
interface SetData { /** The engine's build check accepts a step with nothing bound, so "Do not build this step" is offered. */ canSkip?: boolean; templateIndex?: string; label: string; noun: string; source: 'engine'; nodeTypes: string[]; heading: string; headingDone: string; scopeNote: string; optionsHeading: string; agentDecideNote: string; intro: string; agentRules: string; options: OptionData[]; recommended: Record<string, string> }

/** The repository root, worked out once: where this file lives, or the folder the tools are told to use (the same variable they read). */
const REPO_ROOT = path.resolve(process.env.STUDIO_REPO_ROOT || path.join(import.meta.dirname, '..', '..', '..', '..'));
/** The one file that holds the option sets of every engine but Camunda 8; the tools read the same file (.claude/skills/orkest-core/scripts/connector_options.py). */
export const OPTIONS_FILE = path.join(REPO_ROOT, 'configuration', 'connector-options.json');
const OPTIONS = JSON.parse(fs.readFileSync(OPTIONS_FILE, 'utf-8')) as { profiles: Record<string, SetData>; badgeProfiles?: Record<string, unknown>; badgeChoiceProfiles?: string[]; layoutConfigFile: string };
const DATA = OPTIONS.profiles;

/** One entry of the repository's Camunda 7 connector template index: the single source of the words of those templates. */
export interface TemplateIndexEntry { optionId?: string; option?: string; label?: string; plainDescription?: string; requirement?: string | string[]; community?: boolean }

/**
 * The index's wording replaces the built-in wording of the option it names (by `optionId`; `option` is also read). Several templates under one option (the mail
 * connector sends, reads and deletes) are listed in plain words in the option's explanation. An option the index does not name, and a field it leaves out, keep
 * their own wording. Read only, never copied anywhere.
 */
export function applyTemplateIndex(set: Pick<SetData, 'options'>, raw: unknown): void {
  const list = (Array.isArray(raw) ? raw : Array.isArray((raw as { templates?: unknown } | null)?.templates) ? (raw as { templates: unknown[] }).templates : []) as TemplateIndexEntry[];
  for (const option of set.options) {
    const own = list.filter((e) => (e?.optionId ?? e?.option) === option.id);
    if (own.length === 0) continue;
    const said = own.filter((e) => typeof e.plainDescription === 'string' && e.plainDescription !== '');
    const bare = (e: TemplateIndexEntry) => (e.plainDescription as string).replace(/\.$/, '');
    if (said.length === 1) option.explanation = said[0].plainDescription as string;
    else if (said.length > 1) option.explanation = `It can: ${said.map((e) => (e.label ? `${e.label.toLowerCase()} (${bare(e)})` : bare(e))).join('; ')}.`;
    const need = [...new Set(own.flatMap((e) => (typeof e.requirement === 'string' ? [e.requirement] : Array.isArray(e.requirement) ? e.requirement.filter((x): x is string => typeof x === 'string') : [])))];
    if (need.length > 0) option.requirements = need;
    if (own.some((e) => e.community === true) && !/community/i.test(option.badge)) option.badge = `Community extension · ${option.badge}`;
  }
}

type RawIndex = { templates?: Record<string, unknown>[] };

/** The template index a set names, read once. A missing one is fine; one that exists but cannot be read is warned about and leaves the built-in wording. */
function readTemplateIndex(set: SetData): RawIndex | null {
  if (!set.templateIndex) return null;
  const file = path.resolve(REPO_ROOT, set.templateIndex);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as RawIndex;
  } catch (e) {
    console.warn(`The connector template index ${set.templateIndex} could not be read, so the built-in wording is used: ${(e as Error).message}`);
    return null;
  }
}

const INDEXES: RawIndex[] = [];
for (const set of Object.values(DATA)) {
  const index = readTemplateIndex(set);
  if (index) { INDEXES.push(index); applyTemplateIndex(set, index); }
}

/** The words and placement of the small implementation badges the BPMN view draws under Camunda 7 and Camunda 8 steps: the same module, option labels and layout numbers as the standalone viewer. */
export function implementationBadgeVocabulary(): BadgeVocabulary {
  const layout = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, OPTIONS.layoutConfigFile), 'utf-8')) as unknown;
  return buildVocabulary({ profiles: DATA, badgeChoiceProfiles: OPTIONS.badgeChoiceProfiles, badgeProfiles: OPTIONS.badgeProfiles }, layout, [...(OPTIONS.badgeChoiceProfiles ?? []), ...Object.keys(OPTIONS.badgeProfiles ?? {})]);
}

/** A profile with no set of its own offers no options of its own; the screen then only has "Let the agent decide". */
const EMPTY: SetData = { label: 'Connectors', noun: 'connector', source: 'engine', nodeTypes: [], heading: 'How should each of these steps be built?', headingDone: 'Your build choices', scopeNote: '', optionsHeading: 'Options for this step', agentDecideNote: 'The agent picks the best way to build this step.', intro: 'Connector choice for this project.', agentRules: '', options: [], recommended: {} };

/** The set of options of a project of another kind than Camunda 8, by its profile name; null for Camunda 8. */
const setOf = (family: ConnectorFamily): SetData | null => (isCamunda8Profile(family) ? null : DATA[family] ?? EMPTY);

/** The graph node types a project of this kind lists its steps from. */
export const nodeTypesFor = (family: ConnectorFamily): string[] => setOf(family)?.nodeTypes ?? ['connector'];

/** The profile names this file has a set for (a test checks that every engine's profile is Camunda 8 or one of them). */
export const profileNames = (): string[] => Object.keys(DATA);

/** The Camunda 8 profile: the wording the screen always had, and every list shown. */
const C8: ConnectorProfileView = {
  family: '', ownOptions: false, heading: 'Which connector should each of these steps use?', headingDone: 'Your connector choices', scopeNote: '', optionsHeading: '',
  agentDecideNote: 'The agent picks the best fit from what your requirements need.', sources: { orkest: true, hub: true, marketplace: true }, customConnector: true, label: 'Connectors', noun: 'connector', canSkip: true,
};

export function profileFor(family: ConnectorFamily): ConnectorProfileView {
  const set = setOf(family);
  if (!set) return { ...C8, family };
  return {
    family, ownOptions: true, heading: set.heading, headingDone: set.headingDone, scopeNote: set.scopeNote, optionsHeading: set.optionsHeading, agentDecideNote: set.agentDecideNote, label: set.label, noun: set.noun,
    sources: { orkest: false, hub: false, marketplace: false }, customConnector: false, canSkip: set.canSkip === true,
  };
}

type StepFacts = { protocol: string; targetSystem: string; direction?: string; pathHint?: string; nodeType?: string };

/**
 * What a step seems to be about, as words the option sets are ordered by: the kind of call its protocol names, the graph's own hint, and its direction. This is a guess
 * and is used only to put likely options first and to mark one as suggested: it never hides or refuses an option.
 */
export function tagsOf(step: StepFacts): string[] {
  const kindOf = (text: string): string | null =>
    /\b(soap|wsdl)\b/.test(text) ? 'soap'
      : /\b(smtp|imap|pop3?|e-?mail|mail)\b/.test(text) ? 'mail'
      : /\b(jdbc|sql|database|db|postgres(ql)?|mysql|oracle)\b/.test(text) ? 'database'
      : /\b(kafka|amqp|jms|rabbitmq|mqtt|messaging|message)\b/.test(text) ? 'messaging'
      : /\b(rest|restful|http|https|json|api|webhook)\b/.test(text) ? 'rest' : null;
  // The protocol the requirements name wins when it is a clear one; the words of the step's name only decide when the protocol is "other" or unknown.
  const name = `${step.targetSystem}`.toLowerCase();
  const kind = kindOf(step.protocol.toLowerCase()) ?? kindOf(name) ?? (/\b(ai|llm|gpt|openai|agent)\b/.test(name) || /\b(ai|llm)\b/.test(step.protocol.toLowerCase()) ? 'ai' : 'other');
  return [kind, ...(step.pathHint ? [step.pathHint] : []), ...(step.direction === 'inbound' ? ['inbound'] : [])];
}

/** "7.20" against "7.24.0-SNAPSHOT": true when the project's version is at least the option's minimum. A part that is not a number counts as 0; an unknown version never blocks. */
function atLeast(version: string | null, minimum: string): boolean {
  if (version === null) return true;
  const part = (v: string) => v.split('.').map((x) => { const n = Number.parseInt(x, 10); return Number.isNaN(n) ? 0 : n; });
  const a = part(version);
  const b = part(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Every option of the project's set: the ones that look right for the step first, then the ones that fit any step, then the rest; the suggested one is marked. */
export function engineOptionsFor(family: ConnectorFamily, step: StepFacts, version: string | null): EngineOptionView[] {
  const set = setOf(family);
  if (!set) return [];
  const tags = tagsOf(step);
  const suggested = set.recommended[tags.find((t) => set.recommended[t] !== undefined) ?? 'default'];
  const rank = (o: OptionData) => (o.appliesTo.includes('any') ? 1 : o.appliesTo.some((a) => tags.includes(a)) ? 0 : 2);
  return set.options.map((o, i) => ({ o, i })).sort((x, y) => rank(x.o) - rank(y.o) || x.i - y.i).map(({ o }) => ({
    id: o.id, label: o.label, explanation: o.explanation, ...(o.details ? { details: o.details } : {}), requirements: o.requirements, badge: o.badge, recommended: o.id === suggested,
    ...(o.minVersion && !atLeast(version, o.minVersion) ? { unavailable: `Needs a newer Camunda version than the one chosen for this project (${o.requirements[0] ?? o.minVersion}).` } : {}),
  }));
}

/** Whether a recorded choice is one this kind of project can have: a Camunda 8 template only on Camunda 8, an engine option only if the set holds it. */
export function belongs(choice: Pick<StoredChoice, 'decision' | 'source' | 'templateId'>, family: ConnectorFamily): boolean {
  if (choice.decision === 'skip') return true;
  const set = setOf(family);
  if (!set) return choice.source !== 'engine';
  if (choice.decision === 'agent') return choice.source === set.source;
  if (choice.decision === 'user') return choice.source === set.source && set.options.some((o) => o.id === choice.templateId);
  return false;
}

/** The pick the person made for a step of a project of another kind than Camunda 8: refused only when it is not one of the project's own options, or its version is too old. */
export function resolveEnginePick(body: Record<string, unknown>, family: ConnectorFamily, step: StepFacts, version: string | null): Omit<StoredChoice, 'chosenAt'> {
  const set = setOf(family);
  if (!set) throw new HttpError('That choice is for another kind of project.', 409);
  if (body.decision === 'agent') return { decision: 'agent', source: set.source };
  if (body.decision !== 'user') throw new HttpError('That choice does not belong to this project. Choose one of the options shown for it, or leave it to the agent.', 409);
  if (body.source !== set.source || typeof body.templateId !== 'string') throw new HttpError('That option does not belong to this project. Choose one of the options shown for it.', 409);
  const found = engineOptionsFor(family, step, version).find((o) => o.id === body.templateId);
  if (!found) throw new HttpError('That option does not belong to this project. Choose one of the options shown for it.', 409);
  if (found.unavailable) throw new HttpError(found.unavailable, 409);
  return { decision: 'user', source: set.source, templateId: found.id };
}

/** What the agent is told about the connector choices of a project of another kind than Camunda 8: its own options only, and what the signed record holds. */
export function agentConnectorStyle(family: ConnectorFamily): string | null {
  const set = setOf(family);
  if (!set) return null;
  const needs = set.options.filter((o) => o.requirements.length > 0).map((o) => `${o.label}: ${o.requirements.join(', ')}`).join('; ');
  const ids = set.options.map((o) => `${o.id} (${o.label})`).join('; ');
  const rule = `The person chooses in Studio (${set.label} on the project page), not in the chat, and Studio records each choice in projects/<project slug>/requirements/<project slug>-connector-choices.json, signed so that only Studio can write it: never create, edit, move or delete that file, and do not ask the person to choose in the chat.`;
  const records = `For each ${set.noun} step the file records: decision user with source engine and a templateId naming one of these options: use exactly that option for the step, and never replace it; decision agent with source engine (the person left it to you): pick the best of these options for the step, do not ask again, and say in your reply which you picked for which step and why; decision skip: the person does not want this step built (or chose another alternative for it): bind nothing for it, keep a step that is not built in the model as a manual task that passes straight through, and say so. If there is no choices file, choose yourself, from these options only.`;
  return `${set.intro} Use this project's options only: ${ids}. ${rule} ${records} ${set.agentRules}${needs ? ` Requirements to tell the person about when you use an option: ${needs}.` : ''}`.replace(/\s+/g, ' ').trim();
}
