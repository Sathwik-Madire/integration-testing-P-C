// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail, ProjectSummary } from '../../../shared/types';

const api = vi.hoisted(() => ({
  config: vi.fn(), limits: vi.fn(), projects: vi.fn(), deleteProject: vi.fn(), suggestTitle: vi.fn(), createProject: vi.fn(), checkDocuments: vi.fn(), text: vi.fn(), live: vi.fn(), buildMap: vi.fn(), handedOverPegaGraph: vi.fn(), requirementsGraph: vi.fn(), pegaFacts: vi.fn(),
}));
vi.mock('@xyflow/react', async () => await import('../test-xyflow'));
vi.mock('../api/client', () => ({ api, graphUrl: (slug: string) => `/graph/${slug}`, eventsUrl: (slug: string) => `/events/${slug}` }));

import { FAKE_CONFIG } from '../test-engines';
import { NewProject } from './NewProject';
import { choicesFor, OutputsPlate } from './OutputsPlate';
import { BuildView } from './outputs/BuildView';
import { ScreensView } from './outputs/ScreensView';
import { ProjectsPage, statusOf } from './ProjectsPage';

const summary = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  slug: 'loan', name: 'Loan Approval', engine: 'camunda', createdAt: '2026-01-01', currentStage: 'Build plan', done: 2, total: 9, run: 'idle', needsYou: false, ...over,
});
const detail = (over: Partial<ProjectDetail> = {}): ProjectDetail => ({
  summary: summary(), files: [], stages: [], approval: null, outputs: [], app: null, ...over,
});

// jsdom has no modal dialog support, so the two methods are given the behaviour the tests rely on.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  api.buildMap.mockResolvedValue({ diagramPath: null, elements: [], notes: [], scenarios: [] });
  api.config.mockResolvedValue(FAKE_CONFIG);
  api.limits.mockResolvedValue({ extensions: ['.pdf', '.md'], maxFiles: 5, maxFileMb: 25 });
  api.checkDocuments.mockImplementation(async (files: File[], org: File[] = []) => ({
    requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
    organization: org.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
  }));
  api.text.mockResolvedValue('# Heading\n\nBody text');
  api.live.mockResolvedValue({ available: false, problems: 0 });
});

