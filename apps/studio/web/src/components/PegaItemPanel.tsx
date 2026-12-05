import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PegaEnglishSection, PegaItemDetail } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { secondary } from '../lib/ui';
import { XmlViewer } from './XmlViewer';

/** The item as it is read once: the detail, the error, or neither while it loads. A newer item replaces the old one only when it arrives. */
function useItem(slug: string, id: string): { item: PegaItemDetail | null; error: string; loading: boolean; retry: () => void } {
  const [state, setState] = useState<{ id: string; item: PegaItemDetail | null; error: string } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    api.pegaItem(slug, id).then(
      (item) => current && setState({ id, item, error: '' }),
      (e: unknown) => current && setState({ id, item: null, error: e instanceof ApiError ? e.message : 'The details could not be read. Try again.' }),
    );
    return () => { current = false; };
  }, [slug, id, tick]);
  const mine = state?.id === id ? state : null;
  return { item: mine?.item ?? null, error: mine?.error ?? '', loading: mine === null, retry: () => { setState(null); setTick((t) => t + 1); } };
}

export function EnglishView({ sections }: { sections: PegaEnglishSection[] }) {
  return (
    <div className="grid gap-5">
      {sections.map((s, i) => (
        <section key={`${s.heading}-${i}`} aria-labelledby={`pega-en-${i}`}>
          <h4 id={`pega-en-${i}`} className="m-0 mb-1.5 text-label font-semibold text-ink">{s.heading}</h4>
          {s.paragraphs?.map((p, k) => <p key={k} className="m-0 mb-1.5 max-w-prose text-body text-ink">{p}</p>)}
          {s.items && s.items.length > 0 && <ul className="m-0 grid max-w-prose list-disc gap-1 pl-5 text-body text-ink marker:text-haze">{s.items.map((t, k) => <li key={k}>{t}</li>)}</ul>}
          {s.facts && s.facts.length > 0 && (
            <dl className="m-0 grid max-w-prose grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-body">
              {s.facts.map((f, k) => <div key={k} className="contents"><dt className="text-haze">{f.label}</dt><dd className="m-0 break-words text-ink">{f.value}</dd></div>)}
            </dl>
          )}
        </section>
      ))}
    </div>
  );
}

const SOURCE_WORDS: Record<PegaItemDetail['xml']['source'], string> = {
  'export-xml': 'From the export', 'export-xml-excerpt': 'Piece of the export XML', 'rendered-record': 'Rendered from the decoded record', none: 'No XML',
};

type Tab = 'english' | 'xml';

/**
 * One workflow, step or rule of the Pega graph, in two screens: what it is in plain English, and its complete XML document.
 * It reads the detail from the server when it opens, follows links to related items, and keeps its own way back.
 */
export function PegaItemPanel({ slug, itemId, onClose }: { slug: string; itemId: string; onClose: () => void }) {
  const [trail, setTrail] = useState<string[]>([itemId]);
  const [tab, setTab] = useState<Tab>('english');
  useEffect(() => { setTrail([itemId]); setTab('english'); }, [itemId]);
  const id = trail[trail.length - 1];
  const { item, error, loading, retry } = useItem(slug, id);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus(); }, [itemId]);
  const open = useCallback((next: string) => { setTrail((t) => [...t, next]); setTab('english'); }, []);
  const tabs: { id: Tab; label: string }[] = [{ id: 'english', label: 'In plain English' }, { id: 'xml', label: 'XML' }];
  const onTabKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    setTab((t) => (t === 'english' ? 'xml' : 'english'));
    requestAnimationFrame(() => document.getElementById(`pega-tab-${tab === 'english' ? 'xml' : 'english'}`)?.focus());
  };
  return (
    <aside role="dialog" aria-modal="false" aria-label="Item details" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
      className="fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-rule bg-ground shadow-[-8px_0_24px_-12px_rgb(0_0_0/0.25)] sm:w-[min(52rem,92vw)]">
      <header className="flex items-start justify-between gap-3 border-b border-rule px-4 py-3">
        <div className="min-w-0">
          {trail.length > 1 && <button type="button" className="mb-1 text-label text-haze underline-offset-4 hover:text-ink hover:underline" onClick={() => setTrail((t) => t.slice(0, -1))}>Back</button>}
          <p className="m-0 text-small font-semibold text-haze">{item?.kindLabel ?? 'Details'}</p>
          <h3 className="m-0 truncate text-section font-semibold text-ink">{item?.title ?? (loading ? 'Reading…' : 'Not available')}</h3>
          {item?.subtitle && <p className="m-0 truncate text-label text-haze">{item.subtitle}</p>}
        </div>
        <button ref={closeRef} type="button" aria-label="Close details" className={`${secondary} inline-flex w-9 shrink-0 items-center justify-center !px-0`} onClick={onClose}><X size={16} aria-hidden="true" /></button>
      </header>
      <div role="tablist" aria-label="How to read this item" onKeyDown={onTabKey} className="flex gap-1 border-b border-rule px-4 pt-2">
        {tabs.map((t) => (
          <button key={t.id} id={`pega-tab-${t.id}`} role="tab" type="button" aria-selected={tab === t.id} aria-controls={`pega-panel-${t.id}`} tabIndex={tab === t.id ? 0 : -1} onClick={() => setTab(t.id)}
            className={`-mb-px h-9 rounded-t-[8px] border-b-2 px-3 text-label font-medium ${tab === t.id ? 'border-course text-ink' : 'border-transparent text-haze hover:text-ink'}`}>{t.label}</button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">
        {loading && <p role="status" aria-busy="true" className="m-0 text-haze">Reading the details…</p>}
        {error && <div role="alert"><p className="m-0 mb-3 text-red-700">{error}</p><button type="button" className={secondary} onClick={retry}>Try again</button></div>}
        {item && tab === 'english' && (
          <div id="pega-panel-english" role="tabpanel" aria-labelledby="pega-tab-english" className="grid gap-6">
            <EnglishView sections={item.english} />
            {(item.parent || item.related.length > 0) && (
              <section aria-labelledby="pega-related">
                <h4 id="pega-related" className="m-0 mb-1.5 text-label font-semibold text-ink">Open a related item</h4>
                <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
                  {[...(item.parent ? [item.parent] : []), ...item.related].slice(0, 60).map((l, i) => (
                    <li key={`${l.id}-${i}`}><button type="button" onClick={() => open(l.id)} className="rounded-full border border-rule px-3 py-1 text-label text-ink hover:border-ink hover:bg-surface"><span className="text-haze">{l.relation}: </span>{l.label}</button></li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
        {item && tab === 'xml' && (
          <div id="pega-panel-xml" role="tabpanel" aria-labelledby="pega-tab-xml" className="flex min-h-0 flex-1 flex-col gap-2">
            <p className="m-0 max-w-prose text-label text-haze"><span className="font-semibold text-ink">{SOURCE_WORDS[item.xml.source]}.</span> {item.xml.note}</p>
            {item.xml.truncated && <p role="status" className="m-0 text-label font-medium text-amber-900">The document has {item.xml.totalChars.toLocaleString()} characters; only the first part is shown here.</p>}
            {item.xml.text === '' ? <p className="m-0 text-haze">There is no XML for this item.</p> : <div className="flex min-h-[24rem] flex-1 flex-col"><XmlViewer text={item.xml.text} label={`XML of ${item.title}`} /></div>}
          </div>
        )}
      </div>
    </aside>
  );
}
