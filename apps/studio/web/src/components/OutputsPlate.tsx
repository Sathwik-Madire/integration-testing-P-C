import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ApprovalRequest, ChecksReport, EngineChoice, OutputItem, ProjectDetail, StageStatus } from '../../../shared/types';
import { filePaths } from '../lib/codeTree';
import type { TabId } from '../lib/phase';
import type { CodeExplorerState } from '../hooks/useCodeExplorer';
import type { SecurityState } from '../hooks/useSecurity';
import type { QueryState } from '../state/query';
import type { TestsState } from '../hooks/useTests';
import { BuildView } from './outputs/BuildView';
import { ChecksPanel } from './outputs/ChecksPanel';
import { CodeExplorer } from './outputs/CodeExplorer';
import { DownloadZip } from './outputs/DownloadZip';
import { LiveRunView } from './outputs/LiveRunView';
import { ScreensView } from './outputs/ScreensView';
import { useFix, type FixControl } from '../hooks/useFix';
import { SecurityView } from './outputs/SecurityView';
import { TestsView } from './outputs/TestsView';
import { DataModelView } from './outputs/DataModelView';
import { DiagramView } from './outputs/DiagramView';
import { DocumentView } from './outputs/DocumentView';
import { Empty } from './outputs/Empty';
import { GraphView } from './outputs/GraphView';
import { DecisionView } from './outputs/DecisionView';
import { MigrationReportView } from './outputs/MigrationReportView';
import { MigrationGraphView } from './outputs/MigrationGraphView';
import type { MigrationReportState } from '../hooks/useMigrationReport';
import type { VerificationState } from '../hooks/useVerification';
import { VerificationView } from './outputs/VerificationView';
import { PegaMigrationReportView } from './outputs/PegaMigrationReportView';
import { OpenInNewPage } from './outputs/OpenInNewPage';
import { viewHref } from '../hooks/useRoute';
import { filesOfKind, groupWith, pickVersion, versionKey, viewKey } from '../lib/modelVersions';
import { ModelForms } from './outputs/ModelForms';
import { VersionPicker } from './outputs/VersionPicker';

export type { TabId };

const TABS: { id: TabId; label: string }[] = [
  { id: 'migration', label: 'Migration report' },
  { id: 'verification', label: 'Static and dynamic tests' },
  { id: 'documents', label: 'Plans and specs' },
  { id: 'diagram', label: 'Diagram' },
  { id: 'decisions', label: 'Decision tables' },
  { id: 'graph', label: 'Requirements graph' },
  { id: 'build', label: 'What was built' },
  { id: 'screens', label: 'Screens' },
  { id: 'live', label: 'Live run' },
  { id: 'code', label: 'Code' },
  { id: 'security', label: 'Security' },
  { id: 'tests', label: 'Tests' },
  { id: 'data', label: 'Data model' },
  { id: 'pega-migration', label: 'Migration report' },
];

interface Choice {
  path: string;
  label: string;
  stageId: string | null;
}