describe('ProjectsPage', () => {
  it('teaches what to do when there are no projects', async () => {
    api.projects.mockResolvedValue([]);
    render(<ProjectsPage />);
    expect(await screen.findByText('No projects yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Start with a requirements file' })).toHaveAttribute('href', '#/new');
  });

  it('lists projects as a table and puts the ones waiting on a person first', async () => {
    api.projects.mockResolvedValue([
      summary({ slug: 'a', name: 'Alpha' }),
      summary({ slug: 'b', name: 'Bravo', needsYou: true, engine: 'camunda', currentStage: 'Process design' }),
    ]);
    render(<ProjectsPage />);
    await screen.findByText('Bravo');
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Bravo');
    expect(rows[0]).toHaveTextContent('Camunda');
    expect(rows[0]).toHaveTextContent('Needs you');
    expect(rows[1]).toHaveTextContent('Alpha');
    expect(screen.getByRole('link', { name: 'Bravo' })).toHaveAttribute('href', '#/p/b');
  });

  describe('deleting a project', () => {
    const open = async () => {
      api.projects.mockResolvedValue([summary({ slug: 'a', name: 'Alpha' }), summary({ slug: 'b', name: 'Bravo' })]);
      render(<ProjectsPage />);
      await userEvent.click(await screen.findByRole('button', { name: 'Delete Alpha' }));
    };

    it('asks first, naming the project, and deletes nothing until the person chooses', async () => {
      await open();
      expect(screen.getByRole('dialog')).toHaveTextContent('Delete Alpha permanently?');
      expect(screen.getByRole('dialog')).toHaveTextContent('No backup is kept');
      expect(screen.getByRole('dialog')).toHaveTextContent('kept in a backup folder');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.deleteProject).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('Yes deletes the project permanently, with no backup and no backup notice', async () => {
      api.deleteProject.mockResolvedValue({ deleted: true, backup: null });
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Yes, delete permanently' }));
      expect(api.deleteProject).toHaveBeenCalledWith('a', true);
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(api.projects.mock.calls.length).toBeGreaterThan(1);
      expect(screen.queryByText(/stored as a backup/)).not.toBeInTheDocument();
    });

    it('No deletes it but keeps a backup, and tells the person the metadata is stored and can be restored', async () => {
      api.deleteProject.mockResolvedValue({ deleted: true, backup: 'backups/a-20261113T100000Z' });
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'No, keep a backup' }));
      expect(api.deleteProject).toHaveBeenCalledWith('a', false);
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      const note = await screen.findByText(/stored as a backup/);
      expect(note).toHaveTextContent('Alpha was deleted');
      expect(note).toHaveTextContent('you can restore it');
      expect(note).toHaveTextContent('backups/a-20261113T100000Z');
    });

    it('stays open and says why when the project cannot be deleted', async () => {
      api.deleteProject.mockRejectedValue(new Error('Claude is still working on this project. Stop it first, then delete the project.'));
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Yes, delete permanently' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Claude is still working');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  it('says plainly when the project list cannot load', async () => {
    api.projects.mockRejectedValue(new Error('Studio is not responding. Check that it is still running, then try again.'));
    render(<ProjectsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio is not responding');
  });

  it.each([
    [{ needsYou: true }, 'Needs you'], [{ run: 'complete' as const }, 'Finished'], [{ run: 'running' as const }, 'Working'],
    [{ run: 'queued' as const }, 'Working'], [{ run: 'failed' as const }, 'Stopped early'], [{ run: 'cancelled' as const }, 'Stopped'], [{}, 'Ready'],
  ])('describes %j as %s', (over, word) => {
    expect(statusOf(summary(over)).word).toBe(word);
  });
});

describe('NewProject', () => {
  const file = (name: string, content = 'x') => new File([content], name);

  it('creates nothing until there is a file and a name', async () => {
    render(<NewProject />);
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), file('brd.pdf'));
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan Approval');
    await screen.findByText('Looks fine');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
  });

  it('reads the upload rules from the server', async () => {
    render(<NewProject />);
    expect(await screen.findByText(/PDF, MD\. Up to 5 files, 25 MB each\./)).toBeInTheDocument();
  });

  it('offers a name from the document, and never overwrites one the person typed', async () => {
    api.suggestTitle.mockResolvedValue({ title: 'Order Fulfilment' });
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), file('brd.md', '# Order Fulfilment'));
    await waitFor(() => expect(screen.getByLabelText('Project name')).toHaveValue('Order Fulfilment'));

    await userEvent.clear(screen.getByLabelText('Project name'));
    await userEvent.type(screen.getByLabelText('Project name'), 'My own name');
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), file('more.md', '# Other'));
    expect(screen.getByLabelText('Project name')).toHaveValue('My own name');
  });

  it('lists the chosen files and lets one be removed', async () => {
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), [file('a.pdf'), file('b.pdf')]);
    const list = screen.getByRole('list', { name: 'Selected files' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Remove a.pdf' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
  });

  it('lists a file from the picker even though the browser empties the input right after the change', async () => {
    render(<NewProject />);
    await screen.findByText(/Up to 5 files/);
    const input = screen.getByLabelText('Choose requirements files') as HTMLInputElement;
    const live: File[] = [file('picked.pdf')];
    Object.defineProperty(input, 'files', { configurable: true, get: () => live });
    Object.defineProperty(input, 'value', { configurable: true, get: () => '', set: () => { live.length = 0; } });
    fireEvent.change(input);
    expect(within(screen.getByRole('list', { name: 'Selected files' })).getByText('picked.pdf')).toBeInTheDocument();
  });

  it('creates the project and opens it', async () => {
    api.createProject.mockResolvedValue(detail({ summary: summary({ slug: 'loan-approval' }) }));
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), file('brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), '  Loan Approval ');
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(window.location.hash).toBe('#/p/loan-approval'));
    expect(api.createProject).toHaveBeenCalledWith('Loan Approval', [expect.objectContaining({ name: 'brd.pdf' })], [], { engine: 'camunda', engineVersion: '8.9', agentic: { enabled: false } });
  });

  it('keeps the form and explains a refusal', async () => {
    api.createProject.mockRejectedValue(new Error('A project with this name already exists. Add files to it instead.'));
    render(<NewProject />);
    await userEvent.upload(screen.getByLabelText('Choose requirements files'), file('brd.pdf'));
    await userEvent.type(screen.getByLabelText('Project name'), 'Loan');
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already exists');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
  });
});

