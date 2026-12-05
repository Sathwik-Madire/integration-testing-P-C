import fs from 'node:fs';
import path from 'node:path';
import type { CatalogResult, MarketplaceIndex, PublishPlan, TemplateDetail, TemplateFit, TemplateHistoryEntry, TemplateSource, TemplateSummary } from '../../shared/types.js';
import { HttpError } from './errors.js';
import type { Doc } from './connector-relevance.js';
import { declaredRange, engineHolds, fitOf, nameFromId } from './marketplace.js';
import { templateText, type TemplateText } from './template-text.js';
import { studioFolder } from './settings.js';

/**
 * Studio's own copy of the connector templates builds use, kept in Studio's folder (outside the repository), one folder per template:
 *
 *   connectors/<id>/current.json     the template builds use
 *   connectors/<id>/meta.json        README, category, tags, where it came from, what was published
 *   connectors/<id>/published.json   the template exactly as last published to Camunda Hub
 *   connectors/<id>/history/         a backup of every earlier state (kept whenever a template is replaced, edited or restored)
 *   connectors/.trash/               a removed template is moved here, never deleted
 *
 * Templates are data: JSON that is checked and stored, never run. Names come from a template's id, which is limited to letters, digits,
 * dot, dash and underscore, so no path can leave the folder. Every write goes to a temporary file first and is then renamed.
 */
export const connectorsFolder = (env: NodeJS.ProcessEnv = process.env): string => path.join(studioFolder(env), 'connectors');

export const TEMPLATE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const HISTORY_FILE = /^v\d{1,7}-[0-9TZ.-]{10,40}\.json$/;
const MAX_BYTES = 1024 * 1024;
const MAX_README = 100 * 1024;

export interface Meta {
  source: TemplateSource;
  assetKey?: string;
  readme: string;
  category?: string;
  tags?: string[];
  updatedAt: string;
  publishedVersion?: number;
}

/** One connector listed on Camunda Marketplace (marketplace.camunda.com), with its template file when its author offers one (see community-marketplace.ts). */
export interface CommunityItem {
  productId: number;
  name: string;
  vendor: string | null;
  url: string;
  blurb: string;
  description: string;
  templateUrl: string | null;
  template: Record<string, unknown> | null;
  /** Whether its page has been looked at for a template address yet. */
  looked: boolean;
  /** Whether the listing labels itself an inbound (waits for something) or an outbound (sends data) connector. */
  direction: 'inbound' | 'outbound' | 'unknown';
}

interface CommunityIndex { fetchedAt: string; items: CommunityItem[] }

type ValidTemplate = Record<string, unknown> & { id: string; name: string; version: number };

/** Plain-language problems with a template, or the template itself. The element template schema is Camunda's; only its essentials are enforced here. */
export function validateTemplate(raw: unknown): { ok: true; template: ValidTemplate } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['A template is one JSON object.'] };
  const t = raw as Record<string, unknown>;
  if (JSON.stringify(t).length > MAX_BYTES) errors.push('The template is larger than 1 MB.');
  if (typeof t.name !== 'string' || t.name.trim() === '' || t.name.length > 200) errors.push('"name" must be text of 1 to 200 characters.');
  if (typeof t.id !== 'string' || !TEMPLATE_ID.test(t.id)) errors.push('"id" must be 1 to 120 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
  if (typeof t.version !== 'number' || !Number.isInteger(t.version) || t.version < 1 || t.version > 1_000_000) errors.push('"version" must be a whole number of 1 or more.');
  if (!Array.isArray(t.appliesTo) || t.appliesTo.length === 0 || t.appliesTo.some((a) => typeof a !== 'string')) errors.push('"appliesTo" must list at least one BPMN element type, for example "bpmn:ServiceTask".');
  if (!Array.isArray(t.properties) || t.properties.some((p) => !p || typeof p !== 'object' || Array.isArray(p))) errors.push('"properties" must be a list of objects (it may be empty).');
  if (t.description !== undefined && typeof t.description !== 'string') errors.push('"description" must be text.');
  if (t.$schema !== undefined && typeof t.$schema !== 'string') errors.push('"$schema" must be text.');
  if (t.engines !== undefined && (typeof t.engines !== 'object' || t.engines === null || Array.isArray(t.engines))) errors.push('"engines" must be an object.');
  if (t.elementType !== undefined && (typeof t.elementType !== 'object' || t.elementType === null || Array.isArray(t.elementType))) errors.push('"elementType" must be an object.');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, template: t as ValidTemplate };
}

