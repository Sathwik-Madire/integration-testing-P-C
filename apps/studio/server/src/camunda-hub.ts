import { execFile } from 'node:child_process';
import { HUB_CREDENTIALS } from '../../shared/hub-credentials.js';
import type { CatalogAsset, CatalogResult, CatalogUsageStatus } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { isCentralMode, secretStore } from './openbao/store.js';

/**
 * Reads the organization's catalog from Camunda Hub (SaaS), on the person's click, and nothing else.
 *
 * Network rules (the only places Studio talks to, written once, never taken from a request):
 *  - POST https://login.cloud.camunda.io/oauth/token : the OAuth client-credentials exchange (audience api.cloud.camunda.io);
 *  - POST https://hub.camunda.io/api/v2/catalog/assets/search : the catalog list.
 * Any other address is refused before a request is made, redirects are refused, and every call has a time limit.
 * Camunda's documentation lists these as the SaaS defaults (docs.camunda.io/docs/apis-tools/hub-api-saas/authentication).
 *
 * The Client ID and Client secret are read at the moment of use: from the secret store, else (for ones saved before it) the variable, then the
 * Windows user settings. They live in memory for this one call: they are never logged, returned, kept, or put into an error.
 */
const TOKEN_URL = 'https://login.cloud.camunda.io/oauth/token';
const AUDIENCE = 'api.cloud.camunda.io';
const CATALOG_SEARCH_URL = 'https://hub.camunda.io/api/v2/catalog/assets/search';
const API_BASE = 'https://hub.camunda.io/api/v2';
const INGESTION_URL = `${API_BASE}/catalog/assets/ingestion`;
/** A key Hub gives an asset or a file: only these characters, so it can sit in an address without changing where it goes. */
const KEY = /^[A-Za-z0-9._~-]{1,128}$/;
/** The only requests Studio ever makes, as method + address. Anything else is refused before it is sent. */
const FILE_SEARCH_URL = `${API_BASE}/files/search`;
const FIXED = new Set([`POST ${TOKEN_URL}`, `POST ${CATALOG_SEARCH_URL}`, `PUT ${INGESTION_URL}`, `POST ${FILE_SEARCH_URL}`]);
const FILES = `${API_BASE}/files/`;
export function isAllowed(method: string, url: string): boolean {
  if (FIXED.has(`${method} ${url}`)) return true;
  return method === 'GET' && url.startsWith(FILES) && KEY.test(url.slice(FILES.length));
}

const TIMEOUT_MS = 15_000;
const PAGE_LIMIT = 100;
const STATUSES: readonly string[] = ['UP_TO_DATE', 'UPDATE_AVAILABLE', 'DEPRECATED', 'UNUSED', 'RETIRED'];

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
/** Runs a program with fixed arguments and gives back what it printed; rejects on failure. */
type RunRead = (file: string, args: string[]) => Promise<string>;

const defaultRead: RunRead = (file, args) =>
  new Promise((resolve, reject) => {
    try {
      execFile(file, args, { timeout: 5000, windowsHide: true, shell: false, maxBuffer: 64 * 1024 }, (error, stdout) => (error === null ? resolve(String(stdout)) : reject(new Error('failed'))));
    } catch {
      reject(new Error('failed'));
    }
  });

/** The value of one credential: the secret store first, then this process's environment, then the user's settings (Windows only). */
async function readUserVariable(name: string, { env = process.env, platform = process.platform, run = defaultRead }: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; run?: RunRead } = {}): Promise<string | undefined> {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,70}$/.test(name)) return undefined;
  // With the shared vault the credential comes from the signed-in person's store only: not this process's environment and not the Windows user settings.
  if (isCentralMode()) return secretStore().shared().get(name) || undefined;
  const fromProcess = secretStore().shared().get(name) || env[name];
  if (fromProcess) return fromProcess;
  if (platform !== 'win32') return undefined;
  try {
    const out = await run('reg', ['query', 'HKCU\\Environment', '/v', name]);
    const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ' '));
    const match = line && /^\S+\s+REG_(?:EXPAND_)?SZ\s+(\S+)$/.exec(line);
    return match ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

interface HubDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run?: RunRead;
  fetchImpl?: FetchLike;
  now?: () => Date;
}

