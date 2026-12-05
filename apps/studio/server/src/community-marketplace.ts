import { HttpError } from './errors.js';
import { validateTemplate, type CommunityItem, type TemplateLibrary } from './template-library.js';

/**
 * The connectors listed on Camunda Marketplace (marketplace.camunda.com), the public store where partners and the community offer connectors. It is a
 * different list from the built-in connectors (marketplace.cloud.camunda.io, see marketplace.ts). Both addresses below are public: no credential is sent.
 *
 *  - GET /api/internal/storefront/v1/listingPage?cat=<Connectors>&page=n : the listed connectors, 12 a page (name, short text, address of the listing).
 *  - GET /api/marketplace/v1/products/<id> : one listing; where its author offers a ready template, the address of that template file is in it.
 *  - GET <template address> : the template file, only from raw.githubusercontent.com and only when it looks like a plain .json path.
 *
 * A listing with a template file can be chosen (Studio keeps the file in its library). A listing without one is shown with a link to its page only.
 * Redirects are refused, every call has a time limit and a size cap, and the person is never kept waiting for any of it.
 */
const SITE = 'https://marketplace.camunda.com';
/** The Marketplace's own id for its "Connectors" category (every sub-category of it is included). */
const CONNECTORS_CATEGORY = 107792;
const TEMPLATE_FILE = /^https:\/\/raw\.githubusercontent\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?!(?:[^/]+\/)*\.{1,2}(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,300}\.json$/;
const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 6 * 1024 * 1024;
const MAX_PAGES = 60;

export interface ListedProduct { productId: number; name: string; vendor: string | null; url: string; blurb: string; description: string }
export interface CommunityActions {
  listing(): Promise<ListedProduct[]>;
  /** What a listing's own page says: the address of its template file (null when its author offers none) and whether it is labelled an inbound or an outbound connector. */
  detail(productId: number): Promise<{ templateUrl: string | null; direction: 'inbound' | 'outbound' | 'unknown' }>;
  file(url: string): Promise<unknown>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

async function getJson(fetchImpl: FetchLike, url: string): Promise<unknown> {
  if (!url.startsWith(`${SITE}/api/`) && !TEMPLATE_FILE.test(url)) throw new HttpError('Studio only reads the Camunda Marketplace listing and the template files it points to.', 500);
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' } });
  } catch {
    throw new HttpError('Studio could not reach the Camunda Marketplace. Check your internet connection and try again.', 502);
  }
  if (!res.ok) throw new HttpError('The Camunda Marketplace could not answer right now. Try again in a moment.', 502);
  const text = await res.text().catch(() => '');
  if (text.length > MAX_JSON_BYTES) throw new HttpError('The Camunda Marketplace answered with more than Studio accepts.', 502);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError('The Camunda Marketplace answered in a form Studio does not understand.', 502);
  }
}