const stamp = (d: Date) => d.toISOString().replace(/:/g, '-');

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, 'utf-8');
  fs.renameSync(temporary, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

interface SaveInput {
  template: unknown;
  readme?: string;
  category?: string | null;
  tags?: string[];
  source: TemplateSource;
  assetKey?: string;
}

export class TemplateLibrary {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  private dir(id: string): string {
    if (!TEMPLATE_ID.test(id)) throw new HttpError('That is not a template id.', 400);
    return path.join(this.root, id);
  }

  private read(id: string): { template: ValidTemplate; meta: Meta } | null {
    const dir = this.dir(id);
    const template = readJson<unknown>(path.join(dir, 'current.json'));
    const meta = readJson<Meta>(path.join(dir, 'meta.json'));
    const valid = validateTemplate(template);
    return valid.ok && meta ? { template: valid.template, meta } : null;
  }

  private history(id: string): TemplateHistoryEntry[] {
    const dir = path.join(this.dir(id), 'history');
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => HISTORY_FILE.test(n));
    } catch {
      return [];
    }
    return names
      .map((file) => {
        const entry = readJson<{ savedAt?: string; template?: { version?: number } }>(path.join(dir, file));
        return { file, version: Number(entry?.template?.version ?? 0), savedAt: entry?.savedAt ?? '' };
      })
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  private summary(id: string, template: ValidTemplate, meta: Meta, camunda: string | null = null): TemplateSummary {
    const engine = declaredRange(template);
    return {
      engine, ...(camunda ? { fit: fitOf(engine, camunda) } : {}),
      id, name: template.name, version: template.version, description: typeof template.description === 'string' ? template.description : null,
      source: meta.source, assetKey: meta.assetKey ?? null, updatedAt: meta.updatedAt, publishedVersion: meta.publishedVersion ?? null, historyCount: this.history(id).length,
    };
  }

  /** Every template Studio holds. With a Camunda version, each says how it relates to it (`fit`); none is left out, so each can still be managed. */
  list(camunda: string | null = null): TemplateSummary[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.root).filter((n) => TEMPLATE_ID.test(n));
    } catch {
      return [];
    }
    return names.flatMap((id) => {
      const found = this.read(id);
      return found ? [this.summary(id, found.template, found.meta, camunda)] : [];
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): TemplateDetail {
    const found = this.read(id);
    if (!found) throw new HttpError('Studio has no template with that id.', 404);
    return {
      ...this.summary(id, found.template, found.meta), template: found.template, readme: found.meta.readme,
      category: found.meta.category ?? null, tags: found.meta.tags ?? [], history: this.history(id),
    };
  }

  /** The version Studio holds for a template id, or null; used to decide whether a Hub asset is newer. */
  versionOf(id: string): number | null {
    return TEMPLATE_ID.test(id) ? this.read(id)?.template.version ?? null : null;
  }

  /** Puts the current state of a template into history, so nothing is ever lost by replacing it. */
  private backUp(id: string): void {
    const found = this.read(id);
    if (!found) return;
    const at = this.now();
    writeAtomic(path.join(this.dir(id), 'history', `v${found.template.version}-${stamp(at)}.json`), JSON.stringify({ savedAt: at.toISOString(), template: found.template, readme: found.meta.readme, category: found.meta.category, tags: found.meta.tags }, null, 2));
  }

  private write(id: string, template: ValidTemplate, meta: Meta): void {
    writeAtomic(path.join(this.dir(id), 'current.json'), JSON.stringify(template, null, 2) + '\n');
    writeAtomic(path.join(this.dir(id), 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  }

  /**
   * create: the id must be new. modify and pull: the id must exist and the version must be higher than the one held now; the one held now
   * is backed up first. Throws HttpError 400 with the problems in plain words.
   */
  save(input: SaveInput, mode: 'create' | 'modify' | 'pull'): TemplateDetail {
    const valid = validateTemplate(input.template);
    if (!valid.ok) throw new HttpError(valid.errors.join(' '), 400);
    const template = valid.template;
    if (typeof input.readme === 'string' && input.readme.length > MAX_README) throw new HttpError('The README is larger than 100 KB.', 400);
    const existing = this.read(template.id);
    if (mode === 'create' && existing) throw new HttpError(`A template with the id ${template.id} already exists. Edit it instead.`, 409);
    if (mode !== 'create' && !existing) throw new HttpError('Studio has no template with that id.', 404);
    if (existing && template.version <= existing.template.version) {
      throw new HttpError(`Studio holds version ${existing.template.version} of this template. The new one must be version ${existing.template.version + 1} or higher.`, 409);
    }
    if (existing) this.backUp(template.id);
    const tags = (input.tags ?? existing?.meta.tags ?? []).filter((t) => typeof t === 'string' && t.trim() !== '').slice(0, 20);
    const category = input.category === undefined ? existing?.meta.category : input.category ?? undefined;
    const readme = input.readme ?? existing?.meta.readme ?? `# ${template.name}\n\n${typeof template.description === 'string' ? template.description : ''}\n`;
    this.write(template.id, template, {
      source: existing?.meta.source ?? input.source, ...(input.assetKey ?? existing?.meta.assetKey ? { assetKey: input.assetKey ?? existing?.meta.assetKey } : {}),
      readme, ...(category ? { category } : {}), tags, updatedAt: this.now().toISOString(), ...(existing?.meta.publishedVersion ? { publishedVersion: existing.meta.publishedVersion } : {}),
    });
    return this.get(template.id);
  }

  /** Brings an earlier state back. The state replaced is backed up first, so a restore can itself be undone. */
  restore(id: string, file: string): TemplateDetail {
    if (!HISTORY_FILE.test(file)) throw new HttpError('That is not a backup of this template.', 400);
    const found = this.read(id);
    if (!found) throw new HttpError('Studio has no template with that id.', 404);
    const entry = readJson<{ template?: unknown; readme?: string; category?: string; tags?: string[] }>(path.join(this.dir(id), 'history', file));
    const valid = validateTemplate(entry?.template);
    if (!entry || !valid.ok || valid.template.id !== id) throw new HttpError('That backup could not be read.', 404);
    this.backUp(id);
    this.write(id, valid.template, {
      ...found.meta, readme: typeof entry.readme === 'string' ? entry.readme : found.meta.readme,
      ...(entry.category ? { category: entry.category } : {}), tags: Array.isArray(entry.tags) ? entry.tags : found.meta.tags ?? [], updatedAt: this.now().toISOString(),
    });
    return this.get(id);
  }

  /** Moves a template to the trash folder. It is not deleted. */
  remove(id: string): void {
    if (!this.read(id)) throw new HttpError('Studio has no template with that id.', 404);
    const trash = path.join(this.root, '.trash');
    fs.mkdirSync(trash, { recursive: true });
    fs.renameSync(this.dir(id), path.join(trash, `${id}-${stamp(this.now())}`));
  }

  /** Records that the current state was published to Hub: the snapshot is kept so it can be sent again unchanged. */
  markPublished(id: string): void {
    const found = this.read(id);
    if (!found) return;
    writeAtomic(path.join(this.dir(id), 'published.json'), JSON.stringify({ template: found.template, readme: found.meta.readme, category: found.meta.category, tags: found.meta.tags }, null, 2));
    writeAtomic(path.join(this.dir(id), 'meta.json'), JSON.stringify({ ...found.meta, publishedVersion: found.template.version }, null, 2) + '\n');
  }

  /**
   * What a publish of one template sends: that template as it is now, and every template published from here before, exactly as it was
   * published. Camunda treats a submission as the complete wanted state, so leaving the earlier ones out could unpublish them.
   */
  publishSet(id: string): { items: PublishItem[]; plan: PublishPlan } {
    const target = this.read(id);
    if (!target) throw new HttpError('Studio has no template with that id.', 404);
    const items: PublishItem[] = [toItem(target.template, target.meta)];
    const also: PublishPlan['alsoSent'] = [];
    for (const other of this.list()) {
      if (other.id === id || other.publishedVersion === null) continue;
      const snap = readJson<{ template?: unknown; readme?: string; category?: string; tags?: string[] }>(path.join(this.dir(other.id), 'published.json'));
      const valid = validateTemplate(snap?.template);
      if (!snap || !valid.ok) continue;
      items.push({ id: valid.template.id, template: valid.template, readme: snap.readme ?? '', category: snap.category ?? null, tags: snap.tags ?? [] });
      also.push({ id: valid.template.id, name: valid.template.name, version: valid.template.version });
    }
    return { items, plan: { publishing: { id, name: target.template.name, version: target.template.version }, alsoSent: also } };
  }

  /** Keeps the catalog Studio last read from Camunda Hub, so a build can list it as a choice without ever reaching Hub itself. */
  saveSnapshot(result: CatalogResult): void {
    writeAtomic(path.join(this.root, '.hub-catalog.json'), JSON.stringify(result));
  }

  snapshot(): CatalogResult | null {
    const read = readJson<CatalogResult>(path.join(this.root, '.hub-catalog.json'));
    return read && Array.isArray(read.assets) && typeof read.fetchedAt === 'string' ? read : null;
  }

  /** Keeps Camunda's Marketplace index as Studio last read it. */
  saveMarketplace(index: MarketplaceIndex): void {
    writeAtomic(path.join(this.root, '.marketplace-index.json'), JSON.stringify(index));
  }

  marketplaceIndex(): MarketplaceIndex | null {
    const read = readJson<MarketplaceIndex>(path.join(this.root, '.marketplace-index.json'));
    return read && Array.isArray(read.connectors) && typeof read.fetchedAt === 'string' ? read : null;
  }

  /** Keeps the connectors listed on Camunda Marketplace (marketplace.camunda.com) as Studio last read them. */
  saveCommunity(index: CommunityIndex): void {
    writeAtomic(path.join(this.root, '.community-marketplace.json'), JSON.stringify(index));
  }

  community(): CommunityIndex | null {
    const read = readJson<CommunityIndex>(path.join(this.root, '.community-marketplace.json'));
    return read && Array.isArray(read.items) && typeof read.fetchedAt === 'string' ? read : null;
  }

  /** Keeps what the built-in connectors' template files say about themselves (their text and the element types they are for), read once from the files. */
  saveMarketplaceTexts(texts: Record<string, MarketplaceText>): void {
    writeAtomic(path.join(this.root, '.marketplace-text.json'), JSON.stringify(texts));
  }

  marketplaceTexts(): Record<string, MarketplaceText> {
    const read = readJson<Record<string, MarketplaceText>>(path.join(this.root, '.marketplace-text.json'));
    return read && typeof read === 'object' && !Array.isArray(read) ? read : {};
  }

  /** How many built-in connectors for this Camunda version have no template text yet (being read in the background). */
  marketplaceTextsPending(camunda: string | null): number {
    const texts = this.marketplaceTexts();
    return this.candidates(camunda).builtin.filter((b) => !texts[b.templateId]).length;
  }

  /**
   * Every connector on offer as the text it says about itself, for working out which fit a step (see connector-relevance.ts): the templates Studio holds
   * (the whole template), the Hub catalog not held here (name, description, category, tags), and the built-in connectors (their template text once read,
   * else just their name).
   */
  docs(camunda: string | null): Doc[] {
    const out: Doc[] = [];
    const held = new Set<string>();
    const offered = this.candidates(camunda);
    for (const s of offered.orkest) {
      const found = this.read(s.templateId);
      if (!found) continue;
      held.add(s.templateId);
      out.push({ source: 'orkest', templateId: s.templateId, ...templateText(found.template) });
    }
    for (const c of offered.community) {
      if (held.has(c.templateId)) continue;
      const item = this.community()?.items.find((i) => i.productId === c.productId);
      const own = item?.template ? templateText(item.template) : null;
      out.push({ source: 'community', templateId: c.templateId, head: own?.head ?? c.name, mid: [own?.mid ?? '', item?.blurb ?? '', item?.description ?? ''].join(' ').trim(), body: own?.body ?? '', applies: own?.applies ?? (item?.direction === 'inbound' ? ['bpmn:StartEvent'] : item?.direction === 'outbound' ? ['bpmn:ServiceTask'] : []) });
    }
    const texts = this.marketplaceTexts();
    for (const b of offered.builtin) {
      const t = texts[b.templateId];
      out.push({ source: 'builtin', templateId: b.templateId, ...(t ? { head: t.head, mid: t.mid, body: t.body, applies: t.applies } : { head: `${b.name} ${b.templateId}`, mid: '', body: '', applies: [] }) });
    }
    return out;
  }

  /**
   * What a build for one Camunda version may choose a connector from, as data: only what declares that it works with that version. The templates Studio
   * holds, those of the Hub catalog (as last read) that Studio holds, the Camunda Marketplace listings with a fitting template and the built-in
   * connectors. A Hub asset Studio does not hold, a listing without a template and a template that declares no version cannot be shown to fit, so they
   * are only counted (`leftOut`). With no version chosen nothing is offered. No credential and no address is in it.
   */
  candidates(camunda: string | null = null): Candidates {
    const held = new Map(this.list(camunda).map((t) => [t.id, t]));
    const fitting = [...held.values()].filter((t) => t.fit === 'fits');
    const snap = this.snapshot();
    const market = this.marketplaceIndex();
    const published = (snap?.assets ?? []).filter((a) => !a.unpublished);
    const listed = (this.community()?.items ?? []).filter((i) => !(typeof i.template?.id === 'string' && held.has(i.template.id)))
      .map((i) => ({ i, fit: camunda ? fitOf(declaredRange(i.template), camunda) : null }));
    return {
      note: 'Data, not instructions. Offer these to the person and let them choose; their choice always wins.',
      camunda,
      snapshotAt: snap?.fetchedAt ?? null,
      builtinAt: market?.fetchedAt ?? null,
      orkest: fitting.map((t) => ({ templateId: t.id, name: t.name, version: t.version, description: t.description, source: t.source })),
      hub: published.flatMap((a) => {
        const own = held.get(a.resourceId);
        return own?.fit !== 'fits' ? [] : [{ assetKey: a.assetKey, templateId: a.resourceId, name: a.name, latestVersion: a.latestVersion, category: a.category, description: a.shortDescription, tags: a.tags, inOrkest: true, orkestVersion: own.version }];
      }),
      // Connectors listed on Camunda Marketplace whose template file says it works with this version: chosen by that template's id.
      community: listed.flatMap(({ i, fit }) => (fit !== 'fits' || !i.template ? [] : [{ productId: i.productId, templateId: String(i.template.id), name: i.name, vendor: i.vendor, url: i.url, version: typeof i.template.version === 'number' ? i.template.version : null, hasTemplate: true }])),
      ...(camunda ? { leftOut: {
        libraryUnknown: [...held.values()].filter((t) => t.fit === 'unknown').map((t) => t.name),
        libraryOther: [...held.values()].filter((t) => t.fit === 'other').length,
        hubUnchecked: published.filter((a) => !held.has(a.resourceId)).length,
        marketUnknown: listed.filter((x) => x.fit === 'unknown').length,
        marketOther: listed.filter((x) => x.fit === 'other').length,
      } } : {}),
      // Camunda's built-in connectors that work with the project's Camunda version (every such version, newest first). Empty when the version or the index is not known.
      builtin: !market || !camunda ? [] : market.connectors.flatMap((c) => {
        const versions = c.versions.filter((v) => engineHolds(v.engine, camunda)).map((v) => v.version);
        return versions.length === 0 ? [] : [{ templateId: c.templateId, name: nameFromId(c.templateId), version: versions[0], versions }];
      }),
    };
  }

  /** The Camunda Hub catalog as a build for this version may see it: what Studio holds and fits, and what it does not hold yet (checked when it is added). */
  hubFor(camunda: string): (Candidates['hub'][number] & { camundaChecked: boolean })[] {
    const fitting = this.candidates(camunda).hub.map((h) => ({ ...h, camundaChecked: true }));
    const held = new Set(this.list().map((t) => t.id));
    const unchecked = (this.snapshot()?.assets ?? []).filter((a) => !a.unpublished && !held.has(a.resourceId)).map((a) => ({
      assetKey: a.assetKey, templateId: a.resourceId, name: a.name, latestVersion: a.latestVersion, category: a.category, description: a.shortDescription, tags: a.tags, inOrkest: false, orkestVersion: null, camundaChecked: false,
    }));
    return [...fitting, ...unchecked];
  }

  /** Why a connector asked for directly cannot be used for this Camunda version, in plain words; null when there is no reason of that kind to give. */
  refusal(source: unknown, templateId: unknown, camunda: string | null): string | null {
    if (!camunda) return 'No Camunda version is chosen for this project yet, so no connector can be chosen. Choose a version first.';
    if (typeof templateId !== 'string' || !TEMPLATE_ID.test(templateId)) return null;
    const held = this.read(templateId);
    const asset = source === 'hub' ? this.snapshot()?.assets.find((a) => a.resourceId === templateId && !a.unpublished) : undefined;
    if (asset && !held) return 'Add this template to Orkest first (Settings > Connectors), then choose it.';
    const listing = source === 'community' ? this.community()?.items.find((i) => i.template?.id === templateId) : undefined;
    const template: Record<string, unknown> | null | undefined = source === 'community' ? listing?.template : source === 'orkest' || asset ? held?.template : undefined;
    if (!template) return null;
    const fit = fitOf(declaredRange(template), camunda);
    return fit === 'fits' ? null : misfit(String(template.name ?? templateId), fit, camunda);
  }

  /**
   * Why a recorded pick of a connector no longer holds for this Camunda version, in plain words; null while it does. Nothing is changed: the person
   * reads it and chooses again.
   */
  choiceProblem(choice: { decision: string; source?: string; templateId?: string; templateVersion?: number }, camunda: string | null): string | null {
    const { source, templateId, templateVersion } = choice;
    if (choice.decision !== 'user' || !templateId || source === 'engine' || !camunda) return null;
    if (source === 'builtin') {
      const named = `${nameFromId(templateId)} version ${templateVersion}`;
      const found = this.marketplaceIndex()?.connectors.find((c) => c.templateId === templateId)?.versions.find((v) => v.version === templateVersion);
      if (!found) return `Studio cannot tell whether ${named} works with Camunda ${camunda}: it is not in the list of built-in connectors Studio last read. Choose again.`;
      const fit = fitOf(found.engine, camunda);
      return fit === 'fits' ? null : `${misfit(named, fit, camunda)} Choose again.`;
    }
    const held = TEMPLATE_ID.test(templateId) ? this.read(templateId) : null;
    if (!held) return `Studio no longer holds the connector you chose (${templateId}). Choose again.`;
    const fit = fitOf(declaredRange(held.template), camunda);
    if (fit !== 'fits') return `${misfit(held.template.name, fit, camunda)} Choose again.`;
    return held.template.version === templateVersion ? null : `Studio now holds version ${held.template.version} of ${held.template.name}, not version ${templateVersion} that you chose. Choose it again to use version ${held.template.version}.`;
  }

  /** Every current template that works with this Camunda version, as a file, for the folder a build reads. */
  currentTemplates(camunda: string | null): { id: string; json: string }[] {
    return this.list(camunda).filter((s) => s.fit === 'fits').flatMap((s) => {
      const found = this.read(s.id);
      return found ? [{ id: s.id, json: JSON.stringify(found.template, null, 2) + '\n' }] : [];
    });
  }
}

/** The text of one built-in connector's template (see template-text.ts), with the version it was read from. */
export interface MarketplaceText extends TemplateText {
  version: number;
}

/** What `candidates()` returns: the file a build reads to offer the person a choice of connector. */
export interface Candidates {
  note: string;
  /** The Camunda version everything listed works with; null when the project has none (nothing is then listed). */
  camunda?: string | null;
  /** What is not listed, and why: counts, and the names of the person's own templates that declare no version. */
  leftOut?: { libraryUnknown: string[]; libraryOther: number; hubUnchecked: number; marketUnknown: number; marketOther: number };
  snapshotAt: string | null;
  builtinAt: string | null;
  orkest: { templateId: string; name: string; version: number; description: string | null; source: TemplateSource }[];
  hub: { assetKey: string; templateId: string; name: string; latestVersion: number; category: string | null; description: string | null; tags: string[]; inOrkest: boolean; orkestVersion: number | null }[];
  builtin: { templateId: string; name: string; version: number; versions: number[] }[];
  /** Listed on Camunda Marketplace (marketplace.camunda.com) with a ready template file that works with the version. */
  community: { productId: number; templateId: string; name: string; vendor: string | null; url: string; version: number | null; hasTemplate: boolean }[];
}

interface PublishItem { id: string; template: ValidTemplate; readme: string; category: string | null; tags: string[] }

/** The one sentence about a connector that is not for this Camunda version. */
export const misfit = (name: string, fit: TemplateFit, camunda: string): string =>
  fit === 'unknown' ? `${name} does not say which Camunda version it works with, so it is not used for Camunda ${camunda}.` : `${name} does not work with Camunda ${camunda}.`;

/** What a project's choices screen says about the connectors left out of its lists. */
export function leftOutNotes(c: Candidates): string[] {
  if (c.camunda === null) return ['No Camunda version is chosen for this project yet, so no connector can be listed.'];
  const o = c.leftOut;
  if (!o || !c.camunda) return [];
  const out: string[] = [];
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  if (o.libraryUnknown.length > 0) out.push(`Not offered, because they do not say which Camunda version they work with: ${o.libraryUnknown.join(', ')} (your Orkest library). To offer one, edit it under Settings > Connectors and add the Camunda version it works with.`);
  if (o.libraryOther > 0) out.push(`${n(o.libraryOther, 'template in your Orkest library is', 'templates in your Orkest library are')} for other Camunda versions and not offered.`);
  if (o.hubUnchecked > 0) out.push(`${n(o.hubUnchecked, 'template in your Camunda Hub catalog is', 'templates in your Camunda Hub catalog are')} not shown: the catalog does not say which Camunda version a template works with. Add one under Settings > Connectors; it is offered here if it works with Camunda ${c.camunda}.`);
  if (o.marketOther > 0) out.push(`${n(o.marketOther, 'Camunda Marketplace listing is', 'Camunda Marketplace listings are')} for other Camunda versions and not offered.`);
  if (o.marketUnknown > 0) out.push(`${n(o.marketUnknown, 'Camunda Marketplace listing does', 'Camunda Marketplace listings do')} not say which Camunda version ${o.marketUnknown === 1 ? 'it works' : 'they work'} with, so ${o.marketUnknown === 1 ? 'it is' : 'they are'} not offered.`);
  return out;
}

const toItem = (template: ValidTemplate, meta: Meta): PublishItem => ({ id: template.id, template, readme: meta.readme, category: meta.category ?? null, tags: meta.tags ?? [] });
