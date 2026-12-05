import { useEffect, useRef, useState } from 'react';
import type { ProjectDetail, StageView } from '../../../shared/types';
import { PEGA_ROWS } from '../../../shared/pega-rows';
import { api, ApiError } from '../api/client';
import type { Timeline } from '../lib/timeline';
import { useChatHidden } from '../hooks/useChatHidden';
import { useMedia } from '../hooks/useMedia';
import { approvalOf } from '../lib/timeline';
import { ChatSplitter, ChatToggle } from './ChatToggle';
import { useChatWidth } from '../hooks/useChatWidth';
import { Conversation } from './Conversation';
import { PegaChecksPanel } from './PegaChecksPanel';
import { PegaFactsPanel } from './PegaFactsPanel';
import { Markdown } from './Markdown';
import { PageHeader } from './PageHeader';
import { PegaGraphPanel } from './PegaPage';
import { primary, secondary } from '../lib/ui';
import { usePegaPlan, type PegaPlan } from '../hooks/usePegaProject';
import { Passage } from './Passage';
import { PegaBuildPanel } from './PegaBuildPanel';
import { RenameTitle } from './RenameTitle';
import { NeedsAdmin } from './NeedsAdmin';

/** The implementation plan: written by the agent from the graph as soon as it exists, reviewed here, approved by the person. */
function PlanPanel({ slug, target, building, hasGraph, writing, tried, plan, error, reload, onChanged, goToGraph, onStart }: {
  slug: string; target: string | null; building?: boolean; hasGraph: boolean; writing: boolean; tried: boolean; plan: PegaPlan | null; error: string;
  reload: () => void; onChanged: () => void; goToGraph: () => void; onStart: () => void;
}) {
  const [problem, setProblem] = useState('');
  const act = (fn: () => Promise<unknown>) => { setProblem(''); fn().then(() => { reload(); onChanged(); }, (e) => setProblem(e instanceof ApiError ? e.message : 'Something went wrong. Try again.')); };
  if (!plan) return <p className="text-haze">{error || problem || 'Reading the plan…'}</p>;
  const again = (label: string) => <button type="button" className={secondary} disabled={writing} onClick={onStart}>{label}</button>;
  // A plan asked for with the interview rule is approved only after the interview, and Studio checks it against what the person wrote.
  const iv = plan.interviewRequired ? plan.interview : undefined;
  const interviewOpen = iv !== undefined && iv.state !== 'complete';
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        {plan.state === 'none' && !hasGraph && <><p className="m-0 text-haze">The plan is written from the graph, so the graph has to be built first.</p><button type="button" className={secondary} onClick={goToGraph}>Go to Graph</button></>}
        {plan.state === 'none' && hasGraph && (writing
          ? <p role="status" className="m-0 text-haze">Working through the graph, the screens and the documentation you added…</p>
          : iv && iv.state === 'open' && iv.total > 0
          ? (
            <div role="status" className="w-full rounded-[10px] border border-rule bg-surface p-4">
              <p className="m-0 text-label font-semibold text-ink">Planning interview: {iv.answered} of {iv.total} questions answered</p>
              <p className="m-0 mt-1 text-label text-haze">Answer in the chat on the right, one question at a time. The plan is written once every question has an answer, so nothing is left to settle afterwards.</p>
              {iv.open[0] && <p className="m-0 mt-2 text-label text-ink">Next: {iv.open[0].question}</p>}
              {(iv.missingChecks?.length ?? 0) > 0 && <p role="status" className="m-0 mt-2 text-label font-medium text-amber-900">Still to be asked: {iv.missingChecks?.join(', ')} (from the checks on your export).</p>}
              {iv.open.length === 0 && iv.unverified.length === 0 && <p className="m-0 mt-2 text-label font-medium text-ink">Every question is answered. Send any message in the chat, for example "continue", and the agent finishes the interview and writes the plan.</p>}
              {iv.unverified.length > 0 && <p role="alert" className="m-0 mt-2 text-label text-red-700">{iv.unverified.length === 1 ? 'One answer does' : `${iv.unverified.length} answers do`} not match anything you wrote in the chat, so {iv.unverified.length === 1 ? 'it was' : 'they were'} not counted. Please answer {iv.unverified.length === 1 ? 'that question' : 'those questions'} yourself.</p>}
            </div>
          )
          : <><p className="m-0 text-haze">{tried ? 'The plan was not written.' : 'The graph is ready. Start the plan when you are ready: nothing is written until you do.'}</p><button type="button" className={primary} onClick={onStart}>{tried ? 'Try again' : 'Write the implementation plan'}</button></>)}
        {plan.state === 'review' && <><NeedsAdmin action="pega.plan.approve"><button type="button" className={primary} disabled={writing || interviewOpen} onClick={() => act(() => api.pegaPlanApprove(slug))}>Approve plan</button></NeedsAdmin>{again('Write it again')}<span className="text-label text-haze">{writing ? 'Writing…' : interviewOpen ? `The planning interview is not finished (${iv!.answered} of ${iv!.total} answered), so the plan cannot be approved yet.` : 'Read it, ask for changes in the chat, then approve.'}</span></>}
        {plan.state === 'approved' && <><span role="status" className="text-label font-medium text-buoy">Approved. Ask for changes and it will need approving again.</span>{again('Write it again')}</>}
      </div>
      {plan.state === 'approved' && <div className="mb-4"><PegaBuildPanel slug={slug} target={target} approved disabled={writing || building} onStarted={onChanged} /></div>}
      {(problem || error) && <p role="alert" className="text-label text-red-700">{problem || error}</p>}
      {plan.text !== null && <Markdown variant="plate">{plan.text}</Markdown>}
    </div>
  );
}

