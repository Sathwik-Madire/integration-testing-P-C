// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PegaConversionReport, PegaItemDetail } from '../../../shared/types';
import { foldRanges, hiddenLines, matchingLines } from '../lib/xmlFold';

const api = vi.hoisted(() => ({ pegaItem: vi.fn(), pegaConversionReport: vi.fn(), pegaReport: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));

import { PegaItemPanel } from './PegaItemPanel';
import { PegaReportPanel } from './PegaReportPanel';
import { XmlViewer } from './XmlViewer';

const XML = '<?xml version="1.0"?>\n<pegaRule>\n  <pyShapes>\n    <A1>\n      <pyMOName>Maker Review</pyMOName>\n      <pyRouteTo>Workbasket</pyRouteTo>\n    </A1>\n  </pyShapes>\n</pegaRule>\n';

const item = (over: Partial<PegaItemDetail> = {}): PegaItemDetail => ({
  id: 'wf:w1', kind: 'workflow', kindLabel: 'Workflow', title: 'Maker Review', subtitle: 'Flow · CLAIM',
  english: [{ heading: 'What it is', paragraphs: ['This is the flow "Maker Review".'] }, { heading: 'Who does what', items: ['"Review" is a task for a person.'], facts: [{ label: 'Routed to', value: 'Maker@hsbc' }] }],
  xml: { text: XML, source: 'export-xml', file: 'a.xml', note: 'The rule as the Pega export holds it.', truncated: false, totalChars: XML.length },
  related: [{ id: 'step:w1|A1', label: 'Task for a person: Review', relation: 'Step' }], ...over,
});

const report: PegaConversionReport = {
  schemaVersion: 1, title: 'Conversion report: Claims', application: 'Claims', target: { engine: 'camunda', engineName: 'Camunda 8', version: '8.9', versionSelected: true, label: 'Camunda 8.9' }, generatedAt: '2026-01-01T00:00:00Z', sources: ['graph/graph_results.json'],
  counts: { workflows: 5, steps: 20, connections: 15, rulesInExport: 132, rulesModelled: 3, recordsInExport: 4025, recordsDecoded: 4015 },
  rows: [
    { id: 'rule:F', name: 'REVIEW_FLOW', kind: 'flow', kindLabel: 'Flow', className: 'CLAIM', openPoints: [] },
    { id: 'rule:D', name: 'PICKACTION', kind: 'decision_table', kindLabel: 'Decision table', className: 'DATA', openPoints: ['a reference matches 3 rules'] },
    { id: 'wf:X', name: 'LOST_FLOW', kind: 'flow', kindLabel: 'Flow', className: 'CLAIM', openPoints: [] },
  ],
  groups: [{ kind: 'flow', label: 'Flow', total: 2 }, { kind: 'decision_table', label: 'Decision table', total: 1 }],
  openQuestions: ['One rule has references that match more than one rule.'], markdownFile: 'docs/demo-pega-conversion-report.md',
};

beforeEach(() => { api.pegaItem.mockReset(); api.pegaConversionReport.mockReset(); api.pegaItem.mockResolvedValue(item()); api.pegaConversionReport.mockResolvedValue(report); });
afterEach(cleanup);

describe('xml folding and search helpers', () => {
  it('finds foldable elements, hides their inner lines, and lists matching lines', () => {
    const lines = XML.trimEnd().split('\n');
    const folds = foldRanges(lines);
    expect(folds).toEqual([{ start: 3, end: 6 }, { start: 2, end: 7 }, { start: 1, end: 8 }]);
    expect([...hiddenLines(folds, new Set([3]))]).toEqual([4, 5]);
    expect(matchingLines(lines, 'workbasket')).toEqual([5]);
    expect(matchingLines(lines, '  ')).toEqual([]);
  });
});

describe('XmlViewer', () => {
  it('shows every line numbered and coloured, folds an element and searches', async () => {
    const user = userEvent.setup();
    render(<XmlViewer text={XML} label="XML of Review" />);
    const region = screen.getByRole('region', { name: 'XML of Review' });
    expect(region.textContent).toContain('<pyRouteTo>Workbasket</pyRouteTo>');
    expect(region.querySelector('.tok-tag')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('9 lines');
    await user.click(screen.getByRole('button', { name: 'Collapse lines 4 to 7' }));
    expect(within(region).queryByText('Maker Review')).toBeNull();
    expect(region.textContent).toContain('2 lines');
    await user.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(within(region).getByText('Maker Review')).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: 'Search in the XML' }), 'workbasket');
    expect(screen.getByRole('status')).toHaveTextContent('1 of 1 lines');
    expect(region.querySelector('mark')?.textContent).toBe('Workbasket');
    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(screen.getByRole('status')).toHaveTextContent('No match');
  });
  it('copies the whole document', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<XmlViewer text={XML} label="x" />);
    await user.click(screen.getByRole('button', { name: /Copy XML/ }));
    expect(writeText).toHaveBeenCalledWith(XML);
  });
});

