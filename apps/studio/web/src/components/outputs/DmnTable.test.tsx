// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { useWaitBudget } from '../../test-wait';

// Every test waits for a drawer or heading to render after a click; one wait of 1 s is too short when the computer is busy (see test-wait.ts).
useWaitBudget(10_000);

// jsdom cannot lay out dmn-js. This stand-in reads the decisions from the XML it is given and "draws" the one it is told
// to open, so what the drawer shows can only have come from the file.
const dmn = vi.hoisted(() => ({ instances: [] as { destroyed: boolean; opened: string[] }[] }));
vi.mock('dmn-js/lib/Viewer', () => {
  class FakeViewer {
    destroyed = false;
    opened: string[] = [];
    views: { type: string; element: { id: string; name: string; decisionLogic: { $type: string; text?: string } } }[] = [];
    constructor(public options: { container: HTMLElement }) {
      dmn.instances.push(this);
    }
    async importXML(xml: string) {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.querySelector('parsererror')) throw new Error('bad xml');
      this.views = [...doc.getElementsByTagNameNS('*', 'decision')].map((d) => ({
        type: d.getElementsByTagNameNS('*', 'decisionTable').length > 0 ? 'decisionTable' : 'literalExpression',
        element: {
          id: d.getAttribute('id') ?? '', name: d.getAttribute('name') ?? '',
          decisionLogic: { $type: d.getElementsByTagNameNS('*', 'decisionTable').length > 0 ? 'dmn:DecisionTable' : 'dmn:LiteralExpression', text: d.getElementsByTagNameNS('*', 'text')[0]?.textContent ?? '' },
        },
      }));
      return { warnings: [] };
    }
    getViews() {
      return this.views;
    }
    async open(view: { element: { id: string; name: string } }) {
      this.opened.push(view.element.id);
      this.options.container.innerHTML = `<div class="dmn-decision-table-container"><h3>${view.element.name}</h3></div>`;
      return { warnings: [] };
    }
    destroy() {
      this.destroyed = true;
    }
  }
  return { default: FakeViewer };
});
vi.mock('../../api/client', () => ({ api: { text: vi.fn() } }));

import { DmnDrawer } from './DmnTable';

const NS = 'xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/"';
const file = (body: string) => `<?xml version="1.0"?><definitions ${NS} id="d" name="d" namespace="x">${body}</definitions>`;
const table = (id: string, name: string) => `<decision id="${id}" name="${name}"><decisionTable id="t_${id}"><input id="i"><inputExpression id="ie"><text>x</text></inputExpression></input><output id="o" name="y"/></decisionTable></decision>`;
const literal = (id: string, name: string, text: string) => `<decision id="${id}" name="${name}"><literalExpression id="l_${id}"><text>${text}</text></literalExpression></decision>`;

beforeEach(() => {
  dmn.instances.length = 0;
});
afterEach(() => vi.clearAllMocks());

const open = (props: Partial<Parameters<typeof DmnDrawer>[0]> = {}) =>
  render(<DmnDrawer slug="loan" path="resources/r.dmn" mode="table" onClose={() => undefined} {...props} />);

describe('DmnDrawer', () => {
  it('shows a skeleton while the file loads, then the decision table the file holds', async () => {
    vi.mocked(api.text).mockResolvedValue(file(table('ticket-priority', 'Ticket priority')));
    open();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Ticket priority' })).toBeInTheDocument();
    expect(api.text).toHaveBeenCalledWith('loan', 'resources/r.dmn');
    expect(screen.getByRole('dialog', { name: 'Show table' })).toBeInTheDocument();
  });

  it('opens the decision the card is about when the file holds several, by id or by name', async () => {
    vi.mocked(api.text).mockResolvedValue(file(table('first', 'First one') + table('second', 'Second one')));
    const { unmount } = open({ decision: 'second' });
    expect(await screen.findByRole('heading', { name: 'Second one' })).toBeInTheDocument();
    expect(dmn.instances[0].opened).toEqual(['second']);
    unmount();
    open({ decision: 'First one' });
    expect(await screen.findByRole('heading', { name: 'First one' })).toBeInTheDocument();
  });

  it('opens the first decision when none is named or the name matches nothing', async () => {
    vi.mocked(api.text).mockResolvedValue(file(table('first', 'First one') + table('second', 'Second one')));
    open({ decision: 'unknown' });
    expect(await screen.findByRole('heading', { name: 'First one' })).toBeInTheDocument();
  });

  it('shows whatever names the file carries: nothing is fixed in the component', async () => {
    vi.mocked(api.text).mockResolvedValueOnce(file(table('a', 'Loan eligibility'))).mockResolvedValueOnce(file(table('b', 'Shipping fee')));
    const { unmount } = open();
    expect(await screen.findByRole('heading', { name: 'Loan eligibility' })).toBeInTheDocument();
    unmount();
    open();
    expect(await screen.findByRole('heading', { name: 'Shipping fee' })).toBeInTheDocument();
    expect(screen.queryByText('Loan eligibility')).toBeNull();
  });

  it('destroys the viewer when it goes away', async () => {
    vi.mocked(api.text).mockResolvedValue(file(table('a', 'Alpha')));
    const { unmount } = open();
    await screen.findByRole('heading', { name: 'Alpha' });
    expect(dmn.instances[0].destroyed).toBe(false);
    unmount();
    expect(dmn.instances[0].destroyed).toBe(true);
  });

  it('says in one sentence that the table could not be shown when the XML cannot be read', async () => {
    vi.mocked(api.text).mockResolvedValue('<definitions><oops');
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('This decision table could not be shown.');
  });

  it('says so when the file has no decision to show', async () => {
    vi.mocked(api.text).mockResolvedValue(file(''));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('This decision table could not be shown.');
  });

  it('says the file could not be loaded when the project does not have it', async () => {
    vi.mocked(api.text).mockRejectedValue(new Error('That document is not available yet.'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('That document is not available yet.');
  });

  it('shows a decision that is not a table as readable text under Show decision', async () => {
    vi.mocked(api.text).mockResolvedValue(file(literal('fee', 'Delivery fee', 'if weight &gt; 10 then 12 else 5')));
    open({ mode: 'expression', decision: 'fee' });
    expect(await screen.findByRole('dialog', { name: 'Show decision' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Delivery fee' })).toBeInTheDocument();
    expect(screen.getByText('if weight > 10 then 12 else 5')).toBeInTheDocument();
    expect(dmn.instances.length === 0 || dmn.instances.every((i) => i.opened.length === 0)).toBe(true);
  });

  it('closes on Escape, and the close button has focus first', async () => {
    vi.mocked(api.text).mockResolvedValue(file(table('a', 'Alpha')));
    const onClose = vi.fn();
    open({ onClose });
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
  });
});
