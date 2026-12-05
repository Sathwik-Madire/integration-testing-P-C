import { useCallback, useEffect, useMemo, useState } from 'react';
import { withVersion } from '../lib/engineVersion';
import type { StageView } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { useMedia } from '../hooks/useMedia';
import { useChecks } from '../hooks/useChecks';
import { useCodeExplorer } from '../hooks/useCodeExplorer';
import { useProject } from '../hooks/useProject';
import { useSecurity } from '../hooks/useSecurity';
import { useTests } from '../hooks/useTests';
import { useMigrationReport } from '../hooks/useMigrationReport';
import { useVerification } from '../hooks/useVerification';
import { workspaceKey } from '../state/pages';
import { useStored } from '../state/store';
import { useChatHidden } from '../hooks/useChatHidden';
import { ChatSplitter, ChatToggle } from './ChatToggle';
import { useChatWidth } from '../hooks/useChatWidth';
import { ConnectorsDialog } from './ConnectorsDialog';
import { SettingsDialog } from './SettingsDialog';
import { useConnectorSummary } from '../hooks/useConnectorSummary';
import { useRequiredEnvSummary } from '../hooks/useRequiredEnvSummary';
import { OutputsPlate } from './OutputsPlate';
import { PegaHistory } from './PegaHistory';
import {
  CODE_STAGE,
  DATA_BUILD_STAGE,
  DATA_DESIGN_STAGE,
  LIVE_STAGE,
  nothingToShow,
  SECURITY_STAGE,
  TESTS_STAGE,
  isCodeStage,
  tabsFor,
  withTestResults,
  type TabId,
} from '../lib/phase';
import { approvalOf } from '../lib/timeline';
import { Conversation } from './Conversation';
import { Passage, type StageVersion } from './Passage';
import { PageHeader } from './PageHeader';
import { PegaWorkspace } from './PegaWorkspace';
import { RenameTitle } from './RenameTitle';
import { ProjectProviders } from './ProjectProviders';
import { secondary } from '../lib/ui';
import { stageVersionOptions } from '../lib/stageVersions';
import { StudioMenu } from './StudioMenu';
import { OrganizationFollowDialog } from './OrganizationFollowDialog';
import { useOrganizationSummary } from '../hooks/useOrganizationSummary';
import { PEGA_HISTORY_IDS, PEGA_ROWS } from '../../../shared/pega-rows';

type Screen = 'chat' | 'outputs';

interface WorkspaceView {
  /** The chat and the outputs are two screens, so neither crowds the other. */
  screen: Screen;
  /** The screen last chosen in each stage, so coming back to a stage finds the screen it was left on. */
  screens?: Record<string, Screen>;
  /** The screen chosen last in any stage: the first screen of a stage not visited yet. */
  chosen?: Screen;
  tab: TabId;
  selected: string | null;
  phase: string | null;
}

const DEFAULT_VIEW: WorkspaceView = {
  screen: 'chat',
  tab: 'documents',
  selected: null,
  phase: null,
};

