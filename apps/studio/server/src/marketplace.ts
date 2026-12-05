import { createRequire } from 'node:module';
import type { MarketplaceConnector, MarketplaceIndex, TemplateFit } from '../../shared/types.js';
import { HttpError } from './errors.js';
import type { MarketplaceText, TemplateLibrary } from './template-library.js';
import { templateText } from './template-text.js';

/**
 * Camunda's Marketplace index of its built-in ("out of the box") connectors, and the template files it points to. Both are public: no credential
 * is sent, and nothing but these two kinds of address is ever asked for.
 *
 *  - GET https://marketplace.cloud.camunda.io/api/v1/ootb-connectors : one JSON object, template id -> [{ version, ref, engine }], newest first.
 *    (This index is described by Camunda's own issues, not by its documentation, so a shape Studio does not recognise is refused plainly.)
 *  - GET <ref> : a template file at a pinned commit of github.com/camunda/connectors, only when it looks exactly like that (see REF below).
 *
 * Redirects are refused, every call has a time limit, and an answer larger than the cap is refused.
 */
const INDEX_URL = 'https://marketplace.cloud.camunda.io/api/v1/ootb-connectors';
/** A template file of Camunda's connectors repository at one commit: nothing else is ever fetched. */
const REF = /^https:\/\/raw\.githubusercontent\.com\/camunda\/connectors\/[0-9a-f]{40}\/(?!(?:[^/]+\/)*\.{1,2}(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,300}\.json$/;
const TEMPLATE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const TIMEOUT_MS = 15_000;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_TEMPLATE_BYTES = 2 * 1024 * 1024;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

async function get(fetchImpl: FetchLike, url: string, max: number): Promise<string> {
  const allowed = url === INDEX_URL || REF.test(url);
  if (!allowed) throw new HttpError('Studio only reads the Marketplace index and the template files it points to.', 500);
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' } });
  } catch {
    throw new HttpError('Studio could not reach the Camunda Marketplace. Check your internet connection and try again.', 502);
  }
  if (!res.ok) throw new HttpError('The Camunda Marketplace could not answer right now. Try again in a moment.', 502);
  const text = await res.text().catch(() => '');
  if (text.length > max) throw new HttpError('The Camunda Marketplace answered with more than Studio accepts.', 502);
  return text;
}

/**
 * "io.camunda.connectors.fooBar.v2" -> "Foo Bar", "io.camunda.connectors.inbound.Foo.BoundaryEvent.v1" -> "Inbound Foo Boundary Event". A readable name made from the
 * whole id (without Camunda's own prefix and the version), so "Boundary" and "Receive" say which service they belong to. The template file has the real name.
 */
export function nameFromId(id: string): string {
  const parts = id.split('.').filter((p) => p !== '' && !/^v\d+$/i.test(p));
  while (parts.length > 1 && /^(io|camunda|connectors|com|org|mcp)$/i.test(parts[0])) parts.shift();
  const spaced = parts.join(' ').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced.replace(/(^|\s)([a-z])/g, (_m, space: string, c: string) => space + c.toUpperCase()) || id;
}

/** The `engines.camunda` range a template (or an index entry) declares, or null when it declares none. */
export function declaredRange(template: unknown): string | null {
  const range = (template as { engines?: { camunda?: unknown } } | null | undefined)?.engines?.camunda;
  return typeof range === 'string' && range.trim() !== '' ? range.trim() : null;
}

type Version = [number, number, number];
const ROWS = (createRequire(import.meta.url)('../../../../.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json') as { versions: { id: string; templateEngineVersion: string }[] }).versions;

const compare = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** One comparator of a range ("^8.9", ">=8.6.0", "8.x") against a version; false for anything not understood. */
function comparatorHolds(comparator: string, have: Version): boolean {
  const m = /^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(comparator);
  if (!m) return comparator === '*';
  const given = [m[2], m[3], m[4]].map((p) => (p === undefined || /^[xX*]$/.test(p) ? null : Number(p)));
  const low: Version = [given[0] as number, given[1] ?? 0, given[1] === null ? 0 : given[2] ?? 0];
  /** The first version after everything the written (possibly shortened) version stands for. */
  const next: Version = given[1] === null ? [low[0] + 1, 0, 0] : given[2] === null ? [low[0], low[1] + 1, 0] : [low[0], low[1], low[2] + 1];
  switch (m[1]) {
    case '^': return compare(have, low) >= 0 && compare(have, low[0] > 0 ? [low[0] + 1, 0, 0] : [0, low[1] + 1, 0]) < 0;
    case '~': return compare(have, low) >= 0 && compare(have, given[1] === null ? [low[0] + 1, 0, 0] : [low[0], low[1] + 1, 0]) < 0;
    case '>=': return compare(have, low) >= 0;
    case '>': return compare(have, next) >= 0;
    case '<': return compare(have, low) < 0;
    case '<=': return compare(have, next) < 0;
    default: return compare(have, low) >= 0 && compare(have, next) < 0;
  }
}

