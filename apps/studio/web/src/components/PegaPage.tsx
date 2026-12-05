import { ExternalLink } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { PegaEdgeDetail, ProjectSummary } from '../../../shared/types';
import { PegaEdgePanel } from './PegaEdgePanel';
import { api, ApiError, type SecretsFound } from '../api/client';
import { useAddedFacts } from '../hooks/useAddedFacts';
import { useConfig } from '../hooks/useConfig';
import { usePegaGraph, usePegaStatus } from '../hooks/usePegaProject';
import { KIND, percent } from '../lib/flowGraph';
import { addedBadges, buildPegaFlow, buildPegaGroups, conditionText, edgeKey, groupedId, pegaKind, pegaTitle, ungroupedId } from '../lib/pegaFlow';
import { workflowLabel, type PegaEdge, type PegaGraph, type PegaNode } from '../lib/pegaGraph';
import { field, pageShell, primary, secondary } from '../lib/ui';
import { resetPrefix, useStored } from '../state/store';
import { FlowGraph } from './FlowGraph';
import { PageHeader, PageTitle } from './PageHeader';
import { SecretChanges } from './SecretChanges';
import { PegaItemPanel } from './PegaItemPanel';
import { PegaMindMap } from './PegaMindMap';
import { PegaReportPanel } from './PegaReportPanel';
import { useMedia } from '../hooks/useMedia';

/** The two kinds of migration, side by side under the top bar. */
export function MigrationTabs({ active }: { active: 'c7' | 'pega' }) {
  const tab = (id: 'c7' | 'pega', href: string, label: string) => (
    <a href={href} aria-current={active === id ? 'page' : undefined}
      className={`inline-flex h-8 items-center rounded-full px-3 text-label font-medium ${active === id ? 'bg-surface text-ink shadow-[inset_0_0_0_1px_var(--rule)]' : 'text-haze hover:bg-raised hover:text-ink'}`}>{label}</a>
  );
  return <div className={`${pageShell} flex gap-1 !pb-0 !pt-4 sm:!pb-0 sm:!pt-4`} role="tablist">{tab('c7', '#/migration', 'Camunda 7 → 8')}{tab('pega', '#/migration/pega', 'Pega → Camunda')}</div>;
}

const message = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');

/** Plain facts of one step or connection of a Pega workflow, with the raw fields only behind a closed "Technical details". */
function PegaDetails({ node, edge, flow }: { node?: PegaNode; edge?: PegaEdge; flow: ReturnType<typeof buildPegaFlow> }) {
  const raw = node ?? edge;
  if (!raw) return null;
  const title = (id: string) => flow.nodes.find((n) => n.id === id)?.title ?? id;
  const sure = node ? percent(node.confidence ?? null) : percent(edge?.confidence ?? null);
  return (
    <div>
      <p className="m-0 text-small font-semibold text-haze">{node ? KIND[pegaKind(node)].word : 'Connection'}</p>
      <h3 className="m-0 mt-0.5 text-body font-semibold">{node ? pegaTitle(node) : `${title(edge!.from)} to ${title(edge!.to)}`}</h3>
      {sure && <p className="m-0 mt-1 text-haze">{sure} sure</p>}
      {node && (flow.nodes.find((n) => n.id === node.id)?.badges.length ?? 0) > 0 && <ul className="m-0 mt-2 list-none p-0">{flow.nodes.find((n) => n.id === node.id)?.badges.map((b) => <li key={b}>{b}</li>)}</ul>}
      {edge && conditionText(edge.condition) && <p className="m-0 mt-2">Followed when: {conditionText(edge.condition)}</p>}
      <details className="mt-3">
        <summary className="cursor-pointer text-haze">Technical details</summary>
        <dl className="m-0 mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {Object.entries(raw).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => (
            <Fragment key={k}><dt className="text-haze">{k}</dt><dd className="m-0 break-words">{String(v)}</dd></Fragment>
          ))}
        </dl>
      </details>
    </div>
  );
}