describe('OutputsPlate', () => {
  const doc = (version: number) => ({ id: `d${version}`, kind: 'document' as const, title: 'Plan', stageId: 'implementation-plan', path: `docs/p-v${version}.md`, version });
  const setup = (d: ProjectDetail, tab: 'documents' | 'diagram' | 'graph' | 'decisions' | 'build' = 'documents') => {
    const onTab = vi.fn();
    render(<OutputsPlate slug="loan" detail={d} tab={tab} onTab={onTab} selected={null} />);
    return { onTab };
  };

  it('has a tab for every kind of output when none are hidden, and tells the selected one', () => {
    setup(detail());
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Plans and specs', 'Diagram', 'Decision tables', 'Requirements graph', 'What was built', 'Screens', 'Live run', 'Code', 'Security', 'Tests', 'Data model']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
  });

  const reqGraph = { meta: { projectName: 'Loan', sources: [] }, nodes: [{ id: 'R1', type: 'step', seq: 1, summary: 'Check the application', actors: [], sources: [] }], edges: [] };
  const graphOutput = { id: 'graph', kind: 'graph' as const, title: 'Requirements graph', stageId: null, path: 'graph', version: null };

  it('offers the requirements graph on a page of its own, with no navigation bar', async () => {
    api.handedOverPegaGraph.mockRejectedValue(new Error('none'));
    api.requirementsGraph.mockResolvedValue(reqGraph);
    setup(detail({ outputs: [graphOutput] }), 'graph');
    const link = await screen.findByRole('link', { name: /Open in a new page/ });
    expect(link).toHaveAttribute('href', '#/graph/loan');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('offers a diagram on a page of its own', () => {
    setup(detail({ outputs: [{ id: 'resources/a.bpmn', kind: 'diagram', title: 'Process diagram: A', stageId: 'bpmn', path: 'resources/a.bpmn', version: null }] }), 'diagram');
    expect(screen.getByRole('link', { name: /Open diagram in a new page/ })).toHaveAttribute('href', '#/view/loan/resources%2Fa.bpmn');
  });

  it('offers What was built on a page of its own', () => {
    setup(detail({ outputs: [{ id: 'build', kind: 'build', title: 'What was built', stageId: 'build', path: 'build', version: null }] }), 'build');
    expect(screen.getByRole('link', { name: /Open in a new page/ })).toHaveAttribute('href', '#/view/loan/build');
  });

  it('switches tabs', async () => {
    const { onTab } = setup(detail());
    await userEvent.click(screen.getByRole('tab', { name: 'Code' }));
    expect(onTab).toHaveBeenCalledWith('code');
  });

  it.each([
    ['documents', 'Plans and specs appear here.'], ['diagram', 'The process diagram appears here.'],
    ['graph', 'The requirements graph appears here.'],
  ] as const)('explains the empty %s tab', (tab, title) => {
    setup(detail(), tab);
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it('shows a document rendered as a readable page', async () => {
    setup(detail({ outputs: [doc(1)] }));
    expect(await screen.findByRole('heading', { name: 'Heading' })).toBeInTheDocument();
    expect(api.text).toHaveBeenCalledWith('loan', 'docs/p-v1.md');
  });

  it('has no document list: each phase shows only its own document', async () => {
    setup(detail({ outputs: [doc(1)] }));
    await screen.findByRole('heading', { name: 'Heading' });
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('offers the draft waiting for approval first, and says so', () => {
    const approval = { stageId: 'implementation-plan', stageLabel: 'Plan', version: 3, documentTitle: 'Plan', documentPath: '.agents/artifacts/implementation-plan/x-v3.md', versions: [] };
    const choices = choicesFor(detail({ outputs: [doc(2)], approval }), 'documents');
    expect(choices.map((c) => c.label)).toEqual(['Plan, version 3 (waiting for you)', 'Plan, version 2']);
  });

  it('does not offer the same document twice', () => {
    const approval = { stageId: 'x', stageLabel: 'Plan', version: 1, documentTitle: 'Plan', documentPath: 'docs/p-v1.md', versions: [] };
    expect(choicesFor(detail({ outputs: [doc(1)], approval }), 'documents')).toHaveLength(1);
  });

  it('draws the requirements graph itself instead of embedding a page', async () => {
    api.handedOverPegaGraph.mockRejectedValue(new Error('none'));
    api.requirementsGraph.mockResolvedValue(reqGraph);
    setup(detail({ outputs: [graphOutput] }), 'graph');
    expect(await screen.findByText('1 step')).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();
    expect(api.requirementsGraph).toHaveBeenCalledWith('loan');
  });

  it('shows the Pega graph for a project that came from Pega', async () => {
    api.pegaFacts.mockResolvedValue({ steps: [], facts: [] });
    api.handedOverPegaGraph.mockResolvedValue({ workflows: [{ id: 'w1', flow_name: 'Request flow', nodes: [{ id: 'n1', type: 'start', name: 'Begin' }], edges: [] }] });
    setup(detail({ outputs: [graphOutput] }), 'graph');
    expect(await screen.findByText('Begin')).toBeInTheDocument();
    expect(api.requirementsGraph).not.toHaveBeenCalled();
  });

  it('keeps the running screens only while the Screens tab is selected, so no frame loads behind another tab', async () => {
    api.live.mockResolvedValue({ available: true, updatedAt: null, baseUrl: 'http://localhost:5173/', baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:00.000Z', patterns: [], inferred: false, screens: [{ name: 'Home', url: 'http://localhost:5173/', status: 'up', embeddable: true }], services: [], start: [] });
    const d = detail();
    const { rerender } = render(<OutputsPlate slug="loan" detail={d} tab="screens" onTab={vi.fn()} selected={null} />);
    expect(await screen.findByTitle('Home preview')).toBeInTheDocument();
    rerender(<OutputsPlate slug="loan" detail={d} tab="build" onTab={vi.fn()} selected={null} />);
    expect(document.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('has no Application tab: the live addresses live with the screens', () => {
    setup(detail());
    expect(screen.queryByRole('tab', { name: 'Application' })).not.toBeInTheDocument();
  });

  it('says plainly when a document is not available', async () => {
    api.text.mockRejectedValue(new Error('That document is not available yet.'));
    setup(detail({ outputs: [doc(1)] }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not available yet');
  });
});

describe('ScreensView', () => {
  it('lists the screens that were built', async () => {
    render(<ScreensView slug="loan" app={{ files: ['web/'], build: [], screens: ['Review queue', 'Status badge'], checks: [], testsPassed: null, testsFailed: null }} />);
    await screen.findByText('The addresses appear once the screens are running.');
    expect(screen.getByText('2 screens and parts built')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Built screens and parts' }).querySelectorAll('li')).toHaveLength(2);
    expect(screen.getByText('Review queue')).toBeInTheDocument();
  });

  it('puts the live addresses above what was built, and asks for them by project', async () => {
    api.live.mockResolvedValue({ available: true, updatedAt: null, baseUrl: 'http://localhost:5173/', baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:00.000Z', patterns: [], inferred: false, screens: [{ name: 'Ticket form', url: 'http://localhost:5173/new', status: 'up' }], services: [], start: [] });
    render(<ScreensView slug="loan" app={{ files: ['web/'], build: [], screens: ['Ticket form'], checks: [], testsPassed: null, testsFailed: null }} />);
    expect(await screen.findByRole('heading', { name: 'Live screens' })).toBeInTheDocument();
    expect(api.live).toHaveBeenCalledWith('loan');
    expect(screen.getByText('1 screen or part built').compareDocumentPosition(screen.getByRole('heading', { name: 'Live screens' })) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('keeps the full live view the Application tab used to show in short, for the Live run stage', async () => {
    api.live.mockResolvedValue({ available: true, updatedAt: null, baseUrl: 'http://localhost:5173/', baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:00.000Z', patterns: [], inferred: false, screens: [{ name: 'Ticket form', url: 'http://localhost:5173/new', description: 'Raise one', status: 'up' }], services: [{ name: 'Health', url: 'http://localhost:8080/h', status: 'up' }], start: [] });
    render(<ScreensView slug="loan" app={{ files: ['web/'], build: [], screens: ['Ticket form'], checks: [], testsPassed: null, testsFailed: null }} />);
    expect(await screen.findByRole('link', { name: 'http://localhost:5173/' })).toBeInTheDocument();
    expect(screen.getByText('Raise one')).toBeInTheDocument();
    expect(screen.getByText('Other addresses')).toBeInTheDocument();
  });

  it('shows the quiet empty state for the live addresses before anything runs', async () => {
    render(<ScreensView slug="loan" app={{ files: ['web/'], build: [], screens: ['Ticket form'], checks: [], testsPassed: null, testsFailed: null }} />);
    expect(await screen.findByText('The addresses appear once the screens are running.')).toBeInTheDocument();
  });

  it('says the addresses appear once the screens run, when nothing was built or written yet', async () => {
    render(<ScreensView slug="loan" app={null} />);
    expect(await screen.findByText('The addresses appear once the screens are running.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Built screens and parts' })).toBeNull();
  });

  it('shows the live screens with no build summary, as the Live run stage does', async () => {
    api.live.mockResolvedValue({ available: true, updatedAt: null, baseUrl: 'http://localhost:5173/', baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:00.000Z', patterns: [], inferred: false, screens: [{ name: 'Home', url: 'http://localhost:5173/', status: 'up', embeddable: true }], services: [], start: [] });
    render(<ScreensView slug="loan" app={null} />);
    expect(await screen.findByTitle('Home preview')).toBeInTheDocument();
  });
});

describe('BuildView', () => {
  it('lists what was built under a heading for each kind', async () => {
    const build = [{ heading: 'Workflows', items: ['Order workflow'] }, { heading: 'Activities', items: ['Check stock', 'Take payment'] }];
    render(<BuildView slug="loan" app={{ files: ['src/'], build, screens: [], checks: [], testsPassed: null, testsFailed: null }} />);
    expect(await screen.findByRole('heading', { name: 'Workflows (1)' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Activities (2)' })).toBeInTheDocument();
    expect(screen.getByText('Take payment')).toBeInTheDocument();
  });

  it('says what will appear before the build exists', async () => {
    render(<BuildView slug="loan" app={null} />);
    expect(await screen.findByText('What was built appears here.')).toBeInTheDocument();
  });
});