/**
 * Whether a declared range such as "^8.9" holds for a Camunda version such as "8.9", read as c8ctl and the Modeler read it: against the version's
 * `templateEngineVersion` in camunda-versions.json. A missing range, or one written in a form not understood, does not hold: nothing is guessed.
 * The build check reads ranges the same way (.claude/skills/orkest-core/scripts/connector_options.py).
 */
export function engineHolds(range: string | null, camunda: string): boolean {
  if (range === null || range.trim() === '') return false;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(ROWS.find((r) => r.id === camunda)?.templateEngineVersion ?? camunda);
  if (!m) return false;
  const have: Version = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  return range.split('||').some((part) => {
    const comparators = part.trim().replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1').split(/\s+/).filter(Boolean);
    return comparators.length > 0 && comparators.every((c) => comparatorHolds(c, have));
  });
}

/** Whether a connector can be used with a Camunda version: it fits, it is for other versions, or it does not say. */
export function fitOf(range: string | null, camunda: string): TemplateFit {
  return range === null ? 'unknown' : engineHolds(range, camunda) ? 'fits' : 'other';
}

/** The index, checked: only entries shaped like { version, ref, engine } with a ref of the one allowed kind are kept. */
function parseIndex(text: string, now: () => Date = () => new Date()): MarketplaceIndex {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError('The Camunda Marketplace answered in a form Studio does not understand.', 502);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError('The Camunda Marketplace answered in a form Studio does not understand.', 502);
  const connectors: MarketplaceConnector[] = [];
  for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!TEMPLATE_ID.test(id) || !Array.isArray(list)) continue;
    const versions = list.flatMap((v) => {
      const e = v as { version?: unknown; ref?: unknown; engine?: unknown } | null;
      if (!e || typeof e.version !== 'number' || !Number.isInteger(e.version) || typeof e.ref !== 'string' || !REF.test(e.ref)) return [];
      const engine = e.engine && typeof e.engine === 'object' ? (e.engine as { camunda?: unknown }).camunda : undefined;
      return [{ version: e.version, ref: e.ref, engine: typeof engine === 'string' ? engine : null }];
    });
    if (versions.length > 0) connectors.push({ templateId: id, name: nameFromId(id), versions: versions.sort((a, b) => b.version - a.version) });
  }
  if (connectors.length === 0) throw new HttpError('The Camunda Marketplace answered in a form Studio does not understand.', 502);
  return { fetchedAt: now().toISOString(), connectors: connectors.sort((a, b) => a.name.localeCompare(b.name)) };
}

export async function fetchMarketplaceIndex(fetchImpl: FetchLike = (u, i) => fetch(u, i), now?: () => Date): Promise<MarketplaceIndex> {
  return parseIndex(await get(fetchImpl, INDEX_URL, MAX_INDEX_BYTES), now);
}

/** The newest version of a connector that works with this Camunda version, or null. */
export function newestFor(connector: MarketplaceConnector, camunda: string) {
  return connector.versions.find((v) => engineHolds(v.engine, camunda)) ?? null;
}

/** Reads one template file the index points to. The text is returned parsed and nothing is run. */
export async function fetchTemplateFile(ref: string, fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<unknown> {
  const text = await get(fetchImpl, ref, MAX_TEMPLATE_BYTES);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError('The template file the Marketplace points to is not readable JSON.', 502);
  }
}

/**
 * Reads, once, the template file of every built-in connector that works with this Camunda version and keeps what it says about itself (see template-text.ts),
 * a few at a time. A file that cannot be read is skipped and tried again later; nothing here ever throws. This is what lets a step be matched to a connector
 * by the connector's own words, with no list of related words kept in Studio.
 */
export async function readMarketplaceTexts(library: TemplateLibrary, actions: { file(ref: string): Promise<unknown> }, camunda: string, concurrency = 4): Promise<void> {
  const index = library.marketplaceIndex();
  if (!index) return;
  const texts = library.marketplaceTexts();
  const todo = index.connectors.flatMap((c) => {
    const v = newestFor(c, camunda);
    return v && texts[c.templateId]?.version !== v.version ? [{ id: c.templateId, version: v.version, ref: v.ref }] : [];
  });
  let next = 0;
  let saved = 0;
  const flush = () => { try { library.saveMarketplaceTexts(texts); } catch { /* tried again next time */ } };
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++];
      try {
        const found: MarketplaceText = { ...templateText(await actions.file(item.ref)), version: item.version };
        texts[item.id] = found;
        if (++saved % 20 === 0) flush();
      } catch {
        /* skipped for now */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (saved > 0) flush();
}