const text = (v: unknown, max = 2000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The first plain template-file address found anywhere in a product's own text. */
export function findTemplateUrl(product: unknown): string | null {
  const found = JSON.stringify(product ?? null).match(/https:\/\/raw\.githubusercontent\.com\/[A-Za-z0-9._/-]+\.json/g) ?? [];
  return found.find((u) => TEMPLATE_FILE.test(u)) ?? null;
}

/** Keeps the template of a Marketplace listing in Orkest's library (a newer copy than the one held replaces it, the old one backed up) and says which version is held. */
export function importCommunityTemplate(library: TemplateLibrary, templateId: string): { version: number } {
  const item = library.community()?.items.find((i) => i.template && i.template.id === templateId);
  const valid = item?.template ? validateTemplate(item.template) : null;
  if (!valid || !valid.ok) throw new HttpError('Studio has no usable template for that Marketplace listing.', 409);
  const held = library.versionOf(templateId);
  if (held !== null && held >= valid.template.version) return { version: held };
  library.save({ template: valid.template, source: 'marketplace' }, held === null ? 'create' : 'pull');
  return { version: valid.template.version };
}

/** The listing's own "Connector Type" label (an attribute group the Marketplace keeps), read as inbound or outbound. */
export function directionLabel(product: unknown): 'inbound' | 'outbound' | 'unknown' {
  const tags = Array.isArray(obj(product).tags) ? (obj(product).tags as unknown[]) : [];
  const group = tags.map(obj).find((g) => text(g.name, 60).toLowerCase() === 'connector type');
  const values = (Array.isArray(group?.children) ? (group.children as unknown[]) : []).map((c) => text(obj(c).name, 80).toLowerCase());
  const outbound = values.some((v) => v.startsWith('outbound'));
  const inbound = values.some((v) => v.startsWith('inbound'));
  return outbound === inbound ? 'unknown' : outbound ? 'outbound' : 'inbound';
}

export function realCommunityActions(fetchImpl: FetchLike = (u, i) => fetch(u, i)): CommunityActions {
  return {
    async listing() {
      const out: ListedProduct[] = [];
      let pages = 1;
      for (let page = 1; page <= Math.min(pages, MAX_PAGES); page++) {
        const body = obj(await getJson(fetchImpl, `${SITE}/api/internal/storefront/v1/listingPage?cat=${CONNECTORS_CATEGORY}&order=NEWEST_FIRST&page=${page}&locale=en-US`));
        const lp = obj(body.listingProducts);
        pages = Number(obj(lp.pagination).nbPages) || 1;
        const items = Array.isArray(lp.items) ? lp.items : [];
        for (const raw of items) {
          const i = obj(raw);
          const id = i.id;
          if (typeof id !== 'number' || typeof i.name !== 'string' || typeof i.url !== 'string') continue;
          out.push({ productId: id, name: text(i.name, 200), vendor: text(i.vendorName, 200) || null, url: i.url.startsWith('/') ? `${SITE}${i.url}` : i.url, blurb: text(i.blurb, 400), description: text(i.description) });
        }
      }
      if (out.length === 0) throw new HttpError('The Camunda Marketplace answered in a form Studio does not understand.', 502);
      return out.filter((p) => p.url.startsWith(`${SITE}/`));
    },
    async detail(productId) {
      const product = await getJson(fetchImpl, `${SITE}/api/marketplace/v1/products/${productId}`);
      return { templateUrl: findTemplateUrl(product), direction: directionLabel(product) };
    },
    file: (url) => getJson(fetchImpl, url),
  };
}

/**
 * Brings Studio's copy of the Marketplace listing up to date: reads the list, then, for a listing not seen before, its template file. A listing already
 * known is kept as it is. A file that cannot be read leaves that listing without a template (tried again next time). Never throws.
 */
export async function readCommunity(library: TemplateLibrary, actions: CommunityActions, concurrency = 4): Promise<void> {
  let listed: ListedProduct[];
  try {
    listed = await actions.listing();
  } catch {
    return;
  }
  const known = new Map(library.community()?.items.map((i) => [i.productId, i]) ?? []);
  const items: CommunityItem[] = listed.map((p) => {
    const old = known.get(p.productId);
    return { ...p, templateUrl: old?.templateUrl ?? null, template: old?.template ?? null, looked: old?.looked ?? false, direction: old?.direction ?? 'unknown' };
  });
  const todo = items.filter((i) => !i.looked || (i.templateUrl !== null && i.template === null));
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++];
      try {
        if (!item.looked) {
          const seen = await actions.detail(item.productId);
          item.templateUrl = seen.templateUrl;
          item.direction = seen.direction;
          item.looked = true;
        }
        if (item.templateUrl !== null && item.template === null) {
          const valid = validateTemplate(await actions.file(item.templateUrl));
          if (valid.ok) item.template = valid.template as unknown as Record<string, unknown>;
          else item.templateUrl = null;
        }
      } catch {
        /* left as it is: tried again next time */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  try {
    library.saveCommunity({ fetchedAt: new Date().toISOString(), items });
  } catch {
    /* tried again next time */
  }
}
