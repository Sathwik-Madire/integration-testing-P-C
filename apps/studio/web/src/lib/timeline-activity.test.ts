import { describe, expect, it } from 'vitest';
import type { Sequenced, UiEvent } from '../../../shared/types';
import { coveredStepId, replay, type Timeline } from './timeline';

const at = '2026-01-01T00:00:00.000Z';
const later = '2026-01-01T00:05:00.000Z';
const seqd = (events: UiEvent[]): Sequenced[] => events.map((event, i) => ({ seq: i + 1, event }));
const run = (status: 'running' | 'queued' | 'idle' | 'failed', when = at): UiEvent => ({ type: 'run', status, at: when, detail: null });
const step = (id: string, label: string): UiEvent => ({ type: 'step', id, label, stageId: null, at });
const say = (id: string): UiEvent => ({ type: 'message', id, role: 'assistant', text: id, at });
const work = (id: string, status: 'running' | 'done' = 'running', label = 'Running the backend tests'): UiEvent => ({ type: 'work', id, label: status === 'running' ? label : '', status, background: false, at });
const lines = (t: Timeline) => t.items.flatMap((i) => (i.kind === 'steps' ? i.steps.map((s) => [s.label, s.times ?? 1]) : []));

describe('test activity in the transcript', () => {
  const loop = (n: number): UiEvent[] => Array.from({ length: n }, (_, i) => [step(`w${i}`, 'Writing tests'), step(`r${i}`, 'Running the tests'), say(`m${i}`)]).flat();

  it('keeps one line for writing tests and one for running them in a run, moved to where the latest one happened', () => {
    const t = replay(seqd([run('running'), ...loop(10)]));
    expect(lines(t)).toEqual([['Writing tests', 10], ['Running the tests', 10]]);
    // They sit just before the last reply; the groups that became empty are gone, and every reply is still there.
    expect(t.items.map((i) => i.kind)).toEqual([...Array<string>(9).fill('message'), 'steps', 'message']);
  });

  it('leaves other repeated steps as they are', () => {
    const t = replay(seqd([run('running'), step('a', 'Checking project progress'), say('x'), step('b', 'Checking project progress')]));
    expect(lines(t)).toEqual([['Checking project progress', 1], ['Checking project progress', 1]]);
  });

  it('starts a new line in a new run, so the earlier run keeps its record', () => {
    const t = replay(seqd([run('running'), step('r1', 'Running the tests'), say('x'), run('idle'), run('running'), step('r2', 'Running the tests'), step('r3', 'Running the tests')]));
    expect(lines(t)).toEqual([['Running the tests', 1], ['Running the tests', 2]]);
  });

  it('a message queued during a run does not start a second line', () => {
    const t = replay(seqd([run('running'), step('r1', 'Running the tests'), run('queued'), step('r2', 'Running the tests')]));
    expect(lines(t)).toEqual([['Running the tests', 2]]);
  });

  it('does not show the test run line while the live work list already shows that test run, and shows it again in a later run', () => {
    const during = replay(seqd([run('running'), work('c1'), step('r1', 'Running the tests')]));
    expect(coveredStepId(during)).toBe('r1');
    const next = replay(seqd([run('running'), work('c1'), step('r1', 'Running the tests'), work('c1', 'done'), run('idle'), run('running')]));
    expect(coveredStepId(next)).toBeUndefined();
  });

  it('shows the test run line when nothing else shows that test run (older chats, helpers)', () => {
    expect(coveredStepId(replay(seqd([run('running'), step('r1', 'Running the tests')])))).toBeUndefined();
    expect(coveredStepId(replay(seqd([run('running'), work('b', 'running', 'Building the screens'), step('r1', 'Running the tests')])))).toBeUndefined();
  });
});

describe('work and helpers left unfinished', () => {
  it('stop when their run ends without saying so (Studio was restarted), instead of running for ever', () => {
    const t = replay(seqd([run('running'), work('c1'), { type: 'agent', id: 'a', name: 'Plumbline', role: 'Runs the tests', status: 'working', activity: null, at }, run('failed', later)]));
    expect(t.work[0]).toMatchObject({ status: 'stopped', endedAt: later });
    expect(t.agents[0]).toMatchObject({ status: 'stopped', endedAt: later });
  });
});