async function call(fetchImpl: FetchLike, method: 'POST' | 'GET' | 'PUT', url: string, init: RequestInit): Promise<Response> {
  if (!isAllowed(method, url)) throw new HttpError('Studio only talks to Camunda Hub for this.', 500);
  try {
    return await fetchImpl(url, { ...init, method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new HttpError('Studio could not reach Camunda Hub. Check your internet connection and try again.', 502);
  }
}

async function accessToken(clientId: string, clientSecret: string, fetchImpl: FetchLike): Promise<string> {
  const body = new URLSearchParams({ grant_type: 'client_credentials', audience: AUDIENCE, client_id: clientId, client_secret: clientSecret });
  const res = await call(fetchImpl, 'POST', TOKEN_URL, { headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() });
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new HttpError('Camunda did not accept these credentials. Revoke them in Settings and save the ones from Camunda Console again.', 400);
  }
  if (!res.ok) throw new HttpError('Camunda could not give an access token right now. Try again in a moment.', 502);
  const data: unknown = await res.json().catch(() => null);
  const token = data && typeof data === 'object' ? (data as { access_token?: unknown }).access_token : undefined;
  if (typeof token !== 'string' || token === '') throw new HttpError('Camunda answered without an access token.', 502);
  return token;
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** One item of the answer, or null when it is not shaped like a catalog asset (it is then left out, never guessed at). */
function toAsset(raw: unknown): CatalogAsset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.assetKey !== 'string' || typeof r.name !== 'string') return null;
  const usage = (r.usage && typeof r.usage === 'object' ? r.usage : {}) as Record<string, unknown>;
  const status = typeof usage.status === 'string' && STATUSES.includes(usage.status) ? (usage.status as CatalogUsageStatus) : 'UNUSED';
  return {
    assetKey: r.assetKey,
    name: r.name,
    resourceId: text(r.resourceId) ?? '',
    shortDescription: text(r.shortDescription),
    category: text(r.category),
    tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : [],
    latestVersion: count(r.latestVersion),
    unpublished: r.unpublished === true,
    created: text(r.created) ?? '',
    updated: text(r.updated) ?? '',
    usage: { status, workspaceCount: count(usage.workspaceCount), projectCount: count(usage.projectCount), projectsOnLatestVersionCount: count(usage.projectsOnLatestVersionCount) },
  };
}

/** Reads the saved credentials and exchanges them for a short-lived access token. Never returns or logs a credential. */
async function signIn({ env = process.env, platform = process.platform, run, fetchImpl = (u, i) => fetch(u, i) }: HubDeps): Promise<{ token: string; fetchImpl: FetchLike }> {
  const [idName, secretName] = HUB_CREDENTIALS.map((c) => c.name);
  const clientId = await readUserVariable(idName, { env, platform, run });
  const clientSecret = await readUserVariable(secretName, { env, platform, run });
  const missing: string[] = [];
  if (!clientId) missing.push(idName);
  if (!clientSecret) missing.push(secretName);
  if (!clientId || !clientSecret) throw new HttpError(`Save ${missing.join(' and ')} in Settings first. Studio reads them from the secret store on this computer.`, 400);
  return { token: await accessToken(clientId, clientSecret, fetchImpl), fetchImpl };
}

const bearer = (token: string, extra: Record<string, string> = {}): Record<string, string> => ({ Authorization: `Bearer ${token}`, Accept: 'application/json', ...extra });

function failOn(res: Response, what: string): never {
  if (res.status === 401) throw new HttpError('Camunda Hub did not accept the sign-in. Check the credentials in Settings.', 400);
  if (res.status === 403) throw new HttpError(`These credentials may not ${what}. In Camunda Console, give the client the needed access to the Hub API.`, 403);
  throw new HttpError('Camunda Hub could not do that right now. Try again in a moment.', 502);
}

/** Signs in with the saved credentials and reads the catalog. Throws HttpError with a plain sentence; never with a value. */
export async function fetchHubCatalog(deps: HubDeps = {}): Promise<CatalogResult> {
  const { token, fetchImpl } = await signIn(deps);
  return listCatalog(token, fetchImpl, deps.now ?? (() => new Date()));
}

async function listCatalog(token: string, fetchImpl: FetchLike, now: () => Date): Promise<CatalogResult> {
  const res = await call(fetchImpl, 'POST', CATALOG_SEARCH_URL, {
    headers: bearer(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ page: { limit: PAGE_LIMIT }, sort: [{ field: 'updated', order: 'DESC' }] }),
  });
  if (!res.ok) failOn(res, 'read the catalog');
  const data: unknown = await res.json().catch(() => null);
  const items = data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items) ? (data as { items: unknown[] }).items : null;
  if (items === null) throw new HttpError('Camunda Hub answered in a form Studio does not understand.', 502);
  const assets = items.map(toAsset).filter((a): a is CatalogAsset => a !== null);
  const page = (data as { page?: { totalItems?: unknown } }).page;
  const total = typeof page?.totalItems === 'number' ? Math.max(page.totalItems, assets.length) : assets.length;
  return { assets, total, fetchedAt: now().toISOString() };
}

const SHAPE = 'Camunda Hub answered in a form Studio does not understand.';

/** How many template files of the organization's projects are opened looking for one asset; each one is a request. */
const MAX_FILES_OPENED = 40;