describe('PegaItemPanel', () => {
  it('opens on the plain-English screen, reading the item on demand, and shows the XML on its own screen', async () => {
    const user = userEvent.setup();
    render(<PegaItemPanel slug="demo" itemId="wf:w1" onClose={() => undefined} />);
    expect(screen.getByText('Reading the details…')).toBeInTheDocument();
    expect(await screen.findByText('This is the flow "Maker Review".')).toBeInTheDocument();
    expect(api.pegaItem).toHaveBeenCalledWith('demo', 'wf:w1');
    expect(screen.queryByText(/converted/i)).toBeNull();
    expect(screen.getByText('Maker@hsbc')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'In plain English', selected: true })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /XML of/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'XML' }));
    expect(screen.getByText(/From the export\./)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'XML of Maker Review' })).toBeInTheDocument();
    expect(screen.queryByText('This is the flow "Maker Review".')).toBeNull();
  });
  it('follows a related item and can go back', async () => {
    const user = userEvent.setup();
    api.pegaItem.mockImplementation(async (_s: string, id: string) => (id === 'wf:w1' ? item() : item({ id, kind: 'step', kindLabel: 'Task for a person', title: 'Review', related: [], parent: { id: 'wf:w1', label: 'Maker Review', relation: 'Workflow' } })));
    render(<PegaItemPanel slug="demo" itemId="wf:w1" onClose={() => undefined} />);
    await user.click(await screen.findByRole('button', { name: /Step: Task for a person: Review/ }));
    expect(await screen.findByRole('heading', { name: 'Review' })).toBeInTheDocument();
    expect(api.pegaItem).toHaveBeenLastCalledWith('demo', 'step:w1|A1');
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('heading', { name: 'Maker Review' })).toBeInTheDocument();
  });
  it('says plainly when there is no XML or the details cannot be read, and closes on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    api.pegaItem.mockResolvedValueOnce(item({ xml: { text: '', source: 'none', note: 'The export holds no decoded record.', truncated: false, totalChars: 0 } }));
    render(<PegaItemPanel slug="demo" itemId="wf:w1" onClose={onClose} />);
    await user.click(await screen.findByRole('tab', { name: 'XML' }));
    expect(screen.getByText('There is no XML for this item.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
    cleanup();
    api.pegaItem.mockRejectedValueOnce(new Error('x'));
    render(<PegaItemPanel slug="demo" itemId="wf:zz" onClose={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The details could not be read');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
  it('moves between the two screens with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<PegaItemPanel slug="demo" itemId="wf:w1" onClose={() => undefined} />);
    const tab = await screen.findByRole('tab', { name: 'In plain English' });
    tab.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'XML', selected: true })).toBeInTheDocument();
  });
});

describe('PegaReportPanel', () => {
  it('shows the counts, the open questions and every item, with no conversion verdict, and opens an item', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<PegaReportPanel slug="demo" version="1" onOpen={onOpen} />);
    expect(screen.getByText('Preparing the report…')).toBeInTheDocument();
    expect(await screen.findByText('What the Pega export holds')).toBeInTheDocument();
    expect(screen.getByText(/3 rules listed below/)).toBeInTheDocument();
    expect(screen.queryByText(/converted/i)).toBeNull();
    expect(screen.getByText('Open questions (1)')).toBeInTheDocument();
    expect(screen.getByText(/Unclear: a reference matches 3 rules/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open details of Decision table PICKACTION' }));
    expect(onOpen).toHaveBeenCalledWith('rule:rule:D');
    await user.click(screen.getByRole('button', { name: 'Open details of Flow LOST_FLOW' }));
    expect(onOpen).toHaveBeenLastCalledWith('wf:X');
  });
  it('filters by text, and says when nothing matches', async () => {
    const user = userEvent.setup();
    render(<PegaReportPanel slug="demo" version="1" onOpen={() => undefined} />);
    await screen.findByText('What the Pega export holds');
    await user.type(screen.getByRole('searchbox'), 'PICKACTION');
    expect(screen.getByText('1 of 3 items shown.')).toBeInTheDocument();
    expect(screen.queryByText('LOST_FLOW')).toBeNull();
    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'nothing like this');
    expect(screen.getByText('Nothing matches. Clear the filter or the search.')).toBeInTheDocument();
  });
  it('reads the service implementation report only when asked', async () => {
    const user = userEvent.setup();
    api.pegaReport.mockResolvedValue(['# Implementation report: Claims', '', '- Workflows: 5'].join('\n'));
    render(<PegaReportPanel slug="demo" version="1" onOpen={() => undefined} />);
    await screen.findByText('What the Pega export holds');
    expect(api.pegaReport).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Show the implementation report' }));
    expect(await screen.findByText('Workflows: 5')).toBeInTheDocument();
    expect(api.pegaReport).toHaveBeenCalledWith('demo');
  });
  it('says plainly when the report cannot be prepared', async () => {
    api.pegaConversionReport.mockRejectedValue(new Error('x'));
    render(<PegaReportPanel slug="demo" version="1" onOpen={() => undefined} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The report could not be read'));
  });
});