export function GraphCanvas({ graph, height = '560px', slug, onExplain, sideDetails = true, onOpenItem }: { graph: PegaGraph; height?: string; slug?: string; onExplain?: (detail: PegaEdgeDetail) => void; sideDetails?: boolean; /** Opens the full details (plain English and XML) of a workflow or step. */ onOpenItem?: (id: string) => void }) {
  const workflows = graph.workflows ?? [];
  const [wfId, setWfId] = useState(workflows[0]?.id ?? '');
  const [pickedNode, setPickedNode] = useState<string | null>(null);
  const [pickedEdge, setPickedEdge] = useState<string | null>(null);
  // Every workflow on one canvas, each closed to one card or opened in place. Which are open is kept while the search changes.
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const wf = workflows.find((w) => w.id === wfId) ?? workflows[0];
  const added = useAddedFacts(slug);
  const flow = useMemo(() => (wf ? buildPegaFlow(wf, addedBadges(added, wf)) : { nodes: [], edges: [], lanes: [] }), [wf, added]);
  const needle = search.trim().toLowerCase();
  const matching = useMemo(() => {
    if (!all || needle === '') return undefined;
    const ids = new Set<string>();
    for (const w of workflows) for (const n of w.nodes) if (pegaTitle(n).toLowerCase().includes(needle)) ids.add(groupedId(w.id, n.id));
    return ids;
  }, [all, needle, workflows]);
  const groups = useMemo(() => (all ? buildPegaGroups(workflows, open, (w) => addedBadges(added, w), matching) : null), [all, workflows, open, added, matching]);
  const visible = useMemo(() => (groups && matching ? new Set([...matching, ...groups.nodes.filter((n) => n.group).map((n) => n.id)]) : undefined), [groups, matching]);
  const toggle = useCallback((id: string) => {
    const wid = ungroupedId(id)?.workflow;
    if (wid === undefined) return;
    setOpen((cur) => { const next = new Set(cur); if (!next.delete(wid)) next.add(wid); return next; });
  }, []);
  if (!wf) return <p className="text-haze">This graph has no workflows yet.</p>;
  const shown = groups ?? flow;
  // In the all-workflows canvas a card is named workflow::step; the details panel reads the real step or line.
  const picked = pickedNode !== null && all ? ungroupedId(pickedNode) : null;
  const pickedEdgeId = pickedEdge !== null && all ? ungroupedId(pickedEdge) : null;
  const detailWf = all ? workflows.find((w) => w.id === (picked?.workflow ?? pickedEdgeId?.workflow)) ?? wf : wf;
  const detailFlow = all ? (detailWf === wf ? flow : buildPegaFlow(detailWf, addedBadges(added, detailWf))) : flow;
  const node = detailWf.nodes.find((n) => n.id === (all ? picked?.id : pickedNode));
  const edgeId = all ? pickedEdgeId?.id ?? null : pickedEdge;
  const edgeIndex = detailFlow.edges.findIndex((e) => e.id === edgeId);
  const edge = edgeIndex >= 0 ? detailWf.edges.find((e) => detailFlow.edges[edgeIndex].from === e.from && detailFlow.edges[edgeIndex].to === e.to) : undefined;
  const expandable = workflows.filter((w) => w.nodes.length > 0);
  const openCount = expandable.filter((w) => open.has(w.id)).length;
  return (
    <div className={`grid gap-4 ${sideDetails ? 'lg:grid-cols-[minmax(0,1fr)_340px]' : ''}`}>
      <div className="min-w-0">
        <div className="mb-2 flex flex-wrap items-end gap-3">
          {!all && (
            <label className="block min-w-[14rem] flex-1 text-label text-haze">Workflow
              <select className={`${field} mt-1`} value={wf.id} onChange={(e) => { setWfId(e.target.value); setPickedNode(null); setPickedEdge(null); }}>
                {workflows.map((w) => <option key={w.id} value={w.id}>{workflowLabel(w)}</option>)}
              </select>
            </label>
          )}
          {all && (
            <label className="block min-w-[14rem] flex-1 text-label text-haze">Find a step
              <input type="search" className={`${field} mt-1`} value={search} placeholder="Part of a step name" onChange={(e) => setSearch(e.target.value)} />
            </label>
          )}
          {!all && onOpenItem && <button type="button" className={secondary} onClick={() => onOpenItem(`wf:${wf.id}`)}>Details of this workflow</button>}
          {workflows.length > 1 && (
            <button type="button" className={secondary} aria-pressed={all} onClick={() => { setAll((v) => !v); setPickedNode(null); setPickedEdge(null); }}>
              {all ? 'Show one workflow' : 'Show all workflows'}
            </button>
          )}
          {all && (
            <>
              <button type="button" className={secondary} disabled={openCount === expandable.length} onClick={() => setOpen(new Set(expandable.map((w) => w.id)))}>Expand all</button>
              <button type="button" className={secondary} disabled={openCount === 0} onClick={() => setOpen(new Set())}>Collapse all</button>
            </>
          )}
        </div>
        {all && <p role="status" className="m-0 mb-2 text-label text-haze">{openCount} of {workflows.length} workflows open. {needle !== '' ? `${matching?.size ?? 0} steps match "${search.trim()}".` : 'Choose a workflow card to open or close it.'}</p>}
        <FlowGraph
          key={all ? 'all' : wf.id} data={shown} height={height} label={all ? 'All workflows' : `Workflow ${workflowLabel(wf)}`} selectedId={pickedNode} visible={visible}
          onSelect={(id) => {
            if (all && id !== null && ungroupedId(id)?.id === null) { toggle(id); return; }
            setPickedNode(id);
            setPickedEdge(null);
            // A step opens its details at once: what it is in plain English, and its XML.
            if (id !== null && onOpenItem) {
              const real = all ? ungroupedId(id) : { workflow: wf.id, id };
              if (real && real.id !== null) onOpenItem(`step:${real.workflow}|${real.id}`);
            }
          }}
          onSelectEdge={(id) => { setPickedEdge(id); setPickedNode(null); }}
          onToggleGroup={toggle}
        />
      </div>
      <aside aria-label="Details" style={sideDetails ? { maxHeight: `calc(${height} + 4.5rem)` } : { maxHeight: '18rem' }} className="overflow-y-auto rounded-[10px] border border-rule bg-surface p-4 text-label">
        {!node && !edge && <p className="m-0 text-haze">{graph.workflow_count ?? workflows.length} workflows, {graph.total_nodes ?? 'several'} steps, {graph.total_edges ?? 'several'} connections. Choose a step or a line to see what it means.</p>}
        {(node || edge) && <PegaDetails node={node} edge={edge} flow={detailFlow} />}
        {node && onOpenItem && <button type="button" className={`${secondary} mt-3`} onClick={() => onOpenItem(`step:${detailWf.id}|${node.id}`)}>All details of this step</button>}
        {edge && slug && <div className="mt-3"><PegaEdgePanel slug={slug} workflow={detailWf.id} edge={edgeKey(edge)} onExplain={onExplain} /></div>}
      </aside>
    </div>
  );
}

