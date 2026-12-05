// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSummary, BuildMap as BuildMapData, BuildMapElement, CodeFile } from '../../../../shared/types';
import { api } from '../../api/client';

// The real diagram needs a browser. This stand-in draws nothing but gives the map a viewer whose overlays land in the page.
const diagram = vi.hoisted(() => ({ present: new Set<string>(), markers: new Set<string>() }));
vi.mock('./DiagramCanvas', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    default: function FakeDiagram({ onReady }: { onReady?: (viewer: unknown) => void }) {
      const box = useRef<HTMLDivElement>(null);
      useEffect(() => {
        let n = 0;
        const added = new Map<string, HTMLElement>();
        const viewer = {
          get: (service: string) => ({
            overlays: {
              add: (_element: string, _type: string, o: { html: HTMLElement }) => {
                const id = `o${++n}`;
                added.set(id, o.html);
                box.current?.appendChild(o.html);
                return id;
              },
              remove: (id: string) => added.get(id)?.remove(),
            },
            elementRegistry: { get: (id: string) => (diagram.present.has(id) ? {} : undefined) },
            canvas: { addMarker: (id: string, m: string) => diagram.markers.add(`${id}:${m}`), removeMarker: (id: string, m: string) => diagram.markers.delete(`${id}:${m}`) },
          })[service],
        };
        onReady?.(viewer);
        return () => onReady?.(null);
      }, [onReady]);
      return <div ref={box} data-testid="diagram" />;
    },
  };
});
vi.mock('../../api/client', () => ({ api: { buildMap: vi.fn(), codeFile: vi.fn(), text: vi.fn() } }));
// dmn-js cannot lay out in jsdom either: this stand-in draws the opened decision's name.
vi.mock('dmn-js/lib/Viewer', () => ({
  default: class {
    views: { type: string; element: { id: string; name: string } }[] = [];
    constructor(public options: { container: HTMLElement }) {}
    async importXML(xml: string) {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      this.views = [...doc.getElementsByTagNameNS('*', 'decision')].map((d) => ({ type: 'decisionTable', element: { id: d.getAttribute('id') ?? '', name: d.getAttribute('name') ?? '' } }));
    }
    getViews() {
      return this.views;
    }
    async open(view: { element: { name: string } }) {
      this.options.container.innerHTML = `<div class="dmn-decision-table-container"><h3>${view.element.name}</h3></div>`;
    }
    destroy() {}
  },
}));

import { BuildMap } from './BuildMap';
import { BuildView } from './BuildView';

