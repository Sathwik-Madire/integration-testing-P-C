// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const viewer = vi.hoisted(() => ({ created: 0 }));
vi.mock('bpmn-js/lib/NavigatedViewer', () => ({
  default: class {
    constructor() { viewer.created += 1; }
    importXML() { return Promise.resolve(); }
    get() { return { zoom: () => undefined }; }
    destroy() { /* nothing to free */ }
  },
}));
vi.mock('bpmn-js/dist/assets/diagram-js.css', () => ({}));
vi.mock('bpmn-js/dist/assets/bpmn-js.css', () => ({}));
vi.mock('../../lib/templateIcons', () => ({ default: {} }));
vi.mock('../../../../../../.claude/skills/view-process/scripts/viewer/implementation-badges.mjs', () => ({ addBadges: () => [], badgeInnerHtml: () => '' }));
const text = vi.hoisted(() => ({ value: { state: 'ready', text: '' } as { state: 'ready'; text: string } }));
vi.mock('../../hooks/useText', () => ({ useText: () => text.value }));
vi.mock('../../api/client', () => ({ api: { implementationBadges: () => Promise.resolve({}) } }));

import DiagramCanvas from './DiagramCanvas';

beforeEach(() => { viewer.created = 0; });

describe('DiagramCanvas', () => {
  it('says plainly that a process with no diagram has nothing to draw, and draws nothing', () => {
    text.value = { state: 'ready', text: '<bpmn:definitions><bpmn:process id="P"><bpmn:startEvent id="S"/></bpmn:process></bpmn:definitions>' };
    render(<DiagramCanvas slug="x" path="resources/p.bpmn" />);
    expect(screen.getByRole('status')).toHaveTextContent('This process has no diagram yet');
    expect(screen.getByRole('status')).toHaveTextContent('ask your coding agent to finish the process design');
    expect(viewer.created).toBe(0);
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
  });

  it('draws a process that has its diagram, with the zoom buttons that never wrap their words', () => {
    text.value = { state: 'ready', text: '<bpmn:definitions><bpmn:process id="P"/><bpmndi:BPMNShape id="s"/></bpmn:definitions>' };
    render(<DiagramCanvas slug="x" path="resources/p.bpmn" />);
    expect(viewer.created).toBe(1);
    for (const name of ['Zoom in', 'Zoom out', 'Fit to view']) expect(screen.getByRole('button', { name }).className).toContain('whitespace-nowrap');
  });
});
