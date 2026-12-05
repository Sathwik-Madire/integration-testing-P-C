import { CircleAlert, CircleCheck, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CatalogAsset, CatalogResult, CatalogUsageStatus, TemplateDetail, TemplateSummary } from '../../../shared/types';
import { api } from '../api/client';
import {
  BROWSE_SORT_LABEL, browse, type BrowseFilter, type BrowseSort, categoriesOf, hasUpdate, insightsOf, NO_FILTER, NO_USAGE_FILTER, shortDate, STATUS_LABEL,
  tagsOf, usageRows, type UsageFilter, type UsageSort,
} from '../lib/catalog';
import { field, primary, secondary } from '../lib/ui';
import { CONNECTOR_PREFILL } from '../state/pages';
import { useStored } from '../state/store';
import type { Starter } from '../lib/templates';
import { Markdown } from './Markdown';
import { MarketplaceTab, type MarketplaceApi } from './MarketplaceTab';
import { realTemplatesApi, TemplateLibrary, type TemplatesApi } from './TemplateLibrary';

const CATALOG_STATE = 'connectors/catalog';
type Tab = 'browse' | 'usage' | 'templates' | 'marketplace';

interface CatalogApi extends TemplatesApi, MarketplaceApi {
  list: (camunda?: string) => Promise<TemplateSummary[]>;
  pull: (assetKey: string, camunda?: string) => Promise<TemplateDetail>;
}

const realCatalogApi: CatalogApi = {
  ...realTemplatesApi, list: (camunda) => api.templates(camunda), pull: (key, camunda) => api.pullTemplate(key, camunda),
  marketplace: (camunda) => api.marketplace(camunda), refreshMarketplace: (camunda) => api.refreshMarketplace(camunda), addMarketplace: (id, camunda) => api.addMarketplace(id, camunda),
};

/**
 * What Studio offers beside an asset, from both sides. From Hub: "Update" when Hub has a newer version than Studio's copy, or when Hub says an update is
 * available and Studio has no copy yet; "Add to Orkest" when Studio has no copy. From Studio: "Publish update" when Studio's own copy is ahead of Hub.
 */
function actionFor(asset: CatalogAsset, copy: TemplateSummary | undefined): 'add' | 'update' | 'publish' | null {
  if (!copy) return hasUpdate(asset) ? 'update' : 'add';
  if (copy.version > asset.latestVersion) return 'publish';
  return copy.version < asset.latestVersion ? 'update' : null;
}

interface Pulling {
  /** The asset being pulled now, or null. */
  busy: string | null;
  copyOf: (asset: CatalogAsset) => TemplateSummary | undefined;
  onPull: (asset: CatalogAsset) => void;
  /** Opens the publish step for the template Studio holds (it is ahead of Hub). */
  onPublish: (id: string) => void;
}

/** What is not known about an asset's Camunda version: Camunda Hub does not say, so only Orkest's copy of the template can. */
const versionNote = (copy: TemplateSummary | undefined): string | null =>
  !copy ? 'Camunda version checked when you add it' : copy.fit === 'unknown' ? 'Does not say which Camunda version it works with, so projects are not offered it' : null;

/** The button beside a template: "Update" when Studio's copy is older than the newest version in Hub, "Add to Orkest" when it has none. */
function UpdateButton({ asset, pulling }: { asset: CatalogAsset; pulling: Pulling }) {
  const copy = pulling.copyOf(asset);
  const kind = actionFor(asset, copy);
  if (kind === null || asset.unpublished) return null;
  if (kind === 'publish' && copy) {
    return (
      <button type="button" className={secondary} aria-label={`Publish update: ${asset.name}`} onClick={(e) => { e.stopPropagation(); pulling.onPublish(copy.id); }}>
        Publish update
      </button>
    );
  }
  const working = pulling.busy === asset.assetKey;
  const label = kind === 'add' ? 'Add to Orkest' : 'Update';
  return (
    <button type="button" className={secondary} disabled={pulling.busy !== null} aria-label={`${label}: ${asset.name}`} onClick={(e) => { e.stopPropagation(); pulling.onPull(asset); }}>
      {working ? (kind === 'add' ? 'Adding…' : 'Updating…') : label}
    </button>
  );
}

