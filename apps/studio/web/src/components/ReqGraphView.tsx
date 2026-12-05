import { ExternalLink } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api/client';
import { KIND, percent, type FlowKind } from '../lib/flowGraph';
import { BAND_WORD, bandOf, buildReqFlow, confidenceOf, counts, isFiltering, kindOf, matching, noFilters, STATUS_WORD, statusOf, titleOf, type ConfidenceBand, type Filters, type ReqGraph, type ReqNode, type StatusKind } from '../lib/reqGraph';
import { field, secondary } from '../lib/ui';
import { FlowGraph } from './FlowGraph';

const KIND_ORDER: FlowKind[] = ['step', 'actor', 'decision', 'connector', 'question'];
const chip = (on: boolean) => `inline-flex min-h-8 items-center rounded-full border px-3 text-label transition ${on ? 'border-course bg-course/10 text-ink' : 'border-control text-haze hover:border-ink hover:text-ink'}`;

/** What one card means, in plain sentences, with the evidence it came from. */
export function Details({ node, graph, onPick }: { node: ReqNode; graph: ReqGraph; onPick: (id: string) => void }) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const sourceName = (ref: string) => graph.meta.sources.find((s) => s.id === ref)?.name || 'a source document';
  const related = [...new Set([...(node.relatedNodes ?? []), ...graph.edges.filter((e) => e.rel === 'corroborates' && e.from === node.id).map((e) => e.to)])].filter((id) => byId.has(id));
  const who = (node.actors ?? []).map((a) => byId.get(a)).filter((a): a is ReqNode => Boolean(a));
  const sure = percent(confidenceOf(node));
  return (
    <div className="text-label">
      <p className="m-0 text-small font-semibold text-haze">{KIND[kindOf(node)].word}</p>
      <h3 className="m-0 mt-0.5 text-body font-semibold">{titleOf(node)}</h3>
      <p className="m-0 mt-1 text-haze">{STATUS_WORD[statusOf(node)]}{sure ? ` · ${sure} sure` : ''}</p>
      {who.length > 0 && <p className="m-0 mt-2"><span className="font-semibold">Done by: </span>{who.map(titleOf).join(', ')}</p>}
      {node.targetSystem && <p className="m-0 mt-2"><span className="font-semibold">Other system: </span>{node.targetSystem}</p>}
      {(node.rules ?? []).length > 0 && (
        <div className="mt-2"><p className="m-0 font-semibold">Rules that apply</p><ul className="m-0 list-disc pl-5">{node.rules?.map((r) => <li key={r}>{r}</li>)}</ul></div>
      )}
      {(node.openItems ?? []).length > 0 && (
        <div className="mt-2"><p className="m-0 font-semibold">Still to settle</p><ul className="m-0 list-disc pl-5">{node.openItems?.map((o) => <li key={o.text}>{o.text}{o.severity === 'blocking' ? ' (must be settled first)' : ''}</li>)}</ul></div>
      )}
      {node.classificationReason && <p className="m-0 mt-2">{node.classificationReason}</p>}
      {related.length > 0 && (
        <div className="mt-2">
          <p className="m-0 font-semibold">Says the same thing</p>
          <ul className="m-0 list-none p-0">{related.slice(0, 6).map((id) => <li key={id}><button type="button" onClick={() => onPick(id)} className="text-left underline underline-offset-4 hover:text-course">{titleOf(byId.get(id) as ReqNode)}</button></li>)}</ul>
        </div>
      )}
      {(node.sources ?? []).length > 0 && (
        <div className="mt-2">
          <p className="m-0 font-semibold">Where this comes from</p>
          <ul className="m-0 mt-1 list-none space-y-2 p-0">
            {node.sources?.map((s, i) => (
              <li key={`${s.ref}-${i}`} className="rounded-[8px] bg-raised p-2">
                <span className="block text-haze">{sourceName(s.ref)}{s.page ? `, page ${s.page}` : s.line ? `, line ${s.line}` : ''}</span>
                {s.fragment && <span className="block break-words">“{s.fragment}”</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** What the person is told when the graph cannot be shown: what happened and what to do. */
export function graphProblem(e: unknown): string {
  if (!(e instanceof ApiError)) return 'The requirements graph could not be shown. Reload the page; if it stays like this, ask the coding agent to build it again.';
  return e.message.includes('not ready') ? `${e.message} It appears here once your documents have been read.` : e.message;
}

/** The requirements graph of a project: what the uploaded documents say, drawn as a flow with lanes, filters, search and details. */
export function ReqGraphView({ slug, height = 'min(64vh, 620px)', pageLink = true, sideDetails = false }: { slug: string; height?: string; pageLink?: boolean; /** Details beside the graph (a page of its own) instead of below it. */ sideDetails?: boolean }) {
  const [graph, setGraph] = useState<ReqGraph | null>(null);
  const [problem, setProblem] = useState('');
  const [filters, setFilters] = useState<Filters>(noFilters);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.requirementsGraph(slug).then(
      (g) => current && setGraph(g),
      (e) => current && setProblem(graphProblem(e)),
    );
    return () => { current = false; };
  }, [slug]);

  const flow = useMemo(() => (graph ? buildReqFlow(graph) : null), [graph]);
  const visible = useMemo(() => (graph && isFiltering(filters) ? matching(graph, filters) : undefined), [graph, filters]);
  if (problem) return <p role="status" className="m-0 text-haze">{problem}</p>;
  if (!graph || !flow) return <p role="status" aria-busy="true" className="m-0 text-haze">Reading the graph…</p>;
  if (graph.nodes.length === 0) return <p className="m-0 text-haze">The documents were read, but no requirements were found in them yet.</p>;
  const node = graph.nodes.find((n) => n.id === selected) ?? null;
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const toggleKind = (k: FlowKind) => setFilters((f) => { const kinds = new Set(f.kinds); if (kinds.has(k)) kinds.delete(k); else kinds.add(k); return { ...f, kinds }; });
  const shown = visible ? visible.size : graph.nodes.length;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="m-0 text-label text-ink">{counts(graph).map((c) => `${c.count} ${c.count === 1 ? KIND[c.kind].word.toLowerCase() : KIND[c.kind].plural.toLowerCase()}`).join(' · ')}</p>
        {pageLink && (
          <a href={`#/graph/${encodeURIComponent(slug)}`} target="_blank" rel="noopener noreferrer" className={`${secondary} ml-auto inline-flex items-center gap-2`}>
            <ExternalLink size={15} aria-hidden="true" /> Open in a new page
          </a>
        )}
      </div>
      <details className="mb-3" open={isFiltering(filters) || undefined}>
      <summary className="cursor-pointer select-none text-label text-haze">Filter or search</summary>
      <div role="group" aria-label="Filters" className="mt-2 flex flex-wrap items-center gap-2">
        {KIND_ORDER.filter((k) => graph.nodes.some((n) => kindOf(n) === k)).map((k) => (
          <button key={k} type="button" aria-pressed={filters.kinds.has(k)} onClick={() => toggleKind(k)} className={chip(filters.kinds.has(k))}>{KIND[k].plural}</button>
        ))}
        <label className="inline-flex items-center gap-1.5 text-label text-haze">How sure
          <select className={`${field} !w-auto !py-1`} value={filters.band} onChange={(e) => set({ band: e.target.value as ConfidenceBand | 'all' })}>
            <option value="all">Any</option>
            {(['low', 'medium', 'high', 'unknown'] as ConfidenceBand[]).filter((b) => graph.nodes.some((n) => bandOf(confidenceOf(n)) === b)).map((b) => <option key={b} value={b}>{BAND_WORD[b]}</option>)}
          </select>
        </label>
        <label className="inline-flex items-center gap-1.5 text-label text-haze">Status
          <select className={`${field} !w-auto !py-1`} value={filters.status} onChange={(e) => set({ status: e.target.value as StatusKind | 'all' })}>
            <option value="all">Any</option>
            {(['settled', 'open', 'unchecked'] as StatusKind[]).map((s) => <option key={s} value={s}>{STATUS_WORD[s]}</option>)}
          </select>
        </label>
        <label className="min-w-40 flex-1 text-label text-haze">
          <span className="sr-only">Search the graph</span>
          <input type="search" className={`${field} !py-1`} placeholder="Search the graph" value={filters.search} onChange={(e) => set({ search: e.target.value })} />
        </label>
        {isFiltering(filters) && (
          <>
            <span role="status" className="text-label text-haze">{shown === 0 ? 'Nothing matches.' : `${shown} of ${graph.nodes.length} shown`}</span>
            <button type="button" className={secondary} onClick={() => setFilters(noFilters())}>Clear filters</button>
          </>
        )}
      </div>
      </details>
      <div className={`grid gap-4 ${sideDetails ? 'lg:grid-cols-[minmax(0,1fr)_340px]' : ''}`}>
        <FlowGraph data={flow} selectedId={selected} onSelect={setSelected} visible={visible} height={height} label="Requirements graph" />
        <aside aria-label="Details" style={sideDetails ? { maxHeight: `calc(${height} + 3rem)` } : { maxHeight: '18rem' }} className="overflow-y-auto rounded-[10px] border border-rule bg-surface p-4">
          {node ? <Details node={node} graph={graph} onPick={setSelected} /> : (
            <p className="m-0 text-label text-haze">Choose a card to see what it means, what it depends on and which part of your documents it comes from. The way to and from it lights up.</p>
          )}
        </aside>
      </div>
    </div>
  );
}
