// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { StageStatus, StageView } from '../../../shared/types';
import { fixIndex, Passage } from './Passage';

const LABELS = ['Plan', 'Workflow design', 'Build plan', 'Build', 'Data design', 'Data build', 'Screens', 'Code', 'Security', 'Tests', 'Live run'];
const stages = (statuses: StageStatus[], versions: Record<number, number> = {}): StageView[] =>
  LABELS.map((label, i) => ({ id: `s${i}`, label, status: statuses[i] ?? 'pending', version: versions[i] ?? null, note: null }));

describe('Passage', () => {
  it('is an ordered list of all eleven waypoints', () => {
    render(<Passage stages={stages([])} />);
    const list = within(screen.getByRole('navigation', { name: 'Build progress' })).getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(11);
  });

  it('draws the stage that is open darker and presses its button, so a reader sees where they are', () => {
    render(<Passage stages={stages(['done', 'done', 'done'])} openId="s1" />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^Workflow design/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('marks exactly one waypoint as the current step: the first not finished', () => {
    render(<Passage stages={stages(['done', 'done', 'waiting'])} />);
    const current = screen.getAllByRole('listitem').filter((li) => li.getAttribute('aria-current') === 'step');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent('Build plan');
  });

  it('says each state in words, never by colour or shape alone', () => {
    render(<Passage stages={stages(['done', 'skipped', 'waiting', 'stale', 'failed'])} />);
    const text = (label: string) => screen.getByText(label).closest('li')!.textContent;
    expect(text('Plan')).toContain('Done');
    expect(text('Workflow design')).toContain('Skipped');
    expect(text('Build plan')).toContain('Waiting for you');
    expect(text('Build')).toContain('Needs redoing');
    expect(text('Data design')).toContain('Needs attention');
  });

  it('shows "Now" on the current waypoint and stays quiet visually on later ones', () => {
    render(<Passage stages={stages(['done'])} />);
    expect(screen.getByText('Workflow design').closest('li')).toHaveTextContent('Now');
    const later = screen.getByText('Build').closest('li')!;
    expect(later.textContent).toContain('Not started');
    expect(within(later).getByText('Not started')).toHaveClass('sr-only');
  });

  it('shows Code, then Security, then Tests, then Live run, with the same words and shapes as every other waypoint', () => {
    const { container, rerender } = render(<Passage stages={stages(['done', 'done', 'done', 'done', 'skipped', 'skipped', 'done', 'done', 'done', 'failed'])} />);
    const labels = screen.getAllByRole('listitem').map((li) => li.querySelector('span')?.textContent);
    expect(labels.slice(6)).toEqual(['Screens', 'Code', 'Security', 'Tests', 'Live run']);
    const tests = () => screen.getByRole('button', { name: /^Tests: / });
    expect(tests()).toHaveAccessibleName('Tests: Needs attention. Open what it produced.');
    expect(within(tests()).getByText('Needs attention')).toBeInTheDocument();
    // A failed waypoint is drawn as a cross; a finished one as a filled mark with a tick.
    expect(tests().querySelector('path[d^="M11 11"]')).not.toBeNull();
    rerender(<Passage stages={stages(['done', 'done', 'done', 'done', 'skipped', 'skipped', 'done', 'done', 'done', 'done'])} />);
    expect(tests()).toHaveAccessibleName('Tests: Done. Open what it produced.');
    expect(tests().querySelector('path[d^="M10.5"]')).not.toBeNull();
    expect(container.querySelectorAll('li')).toHaveLength(11);
  });

  it('shows the version a stage is on', () => {
    render(<Passage stages={stages(['done', 'waiting'], { 1: 3 })} />);
    expect(screen.getByText('Workflow design').closest('li')).toHaveTextContent('v3');
  });

  it('keeps the drawing out of the accessibility tree', () => {
    const { container } = render(<Passage stages={stages(['done'])} />);
    container.querySelectorAll('svg').forEach((svg) => expect(svg).toHaveAttribute('aria-hidden', 'true'));
  });

  it('draws one leg between each pair of waypoints and fills only the legs already travelled', () => {
    const { container } = render(<Passage stages={stages(['done', 'done'])} />);
    const legs = [...container.querySelectorAll('.course-leg')] as SVGElement[];
    expect(legs).toHaveLength(10);
    expect(legs.map((l) => l.style.strokeDashoffset)).toEqual(['0', '0', '1', '1', '1', '1', '1', '1', '1', '1']);
  });
});

describe('fixIndex', () => {
  it('is -1 when everything is finished', () => {
    expect(fixIndex(stages(Array(11).fill('done')))).toBe(-1);
  });

  it('counts skipped stages as finished', () => {
    expect(fixIndex(stages(['done', 'skipped', 'pending']))).toBe(2);
  });
});

describe('Passage version menu', () => {
  const two = [{ version: 2, path: 'docs/s0-v2.md' }, { version: 1, path: 'docs/s0-v1.md' }];
  const versionsFor = (stage: StageView) => (stage.id === 's0' ? two : [{ version: 1, path: 'docs/s1-v1.md' }]);

  it('gives a stage with two or more versions a menu that names the current one, and no path', () => {
    render(<Passage stages={stages(['done', 'done'], { 0: 2, 1: 1 })} versionsFor={versionsFor} onPickVersion={() => undefined} />);
    const menu = screen.getByRole('combobox', { name: 'Version of Plan' });
    expect(within(menu).getAllByRole('option').map((o) => o.textContent)).toEqual(['Version 2 (current)', 'Version 1']);
    expect(menu).toHaveValue('docs/s0-v2.md');
    expect(screen.queryByRole('combobox', { name: 'Version of Workflow design' })).not.toBeInTheDocument();
  });

  it('shows the plain version number when there is only one version', () => {
    render(<Passage stages={stages(['done', 'done'], { 0: 2, 1: 1 })} versionsFor={versionsFor} onPickVersion={() => undefined} />);
    expect(screen.getByText('Workflow design').closest('li')).toHaveTextContent('v1');
  });

  it('shows the version being read, and tells the caller which one was picked', async () => {
    const onPickVersion = vi.fn();
    render(<Passage stages={stages(['done'], { 0: 2 })} versionsFor={versionsFor} selectedPath="docs/s0-v1.md" onPickVersion={onPickVersion} />);
    const menu = screen.getByRole('combobox', { name: 'Version of Plan' });
    expect(menu).toHaveValue('docs/s0-v1.md');
    await userEvent.selectOptions(menu, 'docs/s0-v2.md');
    expect(onPickVersion).toHaveBeenCalledWith(expect.objectContaining({ id: 's0' }), 'docs/s0-v2.md');
  });
});
