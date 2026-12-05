import { useEffect, useRef, useState } from 'react';
import type { ProjectDetail } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { useModelLabel } from '../hooks/useModelLabel';
import { approvalOf, asksWithRecommendation, BUSY, coveredStepId, type Timeline } from '../lib/timeline';
import { ApprovalCard } from './ApprovalCard';
import { Composer } from './Composer';
import { QuickReplies } from './QuickReplies';
import { AgentCards } from './AgentCards';
import { parseChoices } from '../../../shared/choice';
import { PegaNextStep } from './PegaNextStep';
import { ContinueCard } from './ContinueCard';
import { SecretsPanel } from './SecretsPanel';
import { Message } from './Message';
import { RunLine } from './RunLine';
import { StepGroup } from './StepGroup';
import { PermissionCard } from './PermissionCard';
import { BackgroundWork } from './BackgroundWork';

const NEAR_BOTTOM_PX = 96;

/** The agent asked a question and waits for the answer: the answer, not a bare Continue, is what moves it on. */
const decisionLocked = (run: string) => run === 'waiting';

interface Props {
  slug: string;
  detail: ProjectDetail;
  timeline: Timeline;
  connected: boolean;
  onChanged: () => Promise<void>;
}

export function Conversation({ slug, detail, timeline, connected, onChanged }: Props) {
  const { agentName, selectedAgent } = useConfig();
  // A reply names the model in the chosen agent's own words; the raw id stays when the catalog does not know it.
  const modelLabel = useModelLabel(selectedAgent);
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [deciding, setDeciding] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const busy = BUSY.includes(timeline.run);
  const waiting = approvalOf(timeline, detail.approval);
  // Right after a decision the card goes away while the agent records it, instead of staying until the next report.
  const [decided, setDecided] = useState<string | null>(null);
  const approval = waiting && decided === `${waiting.stageId}:${waiting.version}` && (deciding || busy) ? null : waiting;
  const stages = timeline.stages ?? detail.stages;
  // Nothing runs, nothing waits for a decision or an answer, and a stage was started and not finished: offer to pick it up again.
  const unfinished = !busy && !approval && !decisionLocked(timeline.run) && detail.summary.engine !== null ? stages.find((s) => s.status === 'active') : undefined;
  // The agent's own options (recommended first) when its last message offers some; otherwise only the generic recommendation button.
  const lastItem = timeline.items.at(-1);
  const offered = lastItem?.kind === 'message' && lastItem.role === 'assistant' ? parseChoices(lastItem.text) : null;
  const changesPending = approval !== null && !deciding && !busy;
  const nextLabel = approval ? (stages[stages.findIndex((s) => s.id === approval.stageId) + 1]?.label ?? null) : null;
  const covered = coveredStepId(timeline);

  // Follow new content unless the reader has scrolled up to read.
  useEffect(() => {
    if (stuck.current) end.current?.scrollIntoView?.({ block: 'end' });
  }, [timeline.items.length, timeline.agents.length, timeline.run, offered?.length, approval]);

  async function decide(run: () => Promise<unknown>) {
    setDeciding(true);
    setDecisionError(null);
    try {
      await run();
      if (waiting) setDecided(`${waiting.stageId}:${waiting.version}`);
      await onChanged();
    } catch (e) {
      setDecisionError(e instanceof Error ? e.message : 'Could not record your decision.');
    } finally {
      setDeciding(false);
    }
  }

  return (
    <section aria-label="Conversation" className="flex min-h-0 flex-1 flex-col">
      {!connected && (
        <p role="status" className="m-0 bg-raised px-4 py-1.5 text-label text-lantern">Reconnecting to Studio. Your progress is safe.</p>
      )}

      <div
        ref={scroller} role="log" aria-label="Messages and progress" tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
        }}
        className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4"
      >
        {timeline.items.length === 0 ? (
          <div className="max-w-prose text-ink">
            <p className="m-0 text-section font-semibold">{detail.summary.pega === true ? 'Your Pega files are saved.' : 'Your requirements are saved.'}</p>
            <p className="m-0 mt-1 text-haze">
              {detail.summary.pega === true
                ? `Write the plan below, or ask ${agentName} about a workflow, step or rule.`
                : `${detail.files.length === 1 ? '1 file' : `${detail.files.length} files`} ready: ${detail.files.map((f) => f.name).join(', ')}. Tell ${agentName} what to build.`}
            </p>
          </div>
        ) : (
          timeline.items.map((item, index) =>
            item.kind === 'message' ? (
              <Message
                key={item.id} role={item.role} text={item.text} agentName={agentName} model={item.model ? modelLabel(item.model) : undefined}
                first={!(item.role === 'assistant' && timeline.items[index - 1]?.kind === 'message' && (timeline.items[index - 1] as { role?: string }).role === 'assistant')}
              />
            ) : item.kind === 'permission' ? (
              <PermissionCard
                key={item.id} title={item.title} explanation={item.explanation} command={item.command} status={item.status} note={item.note}
                onDecide={async (decision) => {
                  await api.decidePermission(slug, item.id, decision);
                  await onChanged();
                }}
              />
            ) : item.steps.every((s) => s.id === covered) ? null : (
              <StepGroup
                key={item.id} steps={item.steps.filter((s) => s.id !== covered)}
                live={busy && index === timeline.items.length - 1 && item.steps.at(-1)?.id !== covered}
              />
            ),
          )
        )}
        {/* Where the person says the migration's secrets and settings live: a card from Studio, once the migration has worked out which names it needs. Names only, never values. */}
        <SecretsPanel slug={slug} refreshKey={`${busy}:${timeline.items.length}`} />
        <div ref={end} />
      </div>

      <AgentCards cards={timeline.agents} />
      <BackgroundWork work={timeline.work} />
      <RunLine run={timeline.run} currentStep={timeline.currentStep} />

      {approval && (
        <ApprovalCard
          slug={slug} approval={approval} modelVersions={detail.modelVersions} nextLabel={nextLabel} busy={deciding || busy}
          onApprove={(version) => void decide(() => api.decide(slug, approval.stageId, version, 'approve', undefined, approval.versions.find((v) => v.version === version)?.sha256 ?? null))}
        />
      )}
      {decisionError && <p role="alert" className="m-0 bg-raised px-4 pb-3 text-label text-reef">{decisionError}</p>}

      {!busy && !approval && ((detail.interview?.open ?? 0) > 0 || asksWithRecommendation(timeline) || (offered?.length ?? 0) > 0) && (
        <QuickReplies
          agentName={agentName}
          choices={offered ?? []}
          all={(detail.interview?.open ?? 0) > 0}
          onReply={async (text) => {
            await api.send(slug, text, detail.summary.engine ?? 'auto');
          }}
        />
      )}

      {unfinished && detail.summary.engine && (
        <ContinueCard
          stageLabel={unfinished.label} agentName={agentName}
          onContinue={async () => {
            await api.send(slug, 'continue', detail.summary.engine!);
          }}
        />
      )}

      {detail.summary.pega === true && <PegaNextStep slug={slug} target={detail.summary.pegaTarget ?? null} busy={busy} onStarted={() => void onChanged()} />}

      <Composer
        pega={detail.summary.pega === true} engine={detail.summary.engine} busy={busy} draftKey={slug}
        hint={changesPending ? `Type a change and press Send, or approve version ${approval!.version}.` : undefined}
        onSend={async (text, engine, choice) => {
          // While an approval waits, a typed message is the request for changes to that exact version. It is never read as an approval.
          if (changesPending) {
            await api.decide(slug, approval!.stageId, approval!.version, 'changes', text);
            setDecided(`${approval!.stageId}:${approval!.version}`);
            await onChanged();
            return;
          }
          await (choice === undefined ? api.send(slug, text, engine) : api.send(slug, text, engine, choice));
        }}
        onStop={() => void api.cancel(slug).then(onChanged)}
        onClear={async () => {
          await api.clearSession(slug);
          onChanged();
        }}
        onAddFiles={async (files, acknowledged) => {
          await api.addFiles(slug, files, acknowledged);
          await onChanged();
        }}
      />
    </section>
  );
}
