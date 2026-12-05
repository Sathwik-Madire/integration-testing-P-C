import { describe, expect, it } from 'vitest';
import type { Sequenced, UiEvent } from '../../../shared/types';
import { applyEvent, approvalOf, asksWithRecommendation, emptyTimeline, replay } from './timeline';

const at = '2026-01-01T00:00:00Z';
const seqd = (events: UiEvent[]): Sequenced[] => events.map((event, i) => ({ seq: i + 1, event }));
const message = (text: string, role: 'user' | 'assistant' | 'status' = 'assistant'): UiEvent => ({ type: 'message', id: text, role, text, at });
const step = (label: string): UiEvent => ({ type: 'step', id: label, label, stageId: null, at });

describe('timeline', () => {
  it('lists messages in order', () => {
    const t = replay(seqd([message('hi', 'user'), message('hello')]));
    expect(t.items.map((i) => (i.kind === 'message' ? i.text : ''))).toEqual(['hi', 'hello']);
  });

  it('groups consecutive steps into one line of progress and starts a new group after a message', () => {
    const t = replay(seqd([step('A'), step('B'), message('done'), step('C')]));
    expect(t.items.map((i) => i.kind)).toEqual(['steps', 'message', 'steps']);
    expect(t.items[0]).toMatchObject({ steps: [{ label: 'A' }, { label: 'B' }] });
    expect(t.currentStep).toBe('C');
  });

  it('ignores an event it already has, so a resumed connection never duplicates history', () => {
    const events = seqd([message('once')]);
    const t = replay([...events, ...events]);
    expect(t.items).toHaveLength(1);
    expect(applyEvent(t, events[0])).toBe(t);
  });

  it('tracks the run and clears the current step when it stops', () => {
    let t = replay(seqd([{ type: 'run', status: 'running', at, detail: null }, step('Working')]));
    expect([t.run, t.currentStep]).toEqual(['running', 'Working']);
    t = applyEvent(t, { seq: 10, event: { type: 'run', status: 'idle', at, detail: null } });
    expect([t.run, t.currentStep]).toEqual(['idle', null]);
  });

  it('keeps the latest stages and the approval waiting on the user', () => {
    const approval = { stageId: 'bpmn', stageLabel: 'Process design', version: 1, documentTitle: 'Process diagram', documentPath: null, versions: [] };
    const t = replay(seqd([
      { type: 'stages', stages: [], approval, at },
      { type: 'stages', stages: [], approval: null, at },
    ]));
    expect(t.approval).toBeNull();
    expect(t.stages).toEqual([]);
  });

  it('empties the conversation when the session is cleared, but keeps the stage view and later events', () => {
    const at = '2026-01-01T00:00:00Z';
    const stages = [{ id: 'a', label: 'Plan', status: 'done' as const, version: 1, note: null }];
    let t = replay([
      { seq: 1, event: { type: 'message', id: 'm', role: 'user', text: 'hi', at } },
      { seq: 2, event: { type: 'stages', stages, approval: null, at } },
      { seq: 3, event: { type: 'step', id: 's', label: 'Reading', stageId: null, at } },
    ]);
    t = applyEvent(t, { seq: 4, event: { type: 'cleared', at } });
    expect(t.items).toEqual([]);
    expect(t.currentStep).toBeNull();
    expect(t.run).toBe('idle');
    expect(t.stages).toEqual(stages);
    t = applyEvent(t, { seq: 5, event: { type: 'message', id: 'n', role: 'user', text: 'again', at } });
    expect(t.items).toHaveLength(1);
  });
});

describe('approvalOf', () => {
  const pending = { stageId: 'plan', stageLabel: 'Plan', version: 1, documentTitle: 'Plan', documentPath: null } as never;
  it('uses the loaded approval only before any progress report', () => {
    expect(approvalOf(emptyTimeline, pending)).toBe(pending);
  });
  it('lets a report that says "no approval" beat a stale loaded one (the stage was just approved)', () => {
    const reported = replay(seqd([{ type: 'stages', stages: [], approval: null, at }]));
    expect(approvalOf(reported, pending)).toBeNull();
  });
});

describe('asksWithRecommendation', () => {
  const say = (role: 'assistant' | 'user' | 'status', text: string) => replay([{ seq: 1, event: { type: 'message', id: 'm1', role, text, at: 'now' } as UiEvent }]);

  it('is true for the question that invites "recommended", even when it does not end in a question mark', () => {
    expect(asksWithRecommendation(say('assistant', ['Add a timer?', '1. Yes (recommended)', '2. No', 'You can answer with a number, or say "recommended".'].join(String.fromCharCode(10))))).toBe(true);
  });
  it('is true for a question that names its recommendation', () => {
    expect(asksWithRecommendation(say('assistant', 'My recommendation is option 1. Shall I go with it?'))).toBe(true);
  });
  it('is false for a plain statement, a question with no recommendation, or a message that is not from the agent', () => {
    expect(asksWithRecommendation(say('assistant', 'The plan is written.'))).toBe(false);
    expect(asksWithRecommendation(say('assistant', 'Which version do you want?'))).toBe(false);
    expect(asksWithRecommendation(say('user', 'I will say recommended.'))).toBe(false);
  });
  it('is false once the agent has moved on to a later step', () => {
    const asked = say('assistant', 'Shall I go with my recommendation?');
    const moved = applyEvent(asked, { seq: 2, event: { type: 'step', id: 's1', label: 'Working' } as UiEvent });
    expect(asksWithRecommendation(moved)).toBe(false);
  });
});

describe('an event type this version does not know', () => {
  it('is skipped and the timeline stays whole', () => {
    const next = applyEvent(emptyTimeline, { seq: 1, event: { type: 'from-a-newer-server' } as never });
    expect(next).toEqual({ ...emptyTimeline, lastSeq: 1 });
    expect(applyEvent(next, { seq: 2, event: { type: 'run', status: 'running', at: 't', detail: null } }).lastSeq).toBe(2);
  });
});
