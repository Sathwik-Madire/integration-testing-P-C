import { CircleAlert, CircleCheck, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { MarketplaceList, TemplateDetail, TemplateSummary } from '../../../shared/types';
import { shortDate } from '../lib/catalog';
import { field, primary, secondary } from '../lib/ui';

export interface MarketplaceApi {
  /** What Studio last read (no network); null before the first Refresh. */
  marketplace: (camunda?: string) => Promise<MarketplaceList | null>;
  /** Reads the public index from Camunda's Marketplace. */
  refreshMarketplace: (camunda?: string) => Promise<MarketplaceList>;
  addMarketplace: (templateId: string, camunda?: string) => Promise<TemplateDetail>;
}

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/**
 * Camunda's built-in connectors as the Marketplace lists them: only those with a version that works with the Camunda version shown. Nothing is read until
 * the person presses Refresh (a public list: no credential is sent), and a connector is only kept in Studio's library when they press Add.
 */
export function MarketplaceTab({ templates, io, onChanged, camunda }: { templates: TemplateSummary[] | null; io: MarketplaceApi; onChanged: () => void; camunda?: string }) {
  const [read, setList] = useState<MarketplaceList | null>(null);
  // A list read for another version is never shown while the new one is on its way.
  const list = read && (!camunda || read.camunda === camunda) ? read : null;
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [search, setSearch] = useState('');
  const searchId = useId();

  useEffect(() => {
    let current = true;
    setLoaded(false);
    setNote(null);
    Promise.resolve().then(() => io.marketplace(camunda)).then((l) => current && (setList(l), setLoaded(true)), () => current && setLoaded(true));
    return () => { current = false; };
  }, [io, camunda]);

  async function refresh() {
    setBusy(true);
    setNote(null);
    try {
      setList(await io.refreshMarketplace(camunda));
    } catch (e) {
      setNote({ ok: false, text: errText(e, 'Could not read the Marketplace.') });
    } finally {
      setBusy(false);
    }
  }

  async function add(templateId: string, held: boolean) {
    setAdding(templateId);
    setNote(null);
    try {
      const saved = await io.addMarketplace(templateId, camunda);
      setNote({ ok: true, text: held ? `Updated ${saved.name} to version ${saved.version}. The earlier copy is kept in its history.` : `Added ${saved.name} (version ${saved.version}) to Orkest. Builds can use it.` });
      onChanged();
    } catch (e) {
      setNote({ ok: false, text: errText(e, 'Could not add it.') });
    } finally {
      setAdding(null);
    }
  }

  const held = (id: string) => templates?.find((t) => t.id === id);
  const q = search.trim().toLowerCase();
  const rows = (list?.items ?? []).filter((i) => q === '' || i.name.toLowerCase().includes(q) || i.templateId.toLowerCase().includes(q));

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="m-0 max-w-prose text-label text-haze">
          Camunda&apos;s built-in connectors, as listed by the Camunda Marketplace{list?.camunda ? ` for Camunda ${list.camunda}` : ''}. This public list is read only when you press Refresh. Adding one keeps a copy in
          Orkest, which builds can then use. Partner and community connectors are not listed here; import their template files instead.
        </p>
        <button type="button" className={`${list ? secondary : primary} inline-flex items-center gap-2`} disabled={busy} onClick={() => void refresh()}>
          {busy ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : list ? <RefreshCw size={15} aria-hidden="true" /> : null}
          {busy ? 'Reading…' : list ? 'Refresh Marketplace' : 'Read the Marketplace'}
        </button>
      </div>

      <div aria-live="polite" className="mt-2 min-h-5 text-label">
        {note && (
          <p role={note.ok ? 'status' : 'alert'} className={`m-0 inline-flex items-start gap-1.5 ${note.ok ? 'text-buoy' : 'text-reef'}`}>
            {note.ok ? <CircleCheck size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> : <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <span>{note.text}</span>
          </p>
        )}
        {!note && list && (
          <p className="m-0 text-haze">
            {list.camunda
              ? `Read ${shortDate(list.fetchedAt)}: ${list.items.length} ${list.items.length === 1 ? 'connector works' : 'connectors work'} with Camunda ${list.camunda}.${list.hidden > 0 ? ` ${list.hidden} ${list.hidden === 1 ? 'other has' : 'others have'} no version for it and ${list.hidden === 1 ? 'is' : 'are'} not shown.` : ''}`
              : 'Choose a Camunda version to see the connectors that work with it.'}
          </p>
        )}
      </div>

      {loaded && !list && <p className="m-0 mt-2 max-w-prose text-haze">Press “Read the Marketplace” to see Camunda&apos;s built-in connectors.</p>}

      {list && (
        <>
          <div className="relative mt-3 max-w-md">
            <label htmlFor={searchId} className="sr-only">Search connectors</label>
            <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-haze" />
            <input id={searchId} type="search" value={search} placeholder="Search connectors" autoComplete="off" onChange={(e) => setSearch(e.target.value)} className={`${field} pl-9`} />
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[40rem] border-collapse text-left text-label">
              <thead>
                <tr className="border-b border-rule text-haze">
                  <th scope="col" className="py-2 pr-3 font-semibold">Connector</th>
                  <th scope="col" className="py-2 pr-3 font-semibold">{list.camunda ? `Version for Camunda ${list.camunda}` : 'Version'}</th>
                  <th scope="col" className="py-2 pr-3 font-semibold">In Orkest</th>
                  <th scope="col" className="py-2 font-semibold"><span className="sr-only">Action</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((i) => {
                  const copy = held(i.templateId);
                  const canAdd = i.version !== null && (!copy || copy.version < i.version);
                  return (
                    <tr key={i.templateId} className="border-b border-rule">
                      <th scope="row" className="py-2 pr-3 font-semibold">{i.name}<span className="block font-mono text-small font-normal text-haze">{i.templateId}</span></th>
                      <td className="py-2 pr-3">{`Version ${i.version}`}</td>
                      <td className="py-2 pr-3">{!copy ? 'Not added' : `Version ${copy.version}${copy.fit === 'other' ? ' (for other Camunda versions)' : copy.fit === 'unknown' ? ' (names no Camunda version)' : ''}`}</td>
                      <td className="py-2 text-right">
                        {canAdd && (
                          <button type="button" className={secondary} disabled={adding !== null} aria-label={`${copy ? 'Update' : 'Add to Orkest'}: ${i.name}`} onClick={() => void add(i.templateId, copy !== undefined)}>
                            {adding === i.templateId ? (copy ? 'Updating…' : 'Adding…') : copy ? 'Update' : 'Add to Orkest'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length === 0 && list.camunda && <p className="m-0 mt-3 text-haze">{q === '' ? `No built-in connector works with Camunda ${list.camunda}.` : 'No connector matches this search.'}</p>}
          </div>
        </>
      )}
    </div>
  );
}