/** Build controls, status and the graph of one Pega project, without a page around them. */
export function PegaGraphPanel({ slug, onBuilt, readOnly = false }: { slug: string; onBuilt?: () => void; /** After the hand-over to Camunda the graph is for reading only: no build or cancel buttons. */ readOnly?: boolean }) {
  // Asking the agent about a connection goes to the project's chat like any question, and its answer appears there.
  const explain = (d: PegaEdgeDetail) => { void api.send(slug, `Explain the connection "${d.trigger?.label || d.trigger?.name || 'automatic'}" from "${d.from.label}" to "${d.to.label}" in the workflow "${d.workflow.name}": what causes it, what the person sees and enters, which rules apply, and how it should become BPMN, a form and a decision in Camunda. Use the graph, my screens and my documentation, and say where they disagree or do not say.`, 'auto').catch(() => undefined); };
  const { status, error: statusError, refresh } = usePegaStatus(slug);
  const { graph, error: graphError } = usePegaGraph(slug, status);
  const [error, setError] = useState('');
  const act = (fn: () => Promise<unknown>) => { setError(''); fn().then(refresh, (e) => setError(message(e))); };
  const busy = status?.state === 'queued' || status?.state === 'running';
  useEffect(() => { if (status?.state === 'done') onBuilt?.(); }, [status?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  // The graph, the conversion report, or both side by side where the window is wide enough.
  const wide = useMedia('(min-width: 1280px)');
  const [view, setView] = useState<'canvas' | 'report' | 'both'>('canvas');
  const shown = view === 'both' && !wide ? 'canvas' : view;
  const [openItem, setOpenItem] = useState<string | null>(null);
  // The graph is a mind map by default; the older step diagrams stay one click away.
  const [style, setStyle] = useState<'map' | 'steps'>('map');
  const reportVersion = `${status?.state ?? ''}|${graph?.total_nodes ?? ''}|${graph?.total_edges ?? ''}`;
  const views: { id: typeof view; label: string }[] = [{ id: 'canvas', label: 'Graph' }, { id: 'report', label: 'Conversion report' }, ...(wide ? [{ id: 'both' as const, label: 'Side by side' }] : [])];
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        {!readOnly && <button className={primary} disabled={busy} onClick={() => act(() => api.pegaRun(slug, status?.hasGraph))}>{status?.hasGraph ? 'Rebuild graph' : 'Build graph'}</button>}
        {busy && !readOnly && <button className={secondary} onClick={() => act(() => api.pegaCancel(slug))}>Cancel</button>}
        {graph && (
          <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={() => window.open(`${window.location.pathname}#/graph/${encodeURIComponent(slug)}`, '_blank', 'noopener')}>
            <ExternalLink size={16} aria-hidden="true" />View in new tab
          </button>
        )}
        <span role="status" className="text-label text-haze">{status ? `${status.state}${status.stage ? ` · ${status.stage}` : ''}${status.message ? ` · ${status.message}` : ''}` : statusError ? 'Status not available' : 'Checking…'}</span>
      </div>
      {(error || statusError || graphError) && <p role="alert" className="mt-3 text-label text-red-700">{error || statusError || graphError}</p>}
      {graph && (
        <div role="group" aria-label="What to show" className="mt-6 flex flex-wrap gap-1">
          {views.map((v) => <button key={v.id} type="button" aria-pressed={shown === v.id} onClick={() => setView(v.id)} className={`h-8 rounded-full px-3 text-label font-medium ${shown === v.id ? 'bg-surface text-ink shadow-[inset_0_0_0_1px_var(--rule)]' : 'text-haze hover:bg-raised hover:text-ink'}`}>{v.label}</button>)}
        </div>
      )}
      <div className="mt-4">
        {graph ? (
          <div className={shown === 'both' ? 'grid items-start gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]' : ''}>
            {shown !== 'report' && (
              <div className="min-w-0">
                <div role="group" aria-label="Graph style" className="mb-2 flex gap-1">
                  {([['map', 'Mind map'], ['steps', 'Steps view']] as const).map(([id, label]) => <button key={id} type="button" aria-pressed={style === id} onClick={() => setStyle(id)} className={`h-8 rounded-full px-3 text-label font-medium ${style === id ? 'bg-surface text-ink shadow-[inset_0_0_0_1px_var(--rule)]' : 'text-haze hover:bg-raised hover:text-ink'}`}>{label}</button>)}
                </div>
                {style === 'map'
                  ? <PegaMindMap slug={slug} graph={graph} onOpenItem={setOpenItem} height={shown === 'both' ? '520px' : 'min(72dvh, 760px)'} />
                  : <GraphCanvas graph={graph} slug={slug} onExplain={explain} onOpenItem={setOpenItem} sideDetails={shown !== 'both'} height={shown === 'both' ? '480px' : '560px'} />}
              </div>
            )}
            {shown !== 'canvas' && <PegaReportPanel slug={slug} version={reportVersion} onOpen={setOpenItem} compact={shown === 'both'} />}
          </div>
        ) : status === null ? <p className="text-haze">{statusError ? '' : 'Reading the graph…'}</p> : !busy && !status.hasGraph ? <p className="text-haze">No graph yet. Build it to see the workflows.</p> : <p className="text-haze">{busy ? 'Building the graph…' : 'Reading the graph…'}</p>}
      </div>
      {openItem && <PegaItemPanel slug={slug} itemId={openItem} onClose={() => setOpenItem(null)} />}
    </div>
  );
}

const NO_FILES: File[] = [];

function PegaStart() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  // The draft is kept while the tab is open, so leaving the page and coming back finds the name, the target and the chosen files.
  const [name, setName] = useStored('pega/start/name', '', { persist: true });
  const [file, setFile] = useStored<File | null>('pega/start/file', null);
  const [screens, setScreens] = useStored<File[]>('pega/start/screens', NO_FILES);
  const [docs, setDocs] = useStored<File[]>('pega/start/docs', NO_FILES);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // What the project is built on is chosen here and fixed for the project; nothing is preselected, so no default is ever applied silently.
  const { pegaTargets } = useConfig();
  const [target, setTarget] = useStored('pega/start/target', '', { persist: true });
  useEffect(() => { api.projects().then((p) => setProjects(p.filter((x) => x.pega)), () => undefined); }, []);
  // Secrets found in the export or the documentation: shown first, and the project is created only after the person chooses to replace them.
  const [secrets, setSecrets] = useState<SecretsFound | null>(null);
  const create = (confirmSecrets = false) => {
    if (!file || target === '') return;
    setBusy(true); setError('');
    // Straight to the project's steps: the graph starts building as soon as the files are in, so there is nothing to press first.
    api.pegaCreate(name, file, screens, docs, target, confirmSecrets).then(
      (r) => { resetPrefix('pega/start/'); return api.pegaRun(r.slug).then(() => undefined, () => undefined).then(() => { window.location.hash = `#/p/${r.slug}`; }); },
      (e) => { setSecrets(e instanceof ApiError && e.secrets ? e.secrets : null); setError(message(e)); setBusy(false); },
    );
  };
  return (
    <div className={pageShell}>
      <PageHeader><PageTitle title="Pega → Camunda" info="Read a Pega export and see its workflows as graphs, ready for migration to Camunda 8 or Camunda 7." /></PageHeader>
      <section className="grid max-w-xl gap-3 rounded-[10px] bg-surface p-4 sm:p-5">
        <label className="text-label font-semibold">Target
          <select className={`${field} mt-1 font-normal`} value={target} onChange={(e) => setTarget(e.target.value)} aria-describedby="pega-target-note">
            <option value="" disabled>Choose what to build on</option>
            {pegaTargets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
          <span id="pega-target-note" className="mt-1 block text-small font-normal text-haze">{pegaTargets.length === 0 ? 'No target is available. Check the engines Studio shows.' : 'The graph and the plan are the same for every target. This is fixed once the project is created.'}</span>
        </label>
        <label className="text-label font-semibold">Project name<input className={`${field} mt-1 font-normal`} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="text-label font-semibold">Pega project export (.zip)<input type="file" accept=".zip" className={`${field} mt-1 font-normal`} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />{file && <span className="mt-1 block text-small font-normal text-haze">Chosen: {file.name}</span>}</label>
        <label className="text-label font-semibold">UI screens of the Pega workflow <span className="font-normal text-haze">(optional, pictures)</span>
          <input type="file" multiple accept=".png,.jpg,.jpeg,.webp" className={`${field} mt-1 font-normal`} onChange={(e) => setScreens(Array.from(e.target.files ?? []))} />
          <span className="mt-1 block text-small font-normal text-haze">{screens.length > 0 ? `${screens.length} picture${screens.length === 1 ? '' : 's'} chosen.` : 'Screenshots of the screens people use. PNG, JPG or WebP, up to 30.'}</span>
        </label>
        <label className="text-label font-semibold">Pega documentation <span className="font-normal text-haze">(optional)</span>
          <input type="file" multiple accept=".pdf,.docx,.md,.txt" className={`${field} mt-1 font-normal`} onChange={(e) => setDocs(Array.from(e.target.files ?? []))} />
          <span className="mt-1 block text-small font-normal text-haze">{docs.length > 0 ? `${docs.length} file${docs.length === 1 ? '' : 's'} chosen.` : 'Specifications, rule descriptions, user guides. Word (.docx), PDF, Markdown or text, up to 10.'}</span>
        </label>
        <p className="m-0 text-small text-haze">The agent reads all three together: the export gives the graph, the screens show what people see, the documentation gives the intent.</p>
        {error && <p role="alert" className="m-0 text-label text-red-700">{error}</p>}
        {secrets && secrets.length > 0 && (
          <div className="grid gap-2 rounded-[8px] border border-lantern p-3">
            <p className="m-0 text-label font-semibold">Secrets found in your files</p>
            {secrets.map((s) => (
              <div key={s.file}>
                <p className="m-0 text-small font-medium">{s.file}</p>
                <SecretChanges finding={{ id: 'secret', severity: 'warn', message: '', redactable: true, changes: s.changes }} />
              </div>
            ))}
            <div><button className={primary} disabled={busy} onClick={() => create(true)}>{busy ? 'Uploading…' : 'Replace them and create the project'}</button></div>
          </div>
        )}
        <div><button className={primary} disabled={busy || !name.trim() || !file || target === ''} onClick={() => { setSecrets(null); create(); }}>{busy ? 'Uploading…' : 'Create project'}</button></div>
      </section>
      {projects.length > 0 && (
        <section className="mt-8">
          <h2 className="text-label font-semibold">Your Pega projects</h2>
          <ul className="m-0 grid list-none gap-2 p-0">{projects.map((p) => <li key={p.slug}><a className="text-ink underline" href={`#/p/${p.slug}`}>{p.name}</a></li>)}</ul>
        </section>
      )}
    </div>
  );
}

export function PegaPage() {
  return <PegaStart />;
}
