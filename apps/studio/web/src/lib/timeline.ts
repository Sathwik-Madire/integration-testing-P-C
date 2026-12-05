import { TEST_STEP, TEST_WORK } from '../../../shared/test-activity';
import type { ApprovalRequest, MessageRole, PermissionDecisionStatus, RunStatus, Sequenced, StageView, WorkStatus } from '../../../shared/types';

export interface StepEntry {
  id: string;
  label: string;
  /** How often this line happened in its run, when more than once (test lines are kept as one line per run). */
  times?: number;
}

export type TimelineItem =
  | { kind: 'message'; id: string; role: MessageRole; text: string; at: string; model?: string }
  | { kind: 'steps'; id: string; steps: StepEntry[] }
  /** A question for the person (installing, the internet): Accept or Decline. The same card is updated in place when it is answered. */
  | { kind: 'permission'; id: string; classId: string; title: string; explanation: string; command: string | null; status: PermissionDecisionStatus; note: string | null; at: string };

/** One piece of long or background work (a test run, a build, a server) in plain words, with when it started and ended. Never the command or its output. */
export interface WorkCard {
  id: string;
  label: string;
  /** 'stopped' is the page's own: the run ended and nothing ever said how this ended (Studio was restarted). */
  status: WorkStatus | 'stopped';
  background: boolean;
  startedAt: string;
  endedAt: string | null;
}