const tests = (status: BuildMapElement['tests']['status'], ids: string[] = []) => ({ scenarioIds: ids, status });
const assign: BuildMapElement = {
  id: 'Task_Assign', name: 'Assign ticket', kind: 'worker',
  implementation: { label: 'AssignTicketWorker', className: 'AssignTicketWorker', workerType: 'assign-ticket', file: 'backend/src/AssignTicketWorker.java', reason: 'A worker retries, then raises the error.' },
  reads: ['ticket', 'category'], writes: ['assignmentStatus', 'assignedTeam'], errors: ['Raises ASSIGNMENT_SERVICE_UNAVAILABLE after the last retry'],
  tests: tests('failed', ['ok', 'bad']),
};
const mail: BuildMapElement = {
  id: 'Task_Mail', name: 'Send confirmation', kind: 'connector',
  implementation: { label: 'Email connector', templateId: 'io.camunda.connectors.email.v1', templateVersion: '4' },
  reads: [], writes: [], errors: [], tests: tests('passed', ['ok']),
};
const rule: BuildMapElement = {
  id: 'Task_Rule', name: 'Classify issue', kind: 'decision', implementation: { label: 'issue-category', decision: 'issue-category', file: 'resources/issue-category.dmn' },
  reads: [], writes: [], errors: [], tests: tests('none'),
};
const fee: BuildMapElement = {
  id: 'Task_Fee', name: 'Work out the fee', kind: 'decision', implementation: { label: 'delivery-fee', decision: 'delivery-fee', file: 'resources/delivery-fee.dmn' },
  reads: [], writes: [], errors: [], tests: tests('none'),
};
const lostRule: BuildMapElement = {
  id: 'Task_Lost', name: 'Route it', kind: 'decision', implementation: { label: 'support-team-routing', decision: 'support-team-routing' },
  reads: [], writes: [], errors: [], tests: tests('none'),
};
const DMN = (body: string) => `<?xml version="1.0"?><definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="d" name="d" namespace="x">${body}</definitions>`;
const TABLE_FILE = DMN('<decision id="issue-category" name="Issue category"><decisionTable id="t"><input id="i"><inputExpression id="e"><text>x</text></inputExpression></input><output id="o" name="y"/></decisionTable></decision>');
const FEE_FILE = DMN('<decision id="delivery-fee" name="Delivery fee"><literalExpression id="l"><text>if weight &gt; 10 then 12 else 5</text></literalExpression></decision>');
const plain: BuildMapElement = { id: 'Task_Plain', name: 'Wait a moment', kind: 'other', reads: [], writes: [], errors: [], tests: tests('none') };
const gone: BuildMapElement = {
  id: 'Task_Gone', name: 'Task_Gone', kind: 'worker', missingInDiagram: true, implementation: { label: 'GoneWorker', className: 'GoneWorker' },
  reads: [], writes: [], errors: [], tests: tests('none'),
};
const MAP: BuildMapData = {
  diagramPath: 'resources/p.bpmn', elements: [assign, mail, rule, plain, gone], notes: [],
  scenarios: [{ id: 'ok', name: 'A valid ticket', status: 'passed' }, { id: 'bad', name: 'The service is down', status: 'failed' }],
};

beforeEach(() => {
  diagram.present = new Set(['Task_Assign', 'Task_Mail', 'Task_Rule', 'Task_Plain']);
  diagram.markers.clear();
  vi.mocked(api.text).mockImplementation(async (_slug, path) => {
    if (path === 'resources/issue-category.dmn') return TABLE_FILE;
    if (path === 'resources/delivery-fee.dmn') return FEE_FILE;
    throw new Error('That document is not available yet.');
  });
  vi.mocked(api.codeFile).mockImplementation(async (_slug, path): Promise<CodeFile> => ({ path, kind: 'text', language: 'java', size: 30, content: 'class AssignTicketWorker {}\n' }));
});
afterEach(() => vi.clearAllMocks());

const badges = async () => within(await screen.findByTestId('diagram')).findAllByRole('button');
const list = () => within(screen.getByRole('list', { name: 'Steps with something built' }));