const named = (o: OutputItem): Choice => ({
  path: o.path,
  label: o.version ? `${o.title}, version ${o.version}${o.approvedAt ? `, approved ${new Date(o.approvedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}${o.approvedBy ? ` by ${o.approvedBy}` : ''}` : ''}${o.snapshotOnly ? ' (saved copy only)' : ''}` : o.title,
  stageId: o.stageId,
});

/** The draft waiting for approval lives with the pipeline's review files; offer it alongside the finished outputs. */
function draftFor(approval: ApprovalRequest | null, extension: string): Choice[] {
  return approval?.documentPath?.endsWith(extension)
    ? [{ path: approval.documentPath, label: `${approval.documentTitle}, version ${approval.version} (waiting for you)`, stageId: approval.stageId }]
    : [];
}

export function choicesFor(detail: ProjectDetail, tab: 'documents' | 'diagram'): Choice[] {
  const kind = tab === 'documents' ? 'document' : 'diagram';
  const finished = detail.outputs.filter((o) => o.kind === kind).map(named);
  const drafts = draftFor(detail.approval, tab === 'documents' ? '.md' : '.bpmn').filter((d) => !finished.some((f) => f.path === d.path));
  return [...drafts, ...finished];
}

interface Props {
  slug: string;
  detail: ProjectDetail;
  tab: TabId;
  onTab: (tab: TabId) => void;
  selected: string | null;
  /** Only the tabs that have something in them; none when the phase has nothing to show. */
  tabs?: TabId[];
  /** Said when there are no tabs. */
  emptyNote?: string;
  /** Changes when the reader asks to open the draft: the panel scrolls into view and takes focus. */
  focusSignal?: number;
  /** The stage on screen: the Plans and specs tab opens that stage's own document when nothing else is chosen, not the newest document of another stage. */
  phaseId?: string | null;
  /** The generated files and what is open in them; kept by the workspace so it survives switching tabs. */
  code?: CodeExplorerState;
  /** The automatic checks, shown below the explorer; kept by the workspace so they are read while a run is going. */
  checks?: Pick<QueryState<ChecksReport>, 'data' | 'error'>;
  /** The coding agent's name, for the button that asks it to fix what the checks found. */
  agentName?: string;
  /** The test results, kept by the workspace so they are read while a run is going and while Tests is open. */
  tests?: TestsState;
  /** The security review, kept by the workspace so it is read while a run is going and while Security is open. */
  security?: SecurityState;
  /** The migration's step-by-step results, kept by the workspace so they are read while a run is going. */
  migration?: MigrationReportState;
  /** The static and dynamic testing of a migration, read while the tab is open or a run is going. */
  verification?: VerificationState;
  /** What the project waits for the person to review, with a button that opens it. */
  waiting?: { label: string; stageId: string; open?: () => void };
  /** True while the project's agent is working; the Tests tab shows it as live. */
  running?: boolean;
  /** The data stage on screen, for the Data model tab: which one, how it ended and its note. */
  data?: { stage: 'design' | 'build'; status: StageStatus; note: string | null; onShowInProcess?: (elementId: string) => void };
  /** A process step the Build map should open once, and what to call when it has. */
  pendingElementId?: string | null;
  onElementShown?: () => void;
}

/** The outputs, on a pale chart plate set into the dark field: the one place people read for long. */
/** Gives the Tests and Security tabs their Fix this buttons; only those two tabs need it, so the hook is not run for the others. */
function WithFix({ slug, engine, running, approvalWaiting, children }: { slug: string; engine: EngineChoice; running: boolean; approvalWaiting: boolean; children: (fix: FixControl) => ReactNode }) {
  return <>{children(useFix(slug, engine, running, approvalWaiting))}</>;
}

export function OutputsPlate({ slug, detail, tab: wanted, onTab, selected, phaseId = null, tabs, emptyNote, focusSignal = 0, code, checks, agentName = 'the coding agent', tests, security, migration, verification, waiting, running = false, data, pendingElementId, onElementShown }: Props) {
  const baseId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusSignal > 0) panel.current?.focus();
  }, [focusSignal]);
  // The caller's order wins, so the tabs read in the order the phase logic decided.
  const shownTabs = tabs ? tabs.flatMap((id) => TABS.filter((t) => t.id === id)) : TABS.filter((t) => (t.id !== 'migration' && t.id !== 'verification' && t.id !== 'pega-migration') || detail.summary.engine === 'migration');
  const tab = shownTabs.some((t) => t.id === wanted) ? wanted : shownTabs[0]?.id ?? wanted;
  const hasGraph = detail.outputs.some((o) => o.kind === 'graph');
  // A project with several process files (a main process and a scheduled one) shows the one the person picks, not only the first.
  const [chosenDiagram, setChosenDiagram] = useState<string | null>(null);
  const picks = tab === 'documents' || tab === 'diagram' ? choicesFor(detail, tab) : [];
  const current = (tab === 'diagram' ? picks.find((p) => p.path === chosenDiagram) : undefined) ?? picks.find((p) => p.path === selected) ?? (phaseId === null ? undefined : picks.find((p) => p.stageId === phaseId)) ?? picks[0];
  // Saved versions: one pick per model stage serves the diagram, the decision tables and the forms of that version.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [pickedDiagram, setPickedDiagram] = useState<Record<string, string>>({});
  const diagramGroup = groupWith(detail, 'diagram');
  const diagramVersion = diagramGroup ? pickVersion(diagramGroup, picked[diagramGroup.stageId]) : null;
  const versionedDiagrams = diagramVersion ? filesOfKind(diagramVersion, 'diagram') : [];
  const diagramSlot = diagramVersion ? `${diagramVersion.stageId}/${versionKey(diagramVersion)}` : '';
  const versionedDiagram = diagramVersion ? versionedDiagrams.find((f) => f.sourcePath === pickedDiagram[diagramSlot]) ?? versionedDiagrams[0] : undefined;
  const decisionGroup = groupWith(detail, 'decision');
  const decisionVersion = decisionGroup ? pickVersion(decisionGroup, picked[decisionGroup.stageId]) : null;
  const versionedDecisions = decisionVersion ? filesOfKind(decisionVersion, 'decision') : [];
  const decisionFiles = detail.outputs.filter((o) => o.kind === 'decision');

  return (
    <section aria-label="Outputs" className="plate flex min-h-0 flex-1 flex-col bg-plate text-plate-ink">
      {shownTabs.length === 0 ? (
        <div ref={panel} tabIndex={0} className="px-6 py-5">
          <Empty title="Nothing to show here.">{emptyNote ?? 'Plans, designs and the finished application appear here as they are produced.'}</Empty>
        </div>
      ) : (
        <>
      <div className="flex items-end justify-between gap-4 border-b border-plate-rule px-6 pt-3">
      <div role="tablist" aria-label="Outputs" className="flex flex-wrap gap-x-6">
        {shownTabs.map((t) => {
          const active = t.id === tab;
          return (
            <button
              key={t.id} id={`${baseId}-${t.id}`} role="tab" type="button" aria-selected={active} aria-controls={`${baseId}-panel`}
              tabIndex={active ? 0 : -1} onClick={() => onTab(t.id)}
              onKeyDown={(e) => {
                const to = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
                const target = e.key === 'Home' ? 0 : e.key === 'End' ? shownTabs.length - 1 : to === undefined ? null : (shownTabs.findIndex((x) => x.id === tab) + to + shownTabs.length) % shownTabs.length;
                if (target === null) return;
                e.preventDefault();
                onTab(shownTabs[target].id);
                document.getElementById(`${baseId}-${shownTabs[target].id}`)?.focus();
              }}
              className={`-mb-px border-b-2 pb-2 text-label transition-colors ${active ? 'border-plate-course font-semibold text-plate-ink' : 'border-transparent text-plate-haze hover:text-plate-ink'}`}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      {tab === 'code' && code?.tree && (
        <div className="mb-1.5 flex shrink-0 items-center">
          <DownloadZip slug={slug} fileCount={filePaths(code.tree).length} truncated={code.tree.truncated === true} />
        </div>
      )}
      </div>

      <div ref={panel} id={`${baseId}-panel`} role="tabpanel" aria-labelledby={`${baseId}-${tab}`} tabIndex={0} className={`@container relative min-h-0 flex-1 ${tab === 'code' ? 'overflow-y-auto px-4 py-3' : 'overflow-y-auto px-6 py-5'}`}>
        {tab === 'documents' &&
          (current ? (
            <>
              {detail.outputs.find((o) => o.path === current.path)?.docsDiffers ? (
                <p className="m-0 mb-3 text-label text-plate-haze">The copy in docs/ holds different text (an older edit-in-place); showing the saved version.</p>
              ) : detail.outputs.find((o) => o.path === current.path)?.snapshotOnly ? (
                <p className="m-0 mb-3 text-label text-plate-haze">This is the saved copy kept by the pipeline: the docs folder has no file for this version.</p>
              ) : null}
              <DocumentView key={current.path} slug={slug} path={current.path} />
            </>
          ) : (
            <Empty title="Plans and specs appear here.">Each one shows up as soon as it is written, and waits for your approval before the project moves on.</Empty>
          ))}
        {tab === 'diagram' && diagramGroup && diagramVersion && (
          <>
            <VersionPicker group={diagramGroup} current={diagramVersion} onChange={(key) => setPicked((p) => ({ ...p, [diagramGroup.stageId]: key }))} />
            {versionedDiagram ? (
              <div key={viewKey(diagramVersion, versionedDiagram)}>
                <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
                  {versionedDiagrams.length > 1 && (
                    <select
                      aria-label="Process in this version" value={versionedDiagram.sourcePath}
                      onChange={(e) => setPickedDiagram((p) => ({ ...p, [diagramSlot]: e.target.value }))}
                      className="h-[34px] rounded-[10px] border border-plate-haze bg-transparent px-2 text-label text-plate-ink"
                    >
                      {versionedDiagrams.map((f) => <option key={f.path} value={f.sourcePath}>{f.title}</option>)}
                    </select>
                  )}
                  <OpenInNewPage href={viewHref(slug, versionedDiagram.path)} label="Open diagram in a new page" />
                </div>
                <DiagramView slug={slug} path={versionedDiagram.path} />
              </div>
            ) : (
              <Empty title="This version has no process diagram.">Pick another version above.</Empty>
            )}
            <ModelForms key={`${diagramVersion.stageId}/${diagramVersion.version ?? 'working'}`} slug={slug} version={diagramVersion} />
          </>
        )}
        {tab === 'diagram' && !diagramGroup &&
          (current ? (
            <>
              <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
                {picks.length > 1 && (
                  <select
                    aria-label="Process to show" value={current.path} onChange={(e) => setChosenDiagram(e.target.value)}
                    className="h-[34px] rounded-[10px] border border-plate-haze bg-transparent px-2 text-label text-plate-ink"
                  >
                    {picks.map((p) => <option key={p.path} value={p.path}>{p.label}</option>)}
                  </select>
                )}
                <OpenInNewPage href={viewHref(slug, current.path)} label="Open diagram in a new page" />
              </div>
              <DiagramView key={current.path} slug={slug} path={current.path} />
            </>
          ) : (
            <Empty title="The process diagram appears here.">Engines that model the process as a diagram show it once the plan is approved. The others describe their workflow in the plans instead.</Empty>
          ))}
        {tab === 'decisions' && decisionGroup && decisionVersion && (
          <>
            <VersionPicker group={decisionGroup} current={decisionVersion} onChange={(key) => setPicked((p) => ({ ...p, [decisionGroup.stageId]: key }))} />
            {versionedDecisions.length === 0 ? (
              <Empty title="This version has no decision tables.">Pick another version above.</Empty>
            ) : (
              <div className="flex flex-col gap-10">
                {versionedDecisions.map((f) => (
                  <section key={viewKey(decisionVersion, f)} aria-label={f.title}>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h2 className="m-0 text-section font-semibold">{f.title}</h2>
                      <OpenInNewPage href={viewHref(slug, f.path)} label="Open in a new page" />
                    </div>
                    <DecisionView slug={slug} path={f.path} />
                  </section>
                ))}
              </div>
            )}
          </>
        )}
        {tab === 'decisions' && !decisionGroup && (
          <div className="flex flex-col gap-10">
            {decisionFiles.map((o) => (
              <section key={o.path} aria-label={o.title}>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h2 className="m-0 text-section font-semibold">{o.title}</h2>
                  <OpenInNewPage href={viewHref(slug, o.path)} label="Open in a new page" />
                </div>
                <DecisionView slug={slug} path={o.path} />
              </section>
            ))}
          </div>
        )}
        {tab === 'graph' && detail.summary.engine === 'migration' && <MigrationGraphView slug={slug} />}
        {tab === 'graph' && detail.summary.engine !== 'migration' &&
          (hasGraph ? (
            <GraphView slug={slug} files={detail.files.map((f) => f.name)} />
          ) : (
            <Empty title="The requirements graph appears here.">It is built from your uploaded files in the first stage, so every later decision traces back to a requirement.</Empty>
          ))}
        {tab === 'migration' && migration && <MigrationReportView slug={slug} state={migration} waiting={waiting} />}
        {tab === 'pega-migration' && <PegaMigrationReportView slug={slug} engine={detail.summary.engine ?? 'auto'} running={running} />}
        {tab === 'verification' && verification && <VerificationView slug={slug} state={verification} />}
        {tab === 'build' && (
          <div className="mb-2 flex justify-end"><OpenInNewPage href={viewHref(slug, 'build')} label="Open in a new page" /></div>
        )}
        {tab === 'build' && <BuildView slug={slug} app={detail.app} initialSelectedId={pendingElementId} onInitialSelectedHandled={onElementShown} />}
        {tab === 'screens' && <ScreensView slug={slug} app={detail.app} />}
        {tab === 'live' && <LiveRunView slug={slug} />}
        {tab === 'data' && data && (
          <DataModelView
            slug={slug} stage={data.stage} status={data.status} note={data.note} onShowInProcess={data.onShowInProcess}
            documentPath={choicesFor(detail, 'documents').find((c) => c.stageId === 'db-design')?.path ?? null}
          />
        )}
        {tab === 'security' && security && <WithFix slug={slug} engine={detail.summary.engine ?? 'auto'} running={running} approvalWaiting={detail.approval !== null}>{(fix) => <SecurityView slug={slug} state={security} engine={detail.summary.engine ?? 'auto'} running={running} fix={fix} />}</WithFix>}
        {tab === 'tests' && tests && <WithFix slug={slug} engine={detail.summary.engine ?? 'auto'} running={running} approvalWaiting={detail.approval !== null}>{(fix) => <TestsView slug={slug} state={tests} engine={detail.summary.engine ?? 'auto'} running={running} fix={fix} />}</WithFix>}
        {tab === 'code' && code && (
          <div className="flex min-h-full flex-col gap-5">
            <div className="h-[clamp(24rem,68dvh,46rem)] shrink-0"><CodeExplorer slug={slug} code={code} /></div>
            {checks && <ChecksPanel slug={slug} state={checks} agentName={agentName} />}
          </div>
        )}
      </div>
        </>
      )}
    </section>
  );
}
