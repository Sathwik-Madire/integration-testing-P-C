// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { WorkCard } from '../lib/timeline';
import { BackgroundWork } from './BackgroundWork';

const start = '2026-11-20T10:00:00.000Z';
const card = (over: Partial<WorkCard>): WorkCard => ({ id: 'w', label: 'Running the backend tests', status: 'running', background: false, startedAt: start, endedAt: null, ...over });
const clock = (secondsAfter: number) => () => Date.parse(start) + secondsAfter * 1000;

describe('BackgroundWork', () => {
  it('shows nothing when there is no work', () => {
    const { container } = render(<BackgroundWork work={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says in plain words that it is still running and for how long', () => {
    render(<BackgroundWork work={[card({})]} now={clock(75)} />);
    expect(screen.getByText(/Running the backend tests… still running/)).toBeInTheDocument();
    expect(screen.getByText('1 min 15 s')).toBeInTheDocument();
  });

  it('says a background piece runs in the background', () => {
    render(<BackgroundWork work={[card({ label: 'Starting the application', background: true })]} now={clock(3)} />);
    expect(screen.getByText(/Starting the application… still running in the background/)).toBeInTheDocument();
  });

  it('says when it finished and when it did not, with the time it took', () => {
    render(<BackgroundWork work={[card({ id: 'a', status: 'done', endedAt: '2026-11-20T10:00:09.000Z' }), card({ id: 'b', label: 'Building the screens', status: 'failed', endedAt: '2026-11-20T10:00:20.000Z' })]} now={clock(500)} />);
    expect(screen.getByText('Running the backend tests: finished')).toBeInTheDocument();
    expect(screen.getByText('Building the screens: it did not finish well')).toBeInTheDocument();
    expect(screen.getByText('9 s')).toBeInTheDocument();
    expect(screen.getByText('20 s')).toBeInTheDocument();
  });

  it('lets a long line wrap instead of cutting the words off, so "still running in the background" is always readable', () => {
    render(<BackgroundWork work={[card({ label: 'Starting the local test server', background: true })]} now={clock(3)} />);
    const line = screen.getByText(/Starting the local test server… still running in the background/);
    expect(line.className).not.toContain('truncate');
    expect(line.className).toContain('break-words');
  });

  it('shows repeated runs of the same work as one line with the latest result, and keeps each run behind a closed list', () => {
    const run = (n: number, status: WorkCard['status']) => card({ id: `r${n}`, status, startedAt: `2026-11-20T10:0${n}:00.000Z`, endedAt: status === 'running' ? null : `2026-11-20T10:0${n}:07.000Z` });
    const { container } = render(<BackgroundWork work={[run(0, 'failed'), run(1, 'done'), run(2, 'running')]} now={clock(125)} />);
    expect(screen.getAllByText(/Running the backend tests/)).toHaveLength(1);
    expect(screen.getByText('Running the backend tests… still running')).toBeInTheDocument();
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(screen.getByText('Run 3 times, 1 did not finish well')).toBeInTheDocument();
    expect(details.querySelectorAll('li')).toHaveLength(3);
  });

  it('keeps different kinds of work on their own lines', () => {
    render(<BackgroundWork work={[card({ id: 'a' }), card({ id: 'b', label: 'Running the screen tests' })]} now={clock(3)} />);
    expect(screen.getAllByText(/still running/)).toHaveLength(2);
  });

  it('lists what is still running first, so it is in view when the list has to scroll', () => {
    const { container } = render(<BackgroundWork work={[card({ id: 'a', status: 'done', endedAt: start }), card({ id: 'b', label: 'Building the screens' })]} now={clock(3)} />);
    expect(container.querySelector('p')).toHaveTextContent('Building the screens… still running');
  });

  it('never grows over the conversation: it has a height limit and scrolls by itself', () => {
    render(<BackgroundWork work={[card({})]} now={clock(3)} />);
    const box = screen.getByRole('region', { name: 'Work in progress' });
    expect(box.className).toMatch(/max-h-/);
    expect(box.className).toContain('overflow-y-auto');
    expect(box.className).toContain('shrink-0');
    expect(box).toHaveAttribute('tabindex', '0');
  });

  it('says work that never finished was stopped', () => {
    render(<BackgroundWork work={[card({ status: 'stopped', endedAt: '2026-11-20T10:00:09.000Z' })]} now={clock(500)} />);
    expect(screen.getByText('Running the backend tests: stopped before it finished')).toBeInTheDocument();
  });
});
