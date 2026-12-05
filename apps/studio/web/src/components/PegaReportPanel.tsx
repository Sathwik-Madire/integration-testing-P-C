import { useEffect, useMemo, useState } from 'react';
import type { PegaConversionReport } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { field, secondary } from '../lib/ui';
import { Markdown } from './Markdown';

/** The report of one project, read when the panel opens and again when the graph was rebuilt (`version`). */
export function usePegaConversionReport(slug: string, version: string): { report: PegaConversionReport | null; error: string; loading: boolean; retry: () => void } {
  const [state, setState] = useState<{ key: string; report: PegaConversionReport | null; error: string } | null>(null);
  const [tick, setTick] = useState(0);
  const key = `${slug}|${version}|${tick}`;
  useEffect(() => {
    let current = true;
    api.pegaConversionReport(slug).then(
      (report) => current && setState({ key, report, error: '' }),
      (e: unknown) => current && setState({ key, report: null, error: e instanceof ApiError ? e.message : 'The report could not be read. Try again.' }),
    );
    return () => { current = false; };
  }, [slug, key]);
  const mine = state?.key === key ? state : null;
  return { report: mine?.report ?? state?.report ?? null, error: mine?.error ?? '', loading: mine === null && state?.report == null, retry: () => setTick((t) => t + 1) };
}

/** The service's own implementation report (workflows, step types, service levels, routing and timers), read only when the person asks for it. */
function ImplementationReport({ slug }: { slug: string }) {
  const [state, setState] = useState<{ text: string } | { error: string } | 'idle' | 'loading'>('idle');
  const load = () => {
    setState('loading');
    api.pegaReport(slug).then((text) => setState({ text }), (e: unknown) => setState({ error: e instanceof ApiError ? e.message : 'The implementation report could not be read.' }));
  };
  return (
    <div className="mt-5">
      <h4 className="m-0 mb-1 text-label font-semibold">Implementation report</h4>
      <p className="m-0 mb-2 max-w-prose text-label text-haze">Workflows, step types, service levels, routing and timers, as the service counted them.</p>
      {state === 'idle' && <button type="button" className={secondary} onClick={load}>Show the implementation report</button>}
      {state === 'loading' && <p role="status" aria-busy="true" className="m-0 text-haze">Reading the implementation report…</p>}
      {typeof state === 'object' && 'error' in state && <div role="alert"><p className="m-0 mb-2 text-red-700">{state.error}</p><button type="button" className={secondary} onClick={load}>Try again</button></div>}
      {typeof state === 'object' && 'text' in state && <div className="rounded-[10px] border border-rule bg-surface p-4"><Markdown variant="plate">{state.text}</Markdown></div>}
    </div>
  );
}

const itemId = (rowId: string): string => (rowId.startsWith('wf:') ? rowId : `rule:${rowId}`);

/**
 * The report beside the graph: what the Pega export holds and what in it is unclear. Nothing about conversion.
 * Choosing a line opens that rule's details.
 */
export function PegaReportPanel({ slug, version, onOpen, compact = false }: { slug: string; version: string; onOpen: (id: string) => void; compact?: boolean }) {
  const { report, error, loading, retry } = usePegaConversionReport(slug, version);
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');
  const rows = useMemo(() => {
    const n = search.trim().toLowerCase();
    return (report?.rows ?? []).filter((r) => (kind === '' || r.kind === kind) && (n === '' || `${r.name} ${r.kindLabel} ${r.className} ${r.openPoints.join(' ')}`.toLowerCase().includes(n)));
  }, [report, kind, search]);
  if (loading) return <p role="status" aria-busy="true" className="m-0 text-haze">Preparing the report…</p>;
  if (error && !report) return <div role="alert"><p className="m-0 mb-3 text-red-700">{error}</p><button type="button" className={secondary} onClick={retry}>Try again</button></div>;
  if (!report) return null;
  const c = report.counts;
  return (
    <section aria-label="Conversion report" className="min-w-0">
      <h3 className="m-0 text-section font-semibold">What the Pega export holds</h3>
      <p className="m-0 mt-1 max-w-prose text-label text-haze">Counted from the graph built from the export. Nothing is estimated.{report.markdownFile ? ` Also saved as ${report.markdownFile}.` : ''}</p>
      <dl className="m-0 mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-body sm:grid-cols-4">
        {[['Workflows', c.workflows], ['Steps', c.steps], ['Connections', c.connections], ['Rules', c.rulesInExport]].map(([l, v]) => (
          <div key={String(l)}><dt className="text-small text-haze">{l}</dt><dd className="m-0 text-title font-semibold">{v}</dd></div>
        ))}
      </dl>
      <p className="m-0 mt-2 text-label text-haze">{c.rulesModelled} rules listed below. Records decoded: {c.recordsDecoded} of {c.recordsInExport}.</p>
      {report.openQuestions.length > 0 && (
        <div className="mt-4 rounded-[10px] border border-rule bg-surface p-3">
          <h4 className="m-0 text-label font-semibold">Open questions ({report.openQuestions.length})</h4>
          <ul className="m-0 mt-1 grid list-disc gap-1 pl-5 text-label text-ink">{report.openQuestions.slice(0, compact ? 4 : 30).map((q, i) => <li key={i}>{q}</li>)}</ul>
          {compact && report.openQuestions.length > 4 && <p className="m-0 mt-1 text-small text-haze">{report.openQuestions.length - 4} more in the full report.</p>}
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="block min-w-[9rem] text-small text-haze">Kind
          <select className={`${field} mt-0.5`} value={kind} onChange={(e) => setKind(e.target.value)}><option value="">All kinds</option>{report.groups.map((g) => <option key={g.kind} value={g.kind}>{g.label} ({g.total})</option>)}</select>
        </label>
        <label className="block min-w-[10rem] flex-1 text-small text-haze">Find
          <input type="search" className={`${field} mt-0.5`} value={search} placeholder="Name or class" onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>
      <p role="status" className="m-0 mt-2 text-small text-haze">{rows.length} of {report.rows.length} items shown.</p>
      {rows.length === 0 ? <p className="mt-2 text-haze">{report.rows.length === 0 ? 'The graph holds no modelled rules yet.' : 'Nothing matches. Clear the filter or the search.'}</p> : (
        <ul className="m-0 mt-2 grid list-none gap-1.5 p-0">
          {rows.map((r) => (
            <li key={r.id} className="rounded-[10px] border border-rule bg-surface px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button type="button" onClick={() => onOpen(itemId(r.id))} className="min-w-0 truncate text-left text-body font-medium text-ink underline-offset-4 hover:underline" aria-label={`Open details of ${r.kindLabel} ${r.name}`}>{r.name}</button>
              </div>
              <p className="m-0 text-small text-haze">{r.kindLabel} · {r.className || 'no class'}</p>
              {!compact && r.openPoints.length > 0 && <p className="m-0 mt-0.5 text-label text-amber-900">Unclear: {r.openPoints.join('; ')}</p>}
            </li>
          ))}
        </ul>
      )}
      {!compact && <ImplementationReport slug={slug} />}
    </section>
  );
}