describe('BuildMap', () => {
  it('puts a badge under every implemented task and none under the others', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    const found = await badges();
    expect(found.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Assign ticket: AssignTicketWorker. Tests: Failed',
      'Send confirmation: Email connector. Tests: Passed',
      'Classify issue: issue-category. Tests: No tests',
    ]);
    // The status is a word, not only a colour, and the badge names the worker.
    expect(found[0]).toHaveTextContent('AssignTicketWorker');
    expect(found[0]).toHaveTextContent('Failed');
    expect(screen.queryByRole('button', { name: /Wait a moment/ })).toBeNull();
  });

  it('opens the card for a clicked badge with what it reads, writes, raises and was tested by', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    await userEvent.click((await badges())[0]);
    const card = screen.getByRole('region', { name: 'Assign ticket' });
    expect(card).toHaveFocus();
    expect(within(card).getByText('Worker')).toBeInTheDocument();
    expect(within(card).getByText('AssignTicketWorker')).toBeInTheDocument();
    expect(within(card).getByText('assign-ticket')).toBeInTheDocument();
    expect(within(card).getByText('A worker retries, then raises the error.')).toBeInTheDocument();
    const reads = within(card).getByRole('region', { name: 'Reads' });
    expect(within(reads).getAllByRole('listitem').map((i) => i.textContent)).toEqual(['ticket', 'category']);
    const writes = within(card).getByRole('region', { name: 'Writes' });
    expect(within(writes).getAllByRole('listitem').map((i) => i.textContent)).toEqual(['assignmentStatus', 'assignedTeam']);
    expect(within(card).getByText('Raises ASSIGNMENT_SERVICE_UNAVAILABLE after the last retry')).toBeInTheDocument();
    const scenarios = within(card).getByRole('list', { name: 'Test scenarios for this step' });
    expect(within(scenarios).getAllByRole('listitem').map((i) => i.textContent)).toEqual(['PassedA valid ticket', 'FailedThe service is down']);
    expect(diagram.markers.has('Task_Assign:bm-selected')).toBe(true);
  });

  it('opens it with the keyboard from a badge, and highlights the task', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    (await badges())[1].focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('region', { name: 'Send confirmation' })).toBeInTheDocument();
    expect(screen.getByText('io.camunda.connectors.email.v1, version 4')).toBeInTheDocument();
    expect(diagram.markers.has('Task_Mail:bm-selected')).toBe(true);
  });

  it('lists the same steps and keeps the list and the badges in step', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    const found = await badges();
    const items = list().getAllByRole('button');
    expect(items.map((b) => b.textContent)).toEqual([
      'Assign ticket, AssignTicketWorkerFailedWorker', 'Send confirmation, Email connectorPassedConnector', 'Classify issue, issue-categoryNo testsDecision table',
    ]);
    await userEvent.click(items[2]);
    expect(screen.getByRole('region', { name: 'Classify issue' })).toBeInTheDocument();
    expect(screen.getByText('issue-category', { selector: 'dd' })).toBeInTheDocument();
    expect(found[2]).toHaveAttribute('aria-pressed', 'true');
    expect(items[2]).toHaveAttribute('aria-pressed', 'true');
    expect(diagram.markers.has('Task_Rule:bm-selected')).toBe(true);
    await userEvent.click(found[0]);
    expect(items[0]).toHaveAttribute('aria-pressed', 'true');
    expect(items[2]).toHaveAttribute('aria-pressed', 'false');
    expect(diagram.markers.has('Task_Rule:bm-selected')).toBe(false);
  });

  it('closes the card and returns focus to what opened it', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    const items = list().getAllByRole('button');
    await userEvent.click(items[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Close details' }));
    expect(screen.queryByRole('region', { name: 'Assign ticket' })).toBeNull();
    await waitFor(() => expect(items[0]).toHaveFocus());
    expect(diagram.markers.size).toBe(0);
  });

  it('keeps the step details below the list behind an arrow that opens and closes them', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    const arrow = screen.getByRole('button', { name: 'Step details' });
    expect(arrow).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(list().getAllByRole('button')[0]);
    const named = screen.getByRole('button', { name: 'Details: Assign ticket' });
    expect(named).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('region', { name: 'Assign ticket' })).toBeVisible();
    await userEvent.click(named);
    expect(named).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('region', { name: 'Assign ticket', hidden: true })).not.toBeVisible();
    await userEvent.click(named);
    expect(screen.getByRole('region', { name: 'Assign ticket' })).toBeVisible();
  });

  it('opens the class file in a drawer that reads it, and gives focus back when closed', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    await userEvent.click((await badges())[0]);
    const open = screen.getByRole('button', { name: 'Open code' });
    await userEvent.click(open);
    const drawer = screen.getByRole('dialog', { name: 'Code: AssignTicketWorker.java' });
    expect(api.codeFile).toHaveBeenCalledWith('loan', 'backend/src/AssignTicketWorker.java');
    expect(await within(drawer).findByLabelText('Contents of AssignTicketWorker.java')).toHaveTextContent('class AssignTicketWorker {}');
    expect(screen.getByRole('button', { name: 'Close code' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(open).toHaveFocus());
  });

  it('says so when the class file was not found, and offers no code button', async () => {
    const lost = { ...MAP, elements: [{ ...assign, implementation: { ...assign.implementation!, file: undefined } }] };
    render(<BuildMap slug="loan" map={lost} />);
    await userEvent.click((await badges())[0]);
    expect(screen.queryByRole('button', { name: 'Open code' })).toBeNull();
    expect(screen.getByText('The file for AssignTicketWorker was not found in the project.')).toBeInTheDocument();
  });

  describe('decision cards', () => {
    const decisionMap = { ...MAP, elements: [assign, rule, fee, lostRule], scenarios: [] };
    const openCard = async (name: RegExp) => {
      render(<BuildMap slug="loan" map={decisionMap} />);
      await userEvent.click(list().getByRole('button', { name }));
    };

    it('offers Show table, and no Open code, for a decision table', async () => {
      await openCard(/Classify issue/);
      expect(await screen.findByRole('button', { name: 'Show table' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open code' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Show decision' })).toBeNull();
    });

    it('keeps Open code for a worker card', async () => {
      await openCard(/Assign ticket/);
      expect(screen.getByRole('button', { name: 'Open code' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Show table' })).toBeNull();
    });

    it('opens the table in a drawer, never as code, and gives focus back when it closes', async () => {
      await openCard(/Classify issue/);
      const show = await screen.findByRole('button', { name: 'Show table' });
      await userEvent.click(show);
      const drawer = screen.getByRole('dialog', { name: 'Show table' });
      expect(api.text).toHaveBeenCalledWith('loan', 'resources/issue-category.dmn');
      expect(api.codeFile).not.toHaveBeenCalled();
      expect(await within(drawer).findByRole('heading', { name: 'Issue category' })).toBeInTheDocument();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => expect(show).toHaveFocus());
    });

    it('offers Show decision for a decision that is a single expression, and shows its text', async () => {
      await openCard(/Work out the fee/);
      await userEvent.click(await screen.findByRole('button', { name: 'Show decision' }));
      expect(screen.queryByRole('button', { name: 'Show table' })).toBeNull();
      const drawer = screen.getByRole('dialog', { name: 'Show decision' });
      expect(await within(drawer).findByText('if weight > 10 then 12 else 5')).toBeInTheDocument();
    });

    it('offers no button and says so when the decision file was not found', async () => {
      await openCard(/Route it/);
      expect(screen.queryByRole('button', { name: /Show|Open code/ })).toBeNull();
      expect(screen.getByText('The file for support-team-routing was not found in the project.')).toBeInTheDocument();
    });

    it('offers no button when the file is listed but cannot be read', async () => {
      vi.mocked(api.text).mockRejectedValue(new Error('x'));
      await openCard(/Classify issue/);
      await waitFor(() => expect(screen.getByText('The file for issue-category could not be read.')).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: /Show|Open code/ })).toBeNull();
    });
  });

  it('lists steps that are no longer in the diagram apart, with no badge', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    await badges();
    const section = screen.getByRole('region', { name: /Not in the diagram/ });
    expect(within(section).getByText(/Task_Gone/)).toBeInTheDocument();
    await userEvent.click(within(section).getByRole('button'));
    expect(screen.getByText('This step is in the design but is no longer in the diagram.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /GoneWorker. Tests/ })).toBeNull();
  });

  it('keeps a listed step in the list when the diagram has no shape for it', async () => {
    diagram.present.delete('Task_Mail');
    render(<BuildMap slug="loan" map={MAP} />);
    expect((await badges()).map((b) => b.getAttribute('aria-label'))).toHaveLength(2);
    expect(list().getByRole('button', { name: /Send confirmation/ })).toBeInTheDocument();
  });

  it('shows the notes, and says when nothing is linked yet', async () => {
    const bare: BuildMapData = { diagramPath: 'resources/p.bpmn', elements: [plain], notes: ['No design bindings were found, so no step is linked to its code yet.'], scenarios: [] };
    render(<BuildMap slug="loan" map={bare} />);
    expect(screen.getByRole('status')).toHaveTextContent('No design bindings were found');
    expect(screen.getByText('Nothing is linked to a step in the diagram yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Steps with something built' })).toBeNull();
    expect(await screen.findByTestId('diagram')).toBeEmptyDOMElement();
  });

  it('does not show the diagram tab\'s connector icon notes', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    await badges();
    expect(screen.queryByText(/connector icons/)).toBeNull();
    expect(screen.queryByText(/Camunda Modeler/)).toBeNull();
  });

  it('opens the card and highlights the task of initialSelectedId, then reports it handled', async () => {
    const handled = vi.fn();
    render(<BuildMap slug="loan" map={MAP} initialSelectedId="Task_Mail" onInitialSelectedHandled={handled} />);
    expect(screen.getByRole('region', { name: 'Send confirmation' })).toBeInTheDocument();
    await badges();
    await waitFor(() => expect(diagram.markers.has('Task_Mail:bm-selected')).toBe(true));
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it('ignores an unknown initialSelectedId and still reports it handled', async () => {
    const handled = vi.fn();
    render(<BuildMap slug="loan" map={MAP} initialSelectedId="Task_Nope" onInitialSelectedHandled={handled} />);
    await badges();
    expect(screen.queryByRole('region', { name: /Send|Assign|Classify/ })).toBeNull();
    expect(diagram.markers.size).toBe(0);
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it('opens nothing and takes no focus on first paint when no id is pending', async () => {
    const before = document.activeElement;
    render(<BuildMap slug="loan" map={MAP} />);
    await badges();
    expect(screen.queryByRole('region', { name: 'Assign ticket' })).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it('says a step with no covering scenario has none', async () => {
    render(<BuildMap slug="loan" map={MAP} />);
    await userEvent.click(list().getAllByRole('button')[2]);
    expect(screen.getByText('No test scenario covers this step.')).toBeInTheDocument();
  });
});

describe('BuildView', () => {
  const app = (build: AppSummary['build']): AppSummary => ({ files: [], screens: [], build, checks: [], testsPassed: null, testsFailed: null });
  const GROUPS = [{ heading: 'Workers', items: ['Assign ticket worker'] }];

  it('shows the map first and the by-kind lists below it when the project has a diagram', async () => {
    vi.mocked(api.buildMap).mockResolvedValue(MAP);
    render(<BuildView slug="loan" app={app(GROUPS)} />);
    expect(await screen.findByTestId('diagram')).toBeInTheDocument();
    const secondary = screen.getByRole('heading', { name: 'Everything built, by kind' });
    expect(screen.getByRole('heading', { name: 'Workers (1)' })).toBeInTheDocument();
    expect(screen.getByTestId('diagram').compareDocumentPosition(secondary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps today\'s list when there is no diagram', async () => {
    vi.mocked(api.buildMap).mockResolvedValue({ diagramPath: null, elements: [], notes: ['none'], scenarios: [] });
    render(<BuildView slug="loan" app={app(GROUPS)} />);
    expect(await screen.findByRole('heading', { name: 'Workers (1)' })).toBeInTheDocument();
    expect(screen.queryByTestId('diagram')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Everything built, by kind' })).toBeNull();
  });

  it('keeps the list when the map cannot be read', async () => {
    vi.mocked(api.buildMap).mockRejectedValue(new Error('down'));
    render(<BuildView slug="loan" app={app(GROUPS)} />);
    expect(await screen.findByRole('heading', { name: 'Workers (1)' })).toBeInTheDocument();
  });

  it('says what will appear when there is neither', async () => {
    vi.mocked(api.buildMap).mockResolvedValue({ diagramPath: null, elements: [], notes: [], scenarios: [] });
    render(<BuildView slug="loan" app={null} />);
    expect(await screen.findByText('What was built appears here.')).toBeInTheDocument();
  });
});