/**
 * Looks for the contents of a catalog asset's newest version. Camunda Hub has no call that returns a catalog asset's own copy (its "usage" calls
 * list the diagrams that use it, which are not the template), so Studio looks through the element template files in the organization's projects
 * for one with the asset's id and its newest version. A catalog that was published from a repository usually has no such file; then Studio says so
 * plainly and the person imports the files instead. The asset itself is looked up in Hub's own list (nothing about it comes from the browser).
 */
export async function pullHubTemplate(assetKey: string, deps: HubDeps = {}): Promise<{ template: unknown; asset: CatalogAsset }> {
  if (!KEY.test(assetKey)) throw new HttpError('That is not a catalog asset.', 400);
  const { token, fetchImpl } = await signIn(deps);
  const asset = (await listCatalog(token, fetchImpl, deps.now ?? (() => new Date()))).assets.find((a) => a.assetKey === assetKey);
  if (!asset) throw new HttpError('Camunda Hub no longer lists that asset. Refresh the catalog.', 404);

  const found = await call(fetchImpl, 'POST', FILE_SEARCH_URL, {
    headers: bearer(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ filter: { type: 'element-template' }, page: { limit: PAGE_LIMIT } }),
  });
  if (!found.ok) failOn(found, 'search project files');
  const foundData: unknown = await found.json().catch(() => null);
  const items = foundData && typeof foundData === 'object' && Array.isArray((foundData as { items?: unknown }).items) ? (foundData as { items: unknown[] }).items : null;
  if (items === null) throw new HttpError(SHAPE, 502);

  let olderVersion: number | null = null;
  for (const item of items.slice(0, MAX_FILES_OPENED)) {
    const key = (item as { fileKey?: unknown } | null)?.fileKey;
    if (typeof key !== 'string' || !KEY.test(key)) continue;
    const file = await call(fetchImpl, 'GET', `${FILES}${key}`, { headers: bearer(token) });
    if (!file.ok) continue;
    const content = ((await file.json().catch(() => null)) as { content?: unknown } | null)?.content;
    if (typeof content !== 'string') continue;
    let template: unknown;
    try {
      template = JSON.parse(content);
    } catch {
      continue;
    }
    const t = template as { id?: unknown; version?: unknown } | null;
    if (!t || typeof t !== 'object' || t.id !== asset.resourceId) continue;
    if (t.version === asset.latestVersion) return { template, asset };
    if (typeof t.version === 'number') olderVersion = Math.max(olderVersion ?? 0, t.version);
  }

  if (olderVersion !== null) {
    throw new HttpError(`The template files in your Hub projects only hold version ${olderVersion} of this template, and the catalog has version ${asset.latestVersion}. Use Import files to load version ${asset.latestVersion} from your catalog repository.`, 409);
  }
  throw new HttpError("Hub's API does not give out a catalog asset's own copy, and no template file in your Hub projects holds this template. This is usual for a catalog published from a repository. Use Import files to load the template .json and README.md from that repository.", 409);
}

export interface PublishFile { id: string; template: unknown; readme: string; category: string | null; tags: string[] }

/** The README that goes with a template: Hub reads its front matter to link it to the template file, then shows the text below it. */
export function readmeFor(file: PublishFile): string {
  const lines = ['---', `template: ${file.id}.json`];
  if (file.category) lines.push(`category: ${JSON.stringify(file.category)}`);
  if (file.tags.length > 0) lines.push(`tags: [${file.tags.map((t) => JSON.stringify(t)).join(', ')}]`);
  lines.push('---', '');
  // Whatever front matter the README already had is dropped: Studio writes the one Hub needs.
  const body = file.readme.replace(/^---[\s\S]*?\n---\s*/, '');
  return `${lines.join('\n')}\n${body}`;
}

/** The source name Studio publishes under, so what Studio sends is kept apart from assets that came from elsewhere. */
const PUBLISH_SOURCE = 'orkest-ai';

/** Sends the given templates to the organization's catalog (Camunda's ingestion call). Only called after the person confirmed. */
export async function publishToHub(files: PublishFile[], deps: HubDeps = {}): Promise<void> {
  if (files.length === 0) throw new HttpError('Nothing to publish.', 400);
  const { token, fetchImpl } = await signIn(deps);
  const form = new FormData();
  for (const f of files) {
    form.append('template', new Blob([JSON.stringify(f.template, null, 2)], { type: 'application/json' }), `${f.id}.json`);
    form.append('readme', new Blob([readmeFor(f)], { type: 'text/markdown' }), `${f.id}.md`);
  }
  form.append('source', PUBLISH_SOURCE);
  // No Content-Type header: the multipart boundary is set from the form itself.
  const res = await call(fetchImpl, 'PUT', INGESTION_URL, { headers: bearer(token), body: form });
  if (res.status === 400) throw new HttpError('Camunda Hub refused the template. A changed template needs a higher version than the one in the catalog, and the README needs its front matter.', 400);
  if (!res.ok) failOn(res, 'publish to the catalog (it needs create and update access)');
}