/** One helper agent's card: who, its role, what it last did (a plain label) and when it started and finished. Never what it said or ran. */
export interface AgentCard {
  id: string;
  name: string;
  role: string;
  status: 'working' | 'done' | 'stopped';
  activity: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface Timeline {
  agents: AgentCard[];
  work: WorkCard[];
  items: TimelineItem[];
  stages: StageView[] | null;
  approval: ApprovalRequest | null;
  run: RunStatus;
  currentStep: string | null;
  /** The current run's test lines: label to the id of its one line. */
  testLines: Record<string, string>;
  lastSeq: number;
}

export const emptyTimeline: Timeline = { agents: [], work: [], items: [], stages: null, approval: null, run: 'idle', currentStep: null, testLines: {}, lastSeq: 0 };

const isTestStep = (label: string): boolean => (Object.values(TEST_STEP) as string[]).includes(label);
const isTestWork = (label: string): boolean => (Object.values(TEST_WORK) as string[]).includes(label);

/** Takes one progress line out of whichever group holds it; a group left empty goes too. */
function withoutStep(items: TimelineItem[], id: string): { items: TimelineItem[]; removed: StepEntry | undefined } {
  let removed: StepEntry | undefined;
  const rest = items.flatMap((item): TimelineItem[] => {
    if (item.kind !== 'steps') return [item];
    const found = item.steps.find((s) => s.id === id);
    if (!found) return [item];
    removed = found;
    const steps = item.steps.filter((s) => s !== found);
    return steps.length > 0 ? [{ ...item, steps }] : [];
  });
  return { items: rest, removed };
}

/**
 * Folds one event into the timeline. Events can arrive twice when the connection resumes, so anything at or
 * below `lastSeq` is ignored. Consecutive steps are grouped into one line of progress between messages. Test activity is one line per run:
 * when it happens again the line moves to the newest place and counts up, so a test-and-fix loop does not fill the chat.
 */
export function applyEvent(state: Timeline, { seq, event }: Sequenced): Timeline {
  if (seq <= state.lastSeq) return state;
  const next = { ...state, lastSeq: seq };
  switch (event.type) {
    case 'message':
      return { ...next, items: [...state.items, { kind: 'message', id: event.id, role: event.role, text: event.text, at: event.at, ...(event.model ? { model: event.model } : {}) }] };
    case 'step': {
      const test = isTestStep(event.label);
      const earlier = test && state.testLines[event.label] !== undefined ? withoutStep(state.items, state.testLines[event.label]) : { items: state.items, removed: undefined };
      const entry: StepEntry = { id: event.id, label: event.label, ...(earlier.removed ? { times: (earlier.removed.times ?? 1) + 1 } : {}) };
      const last = earlier.items.at(-1);
      const items =
        last?.kind === 'steps'
          ? [...earlier.items.slice(0, -1), { ...last, steps: [...last.steps, entry] }]
          : [...earlier.items, { kind: 'steps' as const, id: event.id, steps: [entry] }];
      return { ...next, items, currentStep: event.label, ...(test ? { testLines: { ...state.testLines, [event.label]: event.id } } : {}) };
    }
    case 'agent': {
      const known = state.agents.find((a) => a.id === event.id);
      const card: AgentCard = {
        id: event.id, name: event.name, role: event.role, status: event.status,
        activity: event.status === 'done' ? (known?.activity ?? null) : (event.activity ?? known?.activity ?? null),
        startedAt: known?.startedAt ?? event.at, endedAt: event.status === 'done' ? event.at : null,
      };
      return { ...next, agents: known ? state.agents.map((a) => (a.id === event.id ? card : a)) : [...state.agents, card] };
    }
    case 'permission': {
      const card = { kind: 'permission' as const, id: event.id, classId: event.classId, title: event.title, explanation: event.explanation, command: event.command, status: event.status, note: event.note, at: event.at };
      const known = state.items.some((i) => i.kind === 'permission' && i.id === event.id);
      return { ...next, items: known ? state.items.map((i) => (i.kind === 'permission' && i.id === event.id ? card : i)) : [...state.items, card] };
    }
    case 'work': {
      const known = state.work.find((w) => w.id === event.id);
      const ended = event.status !== 'running';
      const card: WorkCard = { id: event.id, label: event.label !== '' ? event.label : (known?.label ?? ''), status: event.status, background: event.background, startedAt: known?.startedAt ?? event.at, endedAt: ended ? event.at : null };
      return { ...next, work: known ? state.work.map((w) => (w.id === event.id ? card : w)) : [...state.work, card] };
    }
    case 'stages':
      return { ...next, stages: event.stages, approval: event.approval };
    case 'cleared':
      return { ...next, items: [], agents: [], work: [], run: 'idle', currentStep: null, testLines: {} };
    case 'run': {
      const run = { ...next, run: event.status, currentStep: event.status === 'running' ? state.currentStep : null };
      // A new run starts with no cards from the last one.
      if (event.status === 'running') return state.run === 'running' ? run : { ...run, agents: [], work: [], testLines: {} };
      if (BUSY.includes(event.status)) return run;
      // The run is over: whatever never said it ended (Studio was restarted) is not still going.
      return {
        ...run,
        work: state.work.map((w) => (w.status === 'running' ? { ...w, status: 'stopped' as const, endedAt: event.at } : w)),
        agents: state.agents.map((a) => (a.status === 'working' ? { ...a, status: 'stopped' as const, endedAt: event.at } : a)),
      };
    }
    default:
      // An event this version does not know (a newer server wrote it): skip it, but keep the timeline whole instead of failing the page.
      return next;
  }
}

export function replay(events: Sequenced[], from: Timeline = emptyTimeline): Timeline {
  return events.reduce(applyEvent, from);
}

export const BUSY: RunStatus[] = ['running', 'queued'];

/** The id of the progress line for a test run that the live work list already shows, so the chat draws that run once; undefined when there is none. */
export const coveredStepId = (timeline: Timeline): string | undefined =>
  timeline.work.some((w) => isTestWork(w.label)) ? timeline.testLines[TEST_STEP.running] : undefined;

/**
 * The approval waiting for the person. Once a progress report has arrived it is the newer word, even when it says
 * "none" (the stage was just approved); only before any report is the loaded project's own approval used.
 */
export const approvalOf = (timeline: Timeline, loaded: ApprovalRequest | null | undefined): ApprovalRequest | null =>
  timeline.stages !== null ? timeline.approval : (loaded ?? null);

/**
 * Whether the agent's latest message puts a question to the person together with a recommendation to take ("You can answer with a number, or say
 * "recommended"", "Accept all recommendations", or a question that names its recommendation). It is read from the words, so it covers every
 * question the chat asks, not only the ones a planning-interview file lists. Any later step or message means the agent moved on.
 */
const MENTIONS_RECOMMENDATION = /\brecommend(?:ed|ation|ations)\b/i;
const ENDS_WITH_QUESTION = /\?[\s"'”)\]*_]*$/;
const INVITES_RECOMMENDED = /\b(?:say|answer|reply|type|choose|pick|accept)\b[^.\n]*\brecommend/i;

export function asksWithRecommendation(timeline: Timeline): boolean {
  const last = timeline.items.at(-1);
  if (!last || last.kind !== 'message' || last.role !== 'assistant') return false;
  if (!MENTIONS_RECOMMENDATION.test(last.text)) return false;
  return ENDS_WITH_QUESTION.test(last.text.trim()) || INVITES_RECOMMENDED.test(last.text);
}