export function Workspace({ slug }: { slug: string }) {
  const { detail, timeline, error, connected, reload } = useProject(slug);
  const { engineName, agentName } = useConfig();

  // From 1024px the work is laid out side by side: stages, outputs, chat.
  // Narrower, it is one column with a Chat / Outputs switch.
  const wide = useMedia('(min-width: 1024px)');
  const chat = useChatHidden(
    timeline.items.filter((i) => i.kind === 'message' && i.role !== 'user').length,
    timeline.run === 'waiting' || approvalOf(timeline, detail?.approval) !== null,
  );
  const chatHidden = wide && chat.hidden;
  const width = useChatWidth(wide && !chat.hidden);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const connectors = useConnectorSummary(slug, `${timeline.run}:${timeline.items.length}:${connectorsOpen}`);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settings = useRequiredEnvSummary(slug, `${timeline.run}:${timeline.items.length}:${settingsOpen}`);

  // Which stage, output tab and file is open is kept per project.
  const [view, setView] = useStored<WorkspaceView>(
    workspaceKey(slug),
    DEFAULT_VIEW,
    { persist: true },
  );

  const { tab, selected, phase } = view;

  // A view saved before the two screens existed has no screen yet.
  const screen: Screen = view.screen === 'outputs' ? 'outputs' : 'chat';

  const setScreen = useCallback(
    (next: Screen) => setView((v) => ({ ...v, screen: next })),
    [setView],
  );

  const setTab = useCallback(
    (next: TabId) => setView((v) => ({ ...v, tab: next })),
    [setView],
  );

  const setSelected = useCallback(
    (next: string | null) => setView((v) => ({ ...v, selected: next })),
    [setView],
  );

  const setPhase = useCallback(
    (next: string | null) => setView((v) => ({ ...v, phase: next })),
    [setView],
  );

  const [opened, setOpened] = useState(0);
  const [organizationOpen, setOrganizationOpen] = useState(false);
  const organization = useOrganizationSummary(slug, `${timeline.run}:${organizationOpen}`);

  // A process step the Build map should open as soon as it loads.
  const [pendingElementId, setPendingElementId] = useState<string | null>(null);

  const clearPendingElement = useCallback(
    () => setPendingElementId(null),
    [],
  );

  const hasApp = (detail?.app?.files.length ?? 0) > 0;

  const building = [timeline.run, detail?.summary.run].some(
    (r) => r === 'running' || r === 'queued',
  );

  // The files are read while a run is going and while they are on screen.
  const reported = timeline.stages ?? detail?.stages ?? [];

  const approval = approvalOf(timeline, detail?.approval);

  const latestPhase = detail
    ? [...reported]
        .reverse()
        .map((s) =>
          detail.outputs.find(
            (o) =>
              o.stageId === s.id &&
              (o.kind === 'document' || o.kind === 'diagram'),
          ),
        )
        .find(Boolean)
    : undefined;

  // Until a phase is chosen, show the one a draft is waiting on.
  const activePhase =
    phase ?? approval?.stageId ?? latestPhase?.stageId ?? null;

  const watching = isCodeStage(activePhase) && tab === 'code';

  const code = useCodeExplorer(slug, {
    enabled: hasApp || building || isCodeStage(activePhase),
    polling: watching || building,
    refreshKey: timeline.stages,
  });

  const checks = useChecks(slug, {
    enabled: activePhase === CODE_STAGE,
    polling: watching && building,
    refreshKey: timeline.stages,
  });

  const tests = useTests(
    slug,
    activePhase === TESTS_STAGE && tab === 'tests',
    building,
  );

  const security = useSecurity(
    slug,
    activePhase === SECURITY_STAGE && tab === 'security',
    building,
  );

  // Migration information is loaded while migration outputs are visible.
  const migration = useMigrationReport(
    slug,
    detail?.summary.engine === 'migration' && screen === 'outputs',
    building,
  );

  const verification = useVerification(
    slug,
    detail?.summary.engine === 'migration' && screen === 'outputs',
    building,
  );

  const stages = useMemo(
    () => withTestResults(reported, tests.report),
    [reported, tests.report],
  );

  const wroteFiles =
    code.tree?.children?.some(
      (n) => n.name !== 'docs' && n.name !== 'requirements',
    ) ?? false;

  useEffect(() => {
    if (!hasApp && wroteFiles) void reload();
  }, [hasApp, wroteFiles, reload]);

  if (error && !detail) {
    return (
      <div className="p-8">
        <p role="alert" className="m-0 max-w-prose text-ink">
          {error}
        </p>
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            className={secondary}
            onClick={() => void reload()}
          >
            Try again
          </button>
          <a
            href="#/"
            className={`${secondary} inline-flex items-center`}
          >
            Back to projects
          </a>
        </div>
      </div>
    );
  }

  if (!detail) {
    return <p role="status" className="p-8 text-haze">Loading project…</p>;
  }

  const { summary } = detail;

  /** Every saved version of a stage's plan or spec, newest first. */
  const versionsFor = (stage: StageView): StageVersion[] => {
    const draft =
      approval &&
      approval.stageId === stage.id &&
      approval.documentPath?.endsWith('.md')
        ? { version: approval.version, path: approval.documentPath }
        : null;
    return stageVersionOptions(detail.outputs, stage.id, draft);
  };

  /** What the project waits for, with a way to open it. */
  const waitingStage = approval
    ? stages.find((s) => s.id === approval.stageId)
    : undefined;

  const waiting = approval
    ? {
        label: `${approval.stageLabel}: ${approval.documentTitle}, version ${approval.version}`,
        stageId: approval.stageId,
        open:
          waitingStage && approval.documentPath?.endsWith('.md')
            ? () => openVersion(waitingStage, approval.documentPath!)
            : undefined,
      }
    : undefined;

  /** Opens an older (or newer) version of a stage's document. */
  function openVersion(stage: StageView, path: string) {
    setScreen('outputs');
    setTab('documents');
    setSelected(path);
    setPhase(stage.id);
    setOpened((n) => n + 1);
  }

  // With nothing chosen, show the newest phase that has a document.
  const shown = selected ?? (approval ? null : latestPhase?.path ?? null);

  /** A stage opens what it produced. */
  function openStage(stage: StageView) {
    setView((v) => ({
      ...v,
      screen: v.screens?.[stage.id] ?? v.chosen ?? 'outputs',
    }));

    const made = detail!.outputs.filter(
      (o) =>
        o.stageId === stage.id &&
        (o.kind === 'document' || o.kind === 'diagram'),
    );

    const newest = [...made].sort(
      (a, b) => (b.version ?? 0) - (a.version ?? 0),
    )[0];

    setTab(
      stage.id === DATA_DESIGN_STAGE || stage.id === DATA_BUILD_STAGE
        ? 'data'
        : stage.id === SECURITY_STAGE
          ? 'security'
          : newest
            ? newest.kind === 'diagram'
              ? 'diagram'
              : 'documents'
            : isCodeStage(stage.id)
              ? 'code'
              : stage.id === TESTS_STAGE
                ? 'tests'
                : stage.id === LIVE_STAGE
                  ? 'live'
                  : 'screens',
    );

    setSelected(newest?.path ?? null);
    setPhase(stage.id);
    setOpened((n) => n + 1);
  }

  const diagram = detail.outputs.find((o) => o.kind === 'diagram');

  const dataStage =
    activePhase === DATA_DESIGN_STAGE || activePhase === DATA_BUILD_STAGE
      ? stages.find((s) => s.id === activePhase)
      : undefined;

  const buildOutput = detail.outputs.find((o) => o.kind === 'build');

  const showDiagram = () => {
    if (!diagram) return;

    setScreen('outputs');
    setPhase(diagram.stageId);
    setTab('diagram');
    setSelected(diagram.path);
    setOpened((n) => n + 1);
  };

  /** Opens the step in the Build stage's process map. */
  function showInProcess(elementId: string) {
    if (!buildOutput) return showDiagram();

    api.buildMap(slug).then(
      (map) => {
        if (
          map.diagramPath &&
          map.elements.some(
            (e) => e.id === elementId && e.missingInDiagram !== true,
          )
        ) {
          setScreen('outputs');
          setPendingElementId(elementId);
          setPhase(buildOutput.stageId);
          setTab('build');
          setSelected(null);
          setOpened((n) => n + 1);
        } else {
          showDiagram();
        }
      },
      showDiagram,
    );
  }

  const data = dataStage
    ? {
        stage:
          dataStage.id === DATA_DESIGN_STAGE
            ? ('design' as const)
            : ('build' as const),
        status: dataStage.status,
        note: dataStage.note,
        onShowInProcess: diagram || buildOutput ? showInProcess : undefined,
      }
    : undefined;

  /** A reader's own choice of screen. */
  const chooseScreen = (next: Screen) =>
    setView((v) => ({
      ...v,
      screen: next,
      chosen: next,
      screens: activePhase
        ? { ...v.screens, [activePhase]: next }
        : v.screens,
    }));

  const screenTab = (id: Screen, label: string) => (
    <button
      type="button"
      aria-pressed={screen === id}
      aria-controls={`screen-${id}-panel`}
      onClick={() => chooseScreen(id)}
      className={`-mb-px inline-flex h-11 items-center gap-2 border-b-2 px-4 text-label font-medium transition-colors ${
        screen === id
          ? 'border-course text-ink'
          : 'border-transparent text-haze hover:text-ink'
      }`}
    >
      {label}
      {id === 'outputs' && approval && screen === 'chat' && (
        <span
          role="img"
          aria-label="Waiting for your review"
          className="h-2 w-2 rounded-full bg-course"
        />
      )}
    </button>
  );

  // A Pega to Camunda project has its own steps and content, not the Camunda build's.
  if (summary.pega) return <PegaWorkspace slug={slug} detail={detail} timeline={timeline} connected={connected} reload={reload} building={building} />;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
          <a
            href="#/"
            className="text-label text-haze underline-offset-4 hover:text-ink hover:underline"
          >
            Projects
          </a>
          <RenameTitle
            slug={slug}
            name={summary.name}
            disabled={building}
            onRenamed={reload}
          />
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
          <p className="m-0 text-label text-haze">
            {summary.engine
              ? `${withVersion(engineName(summary.engine), summary.engineVersion)} · `
              : ''}
            {stages.filter(
              (s) => s.status === 'done' || s.status === 'skipped',
            ).length}{' '}
            of {stages.length} stages finished
          </p>
          {wide && (
            <ChatToggle hidden={chat.hidden} onToggle={() => chat.setHidden(!chat.hidden)} unread={chat.unread} needsYou={chat.needsYou} controls="screen-chat-panel" />
          )}
          <StudioMenu
            items={[
              ...(connectors.has ? [{ id: 'connector', label: connectors.label, waiting: connectors.waiting, waitingNote: `${connectors.noun} choices waiting`, onSelect: () => setConnectorsOpen(true) }] : []),
              ...(settings.has ? [{ id: 'settings', label: 'Environment variables', waiting: settings.waiting, waitingNote: 'still needed', onSelect: () => setSettingsOpen(true) }] : []),
              ...(organization.has ? [{ id: 'organization', label: 'Organization files', waiting: organization.unfollowed.length, waitingNote: 'not used by this project', onSelect: () => setOrganizationOpen(true) }] : []),
            ]}
          />
        </div>
      </PageHeader>
      <ConnectorsDialog slug={slug} title={connectors.label} open={connectorsOpen} onClose={() => setConnectorsOpen(false)} refreshKey={timeline.items.length} />
      <SettingsDialog slug={slug} open={settingsOpen} onClose={() => setSettingsOpen(false)} refreshKey={timeline.items.length} />
      <OrganizationFollowDialog summary={organization} open={organizationOpen} onClose={() => setOrganizationOpen(false)} />

      {/* Outside the top bar: its editor opens in place. */}
      {detail.agentic && (
        <div className="shrink-0 border-b border-rule bg-surface px-4 py-2 empty:hidden">
          <ProjectProviders
            slug={slug}
            agentic={detail.agentic}
            onChanged={reload}
          />
        </div>
      )}

      <div
        ref={width.containerRef} style={width.containerStyle}
        className={
          wide
            ? `grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] ${chatHidden ? 'grid-cols-[14.5rem_minmax(0,1fr)]' : 'grid-cols-[14.5rem_minmax(0,1fr)_var(--chat-width)]'}`
            : 'flex min-h-0 flex-1 flex-col'
        }
      >
        <Passage
          vertical={wide}
          stages={stages}
          openId={activePhase}
          onOpen={openStage}
          versionsFor={versionsFor}
          selectedPath={shown}
          onPickVersion={openVersion}
        />

        {!wide && (
          <div
            role="group"
            aria-label="Project screens"
            className="flex shrink-0 border-b border-rule bg-surface px-2"
          >
            {screenTab('chat', 'Chat')}
            {screenTab('outputs', 'Outputs')}
          </div>
        )}

        <div
          id="screen-chat-panel"
          hidden={chatHidden || (!wide && screen !== 'chat')}
          className={`panel-enter min-h-0 w-full flex-1 flex-col data-[on=true]:flex ${
            wide ? 'relative order-3 border-l border-rule bg-ground' : ''
          }`}
          data-on={wide ? !chatHidden : screen === 'chat'}
        >
          {wide && !chat.hidden && <ChatSplitter handleProps={width.handleProps} dragging={width.dragging} />}
          <Conversation
            slug={slug}
            detail={detail}
            timeline={timeline}
            connected={connected}
            onChanged={reload}
          />
        </div>

        <div
          id="screen-outputs-panel"
          hidden={!wide && screen !== 'outputs'}
          className={`panel-enter min-h-0 min-w-0 flex-1 flex-col data-[on=true]:flex ${
            wide ? 'order-2' : ''
          }`}
          data-on={wide || screen === 'outputs'}
        >
          {activePhase !== null && PEGA_HISTORY_IDS.includes(activePhase) ? (
            <PegaHistory slug={slug} kind={activePhase === PEGA_ROWS.historyGraph.id ? 'graph' : 'plan'} />
          ) : (
          <OutputsPlate
            slug={slug}
            detail={{ ...detail, approval }}
            tab={tab}
            onTab={setTab}
            selected={shown}
            phaseId={activePhase}
            tabs={tabsFor(detail, approval, activePhase)}
            emptyNote={nothingToShow(
              stages.find((s) => s.id === activePhase),
            )}
            focusSignal={opened}
            data={data}
            pendingElementId={pendingElementId}
            onElementShown={clearPendingElement}
            code={code}
            checks={checks}
            agentName={agentName}
            tests={tests}
            security={security}
            migration={migration}
            verification={verification}
            waiting={waiting}
            running={building}
          />
          )}
        </div>
      </div>
    </div>
  );
}