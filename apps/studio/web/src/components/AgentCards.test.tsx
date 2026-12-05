// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Sequenced, UiEvent } from '../../../shared/types';
import { replay } from '../lib/timeline';
import { AgentCards, elapsedText } from './AgentCards';

const t0 = Date.parse('2026-01-01T00:00:00Z');
const at = (s: number) => new Date(t0 + s * 1000).toISOString();
const agent = (status: 'working' | 'done', s: number, activity: string | null = null): UiEvent => ({ type: 'agent', id: 'a1', name: 'Brickwright', role: 'Writes the code', status, activity, at: at(s) });
const seq = (events: UiEvent[]): Sequenced[] => events.map((event, i) => ({ seq: i + 1, event }));

describe('agent cards in the timeline', () => {
  it('keeps one card per delegation, with its start time and latest activity', () => {
    const t = replay(seq([agent('working', 0), agent('working', 5, 'Writing tests'), agent('working', 9)]));
    expect(t.agents).toEqual([{ id: 'a1', name: 'Brickwright', role: 'Writes the code', status: 'working', activity: 'Writing tests', startedAt: at(0), endedAt: null }]);
  });
  it('marks it finished and stops its clock', () => {
    const t = replay(seq([agent('working', 0, 'Writing tests'), agent('done', 65)]));
    expect(t.agents[0]).toMatchObject({ status: 'done', endedAt: at(65), activity: 'Writing tests' });
  });
  it('starts a new run without the last runs cards', () => {
    const t = replay(seq([agent('done', 1), { type: 'run', status: 'idle', at: at(2), detail: null }, { type: 'run', status: 'running', at: at(3), detail: null }]));
    expect(t.agents).toEqual([]);
  });
});

describe('AgentCards', () => {
  it('shows name, role, plain activity and elapsed time, and nothing else', () => {
    const t = replay(seq([agent('working', 0, 'Running the tests')]));
    render(<AgentCards cards={t.agents} now={() => t0 + 8000} />);
    const card = screen.getByRole('article', { name: 'Brickwright, Writes the code' });
    expect(card).toHaveTextContent('Brickwright');
    expect(card).toHaveTextContent('Running the tests');
    expect(card).toHaveTextContent('8 s');
  });
  it('shows a finished card with its final time', () => {
    const t = replay(seq([agent('working', 0), agent('done', 65)]));
    render(<AgentCards cards={t.agents} now={() => t0 + 999000} />);
    expect(screen.getByRole('article')).toHaveTextContent('Finished');
    expect(screen.getByRole('article')).toHaveTextContent('1 min 05 s');
  });
  it('shows one card for a helper asked several times, with how often and the one working now', () => {
    const ask = (id: string, status: 'working' | 'done', s: number): UiEvent => ({ type: 'agent', id, name: 'Plumbline', role: 'Runs the tests', status, activity: status === 'working' ? 'Running the tests' : null, at: at(s) });
    const t = replay(seq([ask('p1', 'working', 0), ask('p1', 'done', 5), ask('p2', 'working', 10), ask('p2', 'done', 12), ask('p3', 'working', 20)]));
    render(<AgentCards cards={t.agents} now={() => t0 + 24_000} />);
    const card = screen.getByRole('article', { name: 'Plumbline, Runs the tests' });
    expect(card).toHaveTextContent('Running the tests');
    expect(card).toHaveTextContent('3 times');
    expect(card).toHaveTextContent('4 s');
  });
  it('renders nothing without cards', () => {
    const { container } = render(<AgentCards cards={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
  it('formats time', () => {
    expect([elapsedText(-5), elapsedText(59_000), elapsedText(3_725_000)]).toEqual(['0 s', '59 s', '1 h 02 min']);
  });
});
