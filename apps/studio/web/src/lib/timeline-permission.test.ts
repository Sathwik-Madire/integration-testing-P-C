import { describe, expect, it } from 'vitest';
import type { Sequenced } from '../../../shared/types';
import { emptyTimeline, replay } from './timeline';

const at = '2026-11-20T10:00:00.000Z';
const later = '2026-11-20T10:01:00.000Z';
let seq = 0;
const ev = (event: Sequenced['event']): Sequenced => ({ seq: ++seq, event });
const card = (status: 'pending' | 'allowed' | 'declined', when = at): Sequenced['event'] => ({ type: 'permission', id: 'p1', classId: 'install', title: 'Install or download software', explanation: 'x', command: 'npm install', status, note: null, at: when });

describe('permission cards in the timeline', () => {
  it('appear in the log where they were asked and are updated in place when answered', () => {
    seq = 0;
    const t = replay([ev({ type: 'message', id: 'm', role: 'assistant', text: 'hi', at }), ev(card('pending')), ev({ type: 'message', id: 'm2', role: 'status', text: 'after', at }), ev(card('allowed', later))]);
    expect(t.items.map((i) => i.kind)).toEqual(['message', 'permission', 'message']);
    expect(t.items[1]).toMatchObject({ kind: 'permission', id: 'p1', status: 'allowed', command: 'npm install' });
  });

  it('are gone when the conversation is cleared', () => {
    seq = 0;
    expect(replay([ev(card('pending')), ev({ type: 'cleared', at })]).items).toEqual([]);
  });
});

describe('background work in the timeline', () => {
  const start = (id = 'w1'): Sequenced['event'] => ({ type: 'work', id, label: 'Running the backend tests', status: 'running', background: false, at });
  it('starts running, and the ending (which carries no label) keeps the label and records when it ended', () => {
    seq = 0;
    const t = replay([ev(start()), ev({ type: 'work', id: 'w1', label: '', status: 'done', background: false, at: later })]);
    expect(t.work).toEqual([{ id: 'w1', label: 'Running the backend tests', status: 'done', background: false, startedAt: at, endedAt: later }]);
  });

  it('a new run starts with no work of the last one, and clearing removes it', () => {
    seq = 0;
    const running = replay([ev({ type: 'run', status: 'running', at, detail: null }), ev(start()), ev({ type: 'run', status: 'idle', at, detail: null })]);
    expect(running.work).toHaveLength(1);
    expect(replay([ev({ type: 'run', status: 'running', at: later, detail: null })], running).work).toEqual([]);
    expect(replay([ev({ type: 'cleared', at })], running).work).toEqual([]);
  });

  it('starts empty', () => {
    expect(emptyTimeline.work).toEqual([]);
  });
});