const STATUS_TONE: Record<CatalogUsageStatus, string> = {
  UP_TO_DATE: 'bg-surface text-buoy',
  UPDATE_AVAILABLE: 'bg-raised text-lantern',
  DEPRECATED: 'bg-raised text-reef',
  UNUSED: 'bg-surface text-haze',
  RETIRED: 'bg-surface text-haze',
};

function StatusPill({ status }: { status: CatalogUsageStatus }) {
  return <span className={`inline-block rounded-full px-2.5 py-0.5 text-small font-semibold ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>;
}

function Select<T extends string>({ label, value, onChange, children }: { label: string; value: T; onChange: (v: T) => void; children: ReactNode }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="sr-only">{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as T)} className={`${field} w-auto min-w-[10rem]`}>{children}</select>
    </div>
  );
}

function SearchBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="relative min-w-[14rem] flex-1">
      <label htmlFor={id} className="sr-only">Search catalog assets</label>
      <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-haze" />
      <input id={id} type="search" value={value} placeholder="Search catalog assets" autoComplete="off" onChange={(e) => onChange(e.target.value)} className={`${field} pl-9`} />
    </div>
  );
}

/** The asset's name as a button: clicking it opens the asset. */
function OpenName({ asset, onOpen, className = '' }: { asset: CatalogAsset; onOpen: (a: CatalogAsset) => void; className?: string }) {
  return <button type="button" onClick={() => onOpen(asset)} className={`bg-transparent p-0 text-left underline-offset-4 hover:underline ${className}`}>{asset.name}</button>;
}

function Card({ asset, onOpen, pulling }: { asset: CatalogAsset; onOpen: (a: CatalogAsset) => void; pulling: Pulling }) {
  const copy = pulling.copyOf(asset);
  return (
    <li className="flex flex-col rounded-[8px] border border-rule bg-ground p-4 transition-colors hover:bg-surface">
      <div className="flex items-start justify-between gap-2">
        <span aria-hidden="true" className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-raised text-label font-semibold">{asset.name.charAt(0).toUpperCase()}</span>
        {hasUpdate(asset) && <StatusPill status="UPDATE_AVAILABLE" />}
      </div>
      <h4 className="m-0 mt-3 text-body font-semibold"><OpenName asset={asset} onOpen={onOpen} /></h4>
      {asset.category && <span className="mt-1 inline-block w-fit rounded-[10px] border border-rule px-2 py-0.5 text-small">{asset.category}</span>}
      <p className="m-0 mt-3 line-clamp-4 flex-1 text-label text-haze">{asset.shortDescription ?? 'No description.'}</p>
      {asset.tags.length > 0 && <p className="m-0 mt-2 text-small text-haze">{asset.tags.join(' · ')}</p>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3 text-small text-haze">
        <span>{asset.unpublished ? 'Unpublished' : 'Published'} · v{asset.latestVersion}</span>
        <span>{shortDate(asset.updated)}</span>
      </div>
      <p className="m-0 mt-1 text-small text-haze">{copy ? `In Orkest: version ${copy.version}${copy.version > asset.latestVersion ? ' (ahead of Hub)' : ''}` : 'Not in Orkest yet'}</p>
      {versionNote(copy) && <p className="m-0 mt-1 text-small text-lantern">{versionNote(copy)}</p>}
      <div className="mt-2 empty:hidden"><UpdateButton asset={asset} pulling={pulling} /></div>
    </li>
  );
}

function BrowseTab({ assets, onOpen, pulling }: { assets: CatalogAsset[]; onOpen: (a: CatalogAsset) => void; pulling: Pulling }) {
  const [filter, setFilter] = useState<BrowseFilter>(NO_FILTER);
  const rows = browse(assets, filter);
  const dirty = JSON.stringify(filter) !== JSON.stringify(NO_FILTER);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox value={filter.search} onChange={(search) => setFilter((f) => ({ ...f, search }))} />
        <Select label="Category" value={filter.category} onChange={(category) => setFilter((f) => ({ ...f, category }))}>
          <option value="">Category</option>
          {categoriesOf(assets).map((c) => <option key={c} value={c}>{c}</option>)}
        </Select>
        <Select label="Tags" value={filter.tag} onChange={(tag) => setFilter((f) => ({ ...f, tag }))}>
          <option value="">Tags</option>
          {tagsOf(assets).map((t) => <option key={t} value={t}>{t}</option>)}
        </Select>
        <Select<BrowseSort> label="Sort by" value={filter.sort} onChange={(sort) => setFilter((f) => ({ ...f, sort }))}>
          {(Object.keys(BROWSE_SORT_LABEL) as BrowseSort[]).map((s) => <option key={s} value={s}>{BROWSE_SORT_LABEL[s]}</option>)}
        </Select>
        <button type="button" className={secondary} disabled={!dirty} onClick={() => setFilter(NO_FILTER)}>Reset filters</button>
      </div>
      {rows.length === 0 ? (
        <p className="m-0 mt-6 text-haze">{assets.length === 0 ? 'Your organization has no catalog assets yet.' : 'No asset matches these filters.'}</p>
      ) : (
        <ul className="m-0 mt-4 grid list-none gap-4 p-0 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {rows.map((a) => <Card key={a.assetKey} asset={a} onOpen={onOpen} pulling={pulling} />)}
        </ul>
      )}
    </div>
  );
}

function Stat({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-[8px] border border-rule p-4">
      <h4 className="m-0 text-label font-semibold">{title}</h4>
      <div className="mt-2">{children}</div>
    </div>
  );
}

const Figure = ({ value, label }: { value: number; label: string }) => (
  <div className="min-w-[4.5rem]"><p className="m-0 text-section font-semibold">{value}</p><p className="m-0 text-small text-haze">{label}</p></div>
);

function UsageTab({ assets, onOpen, pulling }: { assets: CatalogAsset[]; onOpen: (a: CatalogAsset) => void; pulling: Pulling }) {
  const [filter, setFilter] = useState<UsageFilter>(NO_USAGE_FILTER);
  const i = insightsOf(assets);
  const rows = usageRows(assets, filter);
  return (
    <div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat title={`${i.total} total ${i.total === 1 ? 'asset' : 'assets'}`}>
          <div className="flex flex-wrap gap-4"><Figure value={i.used} label="Used" /><Figure value={i.unused} label="Unused" /><Figure value={i.retired} label="Retired" /></div>
          <p className="m-0 mt-2 text-small text-haze">{i.adoption}% adoption rate</p>
        </Stat>
        <Stat title="Used asset status">
          <div className="flex flex-wrap gap-4"><Figure value={i.upToDate} label="Up to date" /><Figure value={i.updateAvailable} label="Update available" /><Figure value={i.deprecated} label="Deprecated" /></div>
        </Stat>
        <Stat title="Most adopted">
          {i.mostAdopted ? (
            <><p className="m-0 text-body font-semibold">{i.mostAdopted.name}</p><p className="m-0 text-small text-haze">{i.mostAdopted.projects} {i.mostAdopted.projects === 1 ? 'project' : 'projects'}</p></>
          ) : <p className="m-0 text-label text-haze">No asset is used yet.</p>}
        </Stat>
        <Stat title="Catalog footprint">
          <div className="flex flex-wrap gap-4"><Figure value={i.workspaceUses} label="Workspace uses" /><Figure value={i.projectUses} label="Project uses" /></div>
        </Stat>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-2">
        <SearchBox value={filter.search} onChange={(search) => setFilter((f) => ({ ...f, search }))} />
        <Select<'' | CatalogUsageStatus> label="Status filter" value={filter.status} onChange={(status) => setFilter((f) => ({ ...f, status }))}>
          <option value="">Status filter</option>
          {(Object.keys(STATUS_LABEL) as CatalogUsageStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </Select>
        <Select<UsageSort> label="Sort by" value={filter.sort} onChange={(sort) => setFilter((f) => ({ ...f, sort }))}>
          <option value="status">Sort by: Status</option>
          <option value="name">Sort by: Name</option>
          <option value="updated">Sort by: Last updated</option>
        </Select>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[40rem] border-collapse text-left text-label">
          <thead>
            <tr className="border-b border-rule text-haze">
              <th scope="col" className="py-2 pr-3 font-semibold">Asset name</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Status</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Workspaces</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Projects</th>
              <th scope="col" className="py-2 pr-3 font-semibold">On latest</th>
              <th scope="col" className="py-2 pr-3 font-semibold">Last updated</th>
              <th scope="col" className="py-2 font-semibold"><span className="sr-only">Update</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.assetKey} className="border-b border-rule">
                <th scope="row" className="py-2 pr-3 font-semibold"><OpenName asset={a} onOpen={onOpen} /></th>
                <td className="py-2 pr-3"><StatusPill status={a.usage.status} /></td>
                <td className="py-2 pr-3">{a.usage.workspaceCount}</td>
                <td className="py-2 pr-3">{a.usage.projectCount}</td>
                <td className="py-2 pr-3">{a.usage.projectsOnLatestVersionCount} / {a.usage.projectCount}</td>
                <td className="py-2 pr-3">{shortDate(a.updated)}</td>
                <td className="py-2 text-right"><UpdateButton asset={a} pulling={pulling} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className="m-0 mt-4 text-haze">{assets.length === 0 ? 'Your organization has no catalog assets yet.' : 'No asset matches these filters.'}</p>}
      </div>
    </div>
  );
}

/** One asset opened: what Camunda Hub tells about it and, when Studio holds a copy, the README of that copy. */
function AssetDetail({ asset, pulling, io, onBack }: { asset: CatalogAsset; pulling: Pulling; io: CatalogApi; onBack: () => void }) {
  const copy = pulling.copyOf(asset);
  const [readme, setReadme] = useState<string | null>(null);
  const copyId = copy?.id;
  const copyVersion = copy?.version;
  useEffect(() => {
    setReadme(null);
    if (!copyId) return;
    let current = true;
    io.get(copyId).then((d) => current && setReadme(d.readme), () => current && setReadme(null));
    return () => { current = false; };
  }, [copyId, copyVersion, io]);

  const row = (label: string, value: ReactNode) => (<><dt className="text-haze">{label}</dt><dd className="m-0">{value}</dd></>);
  return (
    <div>
      <button type="button" className="mb-3 text-label underline underline-offset-4 hover:text-course" onClick={onBack}>← Back to the catalog</button>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="m-0 text-section font-semibold">{asset.name}</h4>
          <p className="m-0 mt-1 flex flex-wrap items-center gap-2 text-label">
            {asset.category && <span className="rounded-[10px] border border-rule px-2 py-0.5 text-small">{asset.category}</span>}
            <StatusPill status={asset.usage.status} />
            {asset.tags.length > 0 && <span className="text-small text-haze">{asset.tags.join(' · ')}</span>}
          </p>
        </div>
        <UpdateButton asset={asset} pulling={pulling} />
      </div>

      <h5 className="m-0 mt-5 text-label font-semibold">README</h5>
      {readme !== null ? (
        <div className="mt-2 max-w-prose"><Markdown variant="plate">{readme}</Markdown></div>
      ) : (
        <>
          <p className="m-0 mt-2 max-w-prose text-body">{asset.shortDescription ?? 'This asset has no description.'}</p>
          <p className="m-0 mt-2 max-w-prose text-small text-haze">
            Camunda Hub&apos;s API gives only this short description, not the full README. {copy ? 'Studio has a copy of this template but could not open its README.' : 'Add the template to Orkest to read and edit a README here.'}
          </p>
        </>
      )}

      <dl className="m-0 mt-5 grid max-w-xl grid-cols-[minmax(8rem,auto)_1fr] gap-x-6 gap-y-1.5 text-label">
        {row('Template id', <span className="font-mono text-[0.85em]">{asset.resourceId || '—'}</span>)}
        {row('Newest version in Hub', `v${asset.latestVersion}`)}
        {row('In Orkest', copy ? `Version ${copy.version}${copy.version < asset.latestVersion ? ' (older than Hub)' : copy.version > asset.latestVersion ? ' (ahead of Hub)' : ''}` : 'Not added yet')}
        {versionNote(copy) && row('Camunda version', versionNote(copy))}
        {row('Catalog', asset.unpublished ? 'Unpublished' : 'Published')}
        {row('Created', shortDate(asset.created))}
        {row('Last updated', shortDate(asset.updated))}
        {row('Used in', `${asset.usage.workspaceCount} ${asset.usage.workspaceCount === 1 ? 'workspace' : 'workspaces'}, ${asset.usage.projectCount} ${asset.usage.projectCount === 1 ? 'project' : 'projects'} (${asset.usage.projectsOnLatestVersionCount} on the newest version)`)}
      </dl>
    </div>
  );
}

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * The organization's Camunda Hub catalog and Studio's own templates, for one Camunda version: what is known to be for other versions is not listed.
 * Nothing is read from Hub until the person presses the button, and then only from Camunda Hub. Credentials are never sent from here: the server reads
 * the saved ones.
 */
export function ConnectorCatalog({ canConnect, camunda, load = () => api.syncCatalog(), io = realCatalogApi }: { canConnect: boolean; camunda: string; load?: () => Promise<CatalogResult>; io?: CatalogApi }) {
  // Kept in memory (never in storage) so leaving Settings and coming back shows the last read.
  const [result, setResult] = useStored<CatalogResult | null>(CATALOG_STATE, null);
  const [tab, setTab] = useState<Tab>('browse');
  const [open, setOpen] = useState<CatalogAsset | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listed, setListed] = useState<{ camunda: string; templates: TemplateSummary[] } | null>(null);
  // A list read for another version is never shown while the new one is on its way.
  const templates = listed?.camunda === camunda ? listed.templates : null;
  const [pullBusy, setPullBusy] = useState<string | null>(null);
  const [pullNote, setPullNote] = useState<{ ok: boolean; text: string } | null>(null);
  // A request to open a template's publish step from a catalog card; `n` makes each request a new one so the library opens again.
  const [publishFor, setPublishFor] = useState<{ id: string; n: number } | null>(null);
  // A request to open the new template form (from the shortcut beside a failed Add or Update); a new number each time.
  const [createFor, setCreateFor] = useState<number | null>(null);
  // A custom connector the person asked to create from a connector step in the chat: the new template form opens with it, once.
  const [prefill, , clearPrefill] = useStored<Starter | null>(CONNECTOR_PREFILL, null);
  const [starter, setStarter] = useState<Starter | undefined>(undefined);
  const tabs = useId();
  const noteRef = useRef<HTMLDivElement>(null);
  // The result of an Update or Add is shown beside the tabs; when the person has scrolled away from the top, it is brought into view.
  useEffect(() => {
    if (pullNote) noteRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [pullNote]);

  useEffect(() => {
    if (!prefill) return;
    setStarter(prefill);
    setOpen(null);
    setPublishFor(null);
    setCreateFor((n) => (n ?? 0) + 1);
    setTab('templates');
    clearPrefill();
  }, [prefill, clearPrefill]);

  const refreshTemplates = useCallback(() => {
    // Started inside a promise, so a failure to even ask (not only a refusal) leaves the list empty instead of breaking the page.
    Promise.resolve().then(() => io.list(camunda)).then((t) => setListed({ camunda, templates: t }), () => setListed((l) => (l?.camunda === camunda ? l : { camunda, templates: [] })));
  }, [io, camunda]);
  useEffect(refreshTemplates, [refreshTemplates]);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      setResult(await load());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read the catalog.');
    } finally {
      setBusy(false);
    }
  }

  async function pull(asset: CatalogAsset) {
    const had = templates?.find((t) => t.id === asset.resourceId);
    setPullBusy(asset.assetKey);
    setPullNote(null);
    try {
      const saved = await io.pull(asset.assetKey, camunda);
      setPullNote({ ok: true, text: had ? `Updated ${saved.name} to version ${saved.version}. The earlier copy is kept in its history.` : `Added ${saved.name} (version ${saved.version}) to Orkest. Builds use this copy.` });
      refreshTemplates();
    } catch (e) {
      setPullNote({ ok: false, text: e instanceof Error ? e.message : 'Could not get the template.' });
    } finally {
      setPullBusy(null);
    }
  }

  const startPublish = (id: string) => {
    setOpen(null);
    setPublishFor((p) => ({ id, n: (p?.n ?? 0) + 1 }));
    setTab('templates');
  };
  const startImport = () => {
    setOpen(null);
    setPublishFor(null);
    setStarter(undefined);
    setCreateFor((n) => (n ?? 0) + 1);
    setTab('templates');
  };
  const pulling: Pulling = { busy: pullBusy, copyOf: (a) => templates?.find((t) => t.id === a.resourceId), onPull: (a) => void pull(a), onPublish: startPublish };
  const hubAsset = (id: string) => result?.assets.find((a) => a.resourceId === id && !a.unpublished);
  const TABS: { id: Tab; label: string }[] = [{ id: 'browse', label: 'Browse assets' }, { id: 'usage', label: 'Asset usage' }, { id: 'marketplace', label: 'Marketplace' }, { id: 'templates', label: 'My templates' }];
  // Browse assets and Asset usage need the Hub connection; the Marketplace and My templates do not.
  const hubTab = tab === 'browse' || tab === 'usage';
  // An asset whose copy in Orkest is for other versions is left out of this version's catalog.
  const assets = (result?.assets ?? []).filter((a) => pulling.copyOf(a)?.fit !== 'other');
  const otherAssets = (result?.assets.length ?? 0) - assets.length;

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="m-0 text-label font-semibold">Organization catalog</h3>
          <p className="m-0 mt-1 max-w-prose text-haze">Browse reusable modeling assets approved by your organization.</p>
        </div>
        <div className="flex flex-col items-start gap-1 sm:items-end">
          <button type="button" className={`${result ? secondary : primary} inline-flex items-center gap-2`} disabled={!canConnect || busy} onClick={() => void connect()}>
            {busy ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : result ? <RefreshCw size={15} aria-hidden="true" /> : null}
            {busy ? 'Reading…' : result ? 'Refresh' : 'Connect to Camunda Hub'}
          </button>
          {!canConnect && <p className="m-0 max-w-xs text-small text-haze sm:text-right">Save both Camunda Hub credentials above first.</p>}
        </div>
      </div>

      <div aria-live="polite" className="mt-2 min-h-5 text-label">
        {error && <p role="alert" className="m-0 inline-flex items-start gap-1.5 text-reef"><CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> <span>{error}</span></p>}
        {!error && result && (
          <p className="m-0 inline-flex items-center gap-1.5 text-buoy">
            <CircleCheck size={15} aria-hidden="true" />
            {`Read from Camunda Hub at ${time(result.fetchedAt)}: ${result.assets.length} ${result.assets.length === 1 ? 'asset' : 'assets'}${result.total > result.assets.length ? ` of ${result.total}` : ''}.`}
          </p>
        )}
      </div>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">Studio contacts only login.cloud.camunda.io and hub.camunda.io, and only when you press a button that needs them.</p>

      <div role="tablist" aria-label="Catalog views" className="mt-4 flex gap-6 border-b border-rule">
        {TABS.map((t) => (
          <button
            key={t.id} type="button" role="tab" id={`${tabs}-${t.id}`} aria-selected={tab === t.id} aria-controls={`${tabs}-panel`}
            onClick={() => { setTab(t.id); setOpen(null); setPublishFor(null); setCreateFor(null); }}
            className={`-mb-px border-b-2 py-2 text-label ${tab === t.id ? 'border-ink font-semibold text-ink' : 'border-transparent text-haze hover:text-ink'}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div ref={noteRef} aria-live="polite" className="mt-3 min-h-5 text-label empty:hidden">
        {pullNote && (
          <p role={pullNote.ok ? 'status' : 'alert'} className={`m-0 inline-flex items-start gap-1.5 rounded-[10px] px-3 py-2 ${pullNote.ok ? 'bg-surface text-buoy' : 'bg-surface text-reef'}`}>
            {pullNote.ok ? <CircleCheck size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> : <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <span>{pullNote.text}</span>
            {!pullNote.ok && <button type="button" className="shrink-0 underline underline-offset-4" onClick={startImport}>Import files instead</button>}
          </p>
        )}
      </div>
      <div role="tabpanel" id={`${tabs}-panel`} aria-labelledby={`${tabs}-${tab}`} className="mt-4">
        {tab === 'marketplace' ? <MarketplaceTab templates={templates} io={io} onChanged={refreshTemplates} camunda={camunda} /> : !hubTab ? (
          <TemplateLibrary
            key={`${publishFor?.n ?? 0}-${createFor ?? 0}`} templates={templates} camunda={camunda} io={io} onChanged={refreshTemplates} initialPublish={publishFor?.id} initialNew={createFor !== null} starter={starter}
            hubLatest={(id) => hubAsset(id)?.latestVersion} onHubUpdate={(id) => { const a = hubAsset(id); if (a) void pull(a); }} hubBusy={pullBusy === null ? null : (templates?.find((t) => hubAsset(t.id)?.assetKey === pullBusy)?.id ?? null)}
          />
        )
          : result === null ? <p className="m-0 max-w-prose text-haze">{canConnect ? 'Press “Connect to Camunda Hub” to read your organization’s catalog.' : 'Your catalog appears here once the credentials are saved and you connect.'}</p>
            : templates === null ? <p className="m-0 text-haze">Loading…</p>
              : open !== null && assets.some((a) => a.assetKey === open.assetKey) ? <AssetDetail asset={open} pulling={pulling} io={io} onBack={() => setOpen(null)} />
                : (
                  <>
                    <p className="m-0 mb-4 max-w-prose text-small text-haze">
                      {`The catalog for Camunda ${camunda}. Camunda Hub does not say which Camunda version a template works with, so Studio checks that when you add it.`}
                      {otherAssets > 0 && ` ${otherAssets} ${otherAssets === 1 ? 'asset is' : 'assets are'} not shown: Orkest's copy is for other Camunda versions.`}
                    </p>
                    {tab === 'browse' ? <BrowseTab assets={assets} onOpen={setOpen} pulling={pulling} /> : <UsageTab assets={assets} onOpen={setOpen} pulling={pulling} />}
                  </>
                )}
      </div>

      {(result !== null || !hubTab) && tab !== 'marketplace' && (
        <p className="m-0 mt-6 max-w-prose text-small text-haze">
          A connector template does not run anything by itself: the connector must be hosted in your own cluster before a process can use it. Camunda does not
          support partner and community connectors.
        </p>
      )}
    </div>
  );
}