/** Projects whose plan this browser already asked for, so a failed attempt is not repeated on every visit. */
const asked = new Set<string>();

/** The page of a Pega to Camunda project: its own steps down the side, the step's content in the middle, the locked chat beside it. */
export function PegaWorkspace({ slug, detail, timeline, connected, reload, building }: {
  slug: string; detail: ProjectDetail; timeline: Timeline; connected: boolean; reload: () => Promise<void>; building: boolean;
}) {
  const stages = detail.stages;
  // Side by side from 1024px, as in every other project: the chat can be hidden to give the screen the whole width.
  const wide = useMedia('(min-width: 1024px)');
  const chat = useChatHidden(
    timeline.items.filter((i) => i.kind === 'message' && i.role !== 'user').length,
    timeline.run === 'waiting' || approvalOf(timeline, detail.approval) !== null,
  );
  const chatHidden = wide && chat.hidden;
  const width = useChatWidth(wide && !chat.hidden);
  const [picked, setPicked] = useState<string | null>(null);
  const hasGraph = stages.find((s) => s.id === PEGA_ROWS.graph.id)?.status === 'done';
  const { plan, error: planError, reload: reloadPlan } = usePegaPlan(slug, building);
  const [, tick] = useState(0);
  /** The person starts the plan: nothing is asked of the agent before this. They are taken to the plan to watch it being written. */
  const starting = useRef(false);
  const startPlan = () => {
    if (starting.current) return; // a second press while the first is being sent would put the same request in the chat twice
    starting.current = true;
    asked.add(slug);
    tick((n) => n + 1);
    setPicked(PEGA_ROWS.plan.id);
    api.pegaPlanGenerate(slug).then(() => void reload(), () => undefined).finally(() => { starting.current = false; });
  };
  // The screen opens on the step the person is working on when they arrive, and then stays where they are: a graph that finishes building does not move it.
  const [landed, setLanded] = useState<string | null>(null);
  const first = stages.find((s) => s.status === 'active')?.id ?? stages[0]?.id ?? PEGA_ROWS.graph.id;
  useEffect(() => { if (landed === null && stages.length > 0) setLanded(first); }, [landed, stages.length, first]);
  const openId = picked ?? landed ?? first;
  const stage = stages.find((s) => s.id === openId);
  const note = (s: StageView | undefined) => s?.note ?? (s?.status === 'done' ? 'Done.' : 'Not started yet.');
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
          <a href="#/" className="text-label text-haze underline-offset-4 hover:text-ink hover:underline">Projects</a>
          <RenameTitle slug={slug} name={detail.summary.name} disabled={building} onRenamed={reload} />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-label text-haze">Pega · {stages.filter((s) => s.status === 'done').length} of {stages.length} steps finished</p>
          {wide && <ChatToggle hidden={chat.hidden} onToggle={() => chat.setHidden(!chat.hidden)} unread={chat.unread} needsYou={chat.needsYou} controls="pega-chat-panel" />}
        </div>
      </PageHeader>
      <div ref={width.containerRef} style={width.containerStyle} className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <Passage vertical stages={stages} openId={openId} onOpen={(s) => setPicked(s.id)} versionsFor={() => []} />
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-5">
          <h2 className="m-0 mb-3 text-title font-semibold">{stage?.label}</h2>
          {openId === PEGA_ROWS.plan.id && <PlanPanel slug={slug} target={detail.summary.pegaTarget ?? null} building={building} hasGraph={hasGraph} writing={building} tried={asked.has(slug)} plan={plan} error={planError} reload={reloadPlan} onChanged={() => void reload()} goToGraph={() => setPicked(PEGA_ROWS.graph.id)} onStart={startPlan} />}
          {openId === PEGA_ROWS.graph.id && hasGraph && plan?.state === 'none' && !building && (
            <div className="mb-4 flex flex-wrap items-center gap-3 rounded-[10px] border border-rule bg-surface p-4">
              <p className="m-0 text-label text-haze">The graph is built. The next step is the implementation plan, written from the graph, your screens and your documentation. It starts only when you press the button.</p>
              <button type="button" className={primary} onClick={startPlan}>Write the implementation plan</button>
            </div>
          )}
          {openId === PEGA_ROWS.graph.id && <PegaGraphPanel slug={slug} onBuilt={() => void reload()} />}
          {openId === PEGA_ROWS.graph.id && hasGraph && <PegaChecksPanel slug={slug} files={detail.files.map((f) => f.name)} />}
          {openId === PEGA_ROWS.graph.id && hasGraph && <PegaFactsPanel slug={slug} files={detail.files.map((f) => f.name)} />}
          {openId === PEGA_ROWS.build.id && <div className="mb-4"><PegaBuildPanel slug={slug} target={detail.summary.pegaTarget ?? null} approved={plan?.state === 'approved'} disabled={building} onStarted={() => void reload()} /></div>}
          {openId !== PEGA_ROWS.plan.id && openId !== PEGA_ROWS.graph.id && <p className="text-haze">{note(stage)}</p>}
        </div>
        <div id="pega-chat-panel" hidden={chatHidden} className="flex min-h-0 w-full flex-col border-l border-rule bg-ground relative lg:w-[var(--chat-width)] lg:shrink-0 [&[hidden]]:hidden">
          {wide && !chat.hidden && <ChatSplitter handleProps={width.handleProps} dragging={width.dragging} />}
          <Conversation slug={slug} detail={detail} timeline={timeline} connected={connected} onChanged={reload} />
        </div>
      </div>
    </div>
  );
}
