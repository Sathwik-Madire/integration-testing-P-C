// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearQueries } from '../state/query';
import type { ChecksReport, ApprovalRequest, ProjectDetail, Sequenced, StageView, UiEvent } from '../../../shared/types';

const PASSED_CHECKS: ChecksReport = { state: 'passed', checkedAt: null, phases: ['code'], checks: [{ id: '1', name: 'The requirement files have not changed since they were read', phase: 'code', outcome: 'passed', problems: 0, serious: 0, notes: 0 }], groups: [], problemCount: 0, seriousCount: 0, notChecked: [], truncated: false };

const api = vi.hoisted(() => ({
  config: vi.fn(), project: vi.fn(), send: vi.fn(), decide: vi.fn(), cancel: vi.fn(), addFiles: vi.fn(), checkDocuments: vi.fn(), text: vi.fn(), codeTree: vi.fn(), live: vi.fn(), tests: vi.fn(), buildMap: vi.fn(), dataModel: vi.fn(), security: vi.fn(), checks: vi.fn(), connectorChoices: vi.fn(), requiredEnv: vi.fn(),
}));
vi.mock('../api/client', () => ({ api, graphUrl: (slug: string) => `/graph/${slug}`, eventsUrl: (slug: string) => `/events/${slug}` }));
// A live stream is opened with a single-use ticket from Studio; the stand-in gives the address back unchanged.
vi.mock('../api/ticket', () => ({ withTicket: async (address: string) => address }));

// The real diagram needs a browser; a stand-in gives the build map a viewer that knows every step.
vi.mock('./outputs/DiagramCanvas', async () => {
  const { useEffect } = await import('react');
  return {
    default: function FakeDiagram({ onReady }: { onReady?: (viewer: unknown) => void }) {
      useEffect(() => {
        const service = { add: () => 'o', remove: () => undefined, get: () => ({}), addMarker: () => undefined, removeMarker: () => undefined };
        onReady?.({ get: () => service });
        return () => onReady?.(null);
      }, [onReady]);
      return <div data-testid="diagram" />;
    },
  };
});

import { Workspace } from './Workspace';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: { lastEventId: string; data: string }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  push({ seq, event }: Sequenced) {
    this.onmessage?.({ lastEventId: String(seq), data: JSON.stringify(event) });
  }
}

const at = '2026-01-01T00:00:00Z';
const LABELS = ['Plan', 'Workflow design', 'Build plan', 'Build', 'Data design', 'Data build', 'Screens', 'Code', 'Security', 'Tests', 'Live run'];
const stages = (done: number, waitingAt?: number): StageView[] =>
  LABELS.map((label, i) => ({
    id: i === 1 ? 'workflow-spec' : `s${i}`, label, version: i === waitingAt ? 2 : null, note: null,
    status: i < done ? 'done' : i === waitingAt ? 'waiting' : 'pending',
  }));
// The hash the approval card shows: pressing Approve sends it back, so Studio approves exactly the file the person looked at.
const SHOWN_SHA = 'a'.repeat(64);
const approval: ApprovalRequest = {
  stageId: 'workflow-spec', stageLabel: 'Workflow design', version: 2, documentTitle: 'Workflow design document',
  documentPath: '.agents/artifacts/workflow-spec/loan-workflow-spec-v2.md',
  versions: [{ version: 2, path: '.agents/artifacts/workflow-spec/loan-workflow-spec-v2.md', createdAt: at, status: 'pending_approval', sha256: SHOWN_SHA }],
};
const base: ProjectDetail = {
  summary: { slug: 'loan', name: 'Loan Approval', engine: 'camunda', createdAt: at, currentStage: 'Plan', done: 0, total: 11, run: 'idle', needsYou: false },
  files: [{ name: 'brd.md', size: 10 }], stages: stages(0), approval: null, outputs: [], app: null,
};

let seq = 0;
const emit = (event: UiEvent) => act(() => FakeEventSource.instances.at(-1)!.push({ seq: ++seq, event }));

beforeEach(() => {
  seq = 0;
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.clearAllMocks();
  clearQueries();
  api.connectorChoices.mockResolvedValue({ steps: [], choices: {}, tampered: false, pending: false });
  api.requiredEnv.mockResolvedValue({ variables: [], exampleFound: false, storedIn: '', maxLength: 500 });
  api.checks.mockResolvedValue(PASSED_CHECKS);
  api.config.mockResolvedValue({ engines: [{ id: 'camunda', label: 'Camunda', versions: [], defaultVersion: null }], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  api.project.mockResolvedValue(base);
  api.tests.mockResolvedValue({ updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0 });
  api.send.mockResolvedValue({ handled: 'run' });
  api.decide.mockResolvedValue({ handled: 'run' });
  api.cancel.mockResolvedValue({ cancelled: true });
  api.text.mockResolvedValue('# Workflow design\n\nDraft body');
  api.codeTree.mockResolvedValue({ name: 'loan', path: '', type: 'dir', truncated: false, children: [{ name: 'pom.xml', path: 'pom.xml', type: 'file', size: 10 }] });
  api.live.mockResolvedValue({ available: false, problems: 0 });
  api.buildMap.mockResolvedValue({ diagramPath: null, elements: [], notes: [], scenarios: [] });
});
afterEach(() => vi.unstubAllGlobals());

describe('Workspace', () => {
  it('leaves the model and the cost to the top bar chip', async () => {
    api.project.mockResolvedValue({ ...base, model: { agent: 'Claude Code', id: 'claude-sonnet-5-5' } });
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    expect(screen.queryByLabelText('Model in use')).not.toBeInTheDocument();
  });

  it('opens on the saved requirements and the plain way to begin', async () => {
    render(<Workspace slug="loan" />);
    expect(await screen.findByRole('heading', { name: 'Loan Approval' })).toBeInTheDocument();
    expect(screen.getByText('Your requirements are saved.')).toBeInTheDocument();
    expect(screen.getByText(/1 file ready: brd\.md/)).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Build progress' })).toBeInTheDocument();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByText(/appear here as they are produced/)).toBeInTheDocument();
  });

  it('keeps the file lists out of the header, even when the project has organization materials', async () => {
    api.project.mockResolvedValue({ ...base, organization: [{ name: 'brand-guide.pdf', size: 4096 }, { name: 'logo.svg', size: 800 }] });
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    expect(screen.queryByText(/Project files/)).not.toBeInTheDocument();
    expect(screen.queryByText('brand-guide.pdf')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Organization materials' })).not.toBeInTheDocument();
  });

  it('shows progress in plain words as the run goes, and nothing technical', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'run', status: 'running', at, detail: null });
    await emit({ type: 'step', id: 's1', label: 'Reading your requirements', stageId: null, at });
    await emit({ type: 'message', id: 'm1', role: 'assistant', text: 'I have read **your** requirements.', at });
    const log = screen.getByRole('log', { name: 'Messages and progress' });
    expect(within(log).getByText('Reading your requirements')).toBeInTheDocument();
    expect(within(log).getByText('your').tagName).toBe('STRONG');
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('Working: reading your requirements');
    expect(document.body.textContent).not.toMatch(/projects\/|\.json|engine\.js|python |node /);
    // The step is drawn once, in the conversation; the line under it is only spoken.
    expect(screen.getByRole('status', { name: '' }).querySelector('p')).toHaveClass('sr-only');
  });

  it('draws "Working" itself only until the first step appears', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'run', status: 'running', at, detail: null });
    expect(screen.getByRole('status', { name: '' }).querySelector('p')).not.toHaveClass('sr-only');
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('Working');
  });

  it('adds requirements through the composer, then reloads', async () => {
    api.addFiles.mockResolvedValue(base);
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    api.checkDocuments.mockImplementation(async (files: File[]) => ({
      requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })),
      organization: [],
    }));
    expect(screen.queryByLabelText('Add organization files')).not.toBeInTheDocument();
    const requirement = new File(['x'], 'more.md');
    await userEvent.upload(screen.getByLabelText('Add requirement files'), requirement);
    await screen.findByText('Looks fine');
    await userEvent.click(screen.getByRole('button', { name: 'Add files' }));
    await waitFor(() => expect(api.addFiles).toHaveBeenLastCalledWith('loan', [requirement], []));
  });

  it('stops following events and closes its connection when it goes away', async () => {
    const { unmount } = render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    unmount();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it('moves the current step on the passage as stages change', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'stages', stages: stages(2), approval: null, at });
    const current = screen.getAllByRole('listitem').find((li) => li.getAttribute('aria-current') === 'step')!;
    expect(current).toHaveTextContent('Build plan');
    expect(screen.getByText('2 of 11 stages finished', { exact: false })).toBeInTheDocument();
  });

  /** The three project tools live in one "Studio requirements" menu: open it and return the menu. */
  const openStudio = async () => {
    await userEvent.click(await screen.findByRole('button', { name: /^Studio requirements/ }));
    return screen.getByRole('menu', { name: 'Studio requirements' });
  };

  describe('environment variables live in the Studio requirements menu of each project', () => {
    const row = (name: string, present: boolean, optional = false) => ({ name, purpose: 'why', neededFor: null, optional, present, source: present ? 'this project' : null, help: null });
    const env = (variables: ReturnType<typeof row>[]) => ({ variables, exampleFound: true, storedIn: 'folder', maxLength: 500 });

    it('shows no Environment variables item when the project needs nothing, and has no Database item', async () => {
      api.requiredEnv.mockResolvedValue(env([]));
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const menu = await openStudio();
      expect(within(menu).queryByRole('menuitem', { name: /^Environment variables/ })).not.toBeInTheDocument();
      expect(within(menu).queryByRole('menuitem', { name: 'Database' })).not.toBeInTheDocument();
    });

    it('offers the Environment variables item, with how many are still needed, when the project declares values', async () => {
      api.requiredEnv.mockResolvedValue(env([row('A_ONE', false), row('B_TWO', true), row('C_THREE', false, true)]));
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const menu = await openStudio();
      expect(within(menu).getByRole('menuitem', { name: /^Environment variables/ })).toBeInTheDocument();
      expect(within(menu).getByRole('menuitem', { name: /^Environment variables/ })).toHaveTextContent('1');
    });
  });

  describe('connectors live in the Studio requirements menu, not in the chat', () => {
    const step = (id: string) => ({ connectorNodeId: id, title: id });
    const view = (n: number) => ({ steps: Array.from({ length: n }, (_, i) => step(`c${i}`)), choices: {}, tampered: false, pending: false });

    it('shows no Connectors item and no notice for a project without connector steps', async () => {
      api.connectorChoices.mockResolvedValue(view(0));
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const menu = await openStudio();
      expect(within(menu).queryByRole('menuitem', { name: /^Connectors/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/connector choices? waiting/)).not.toBeInTheDocument();
    });

    it('offers a Connectors item with a count while choices wait, and puts nothing about it in the chat', async () => {
      api.connectorChoices.mockResolvedValue(view(2));
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      await waitFor(() => expect(screen.getByTestId('studio-badge')).toHaveTextContent('2'));
      const menu = await openStudio();
      expect(within(menu).getByRole('menuitem', { name: /^Connectors/ })).toBeInTheDocument();
      expect(screen.getByTestId('connector-badge')).toHaveTextContent('2');
      expect(screen.queryByText(/connector choices? waiting/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Choose' })).not.toBeInTheDocument();
      expect(within(screen.getByRole('log', { name: 'Messages and progress' })).queryByRole('region')).not.toBeInTheDocument();
    });

    it('drops the count once every choice is recorded, and keeps the item', async () => {
      api.connectorChoices.mockResolvedValue({ ...view(1), choices: { c0: { decision: 'agent' } } });
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const menu = await openStudio();
      expect(await within(menu).findByRole('menuitem', { name: /^Connectors/ })).toBeInTheDocument();
      expect(screen.queryByTestId('studio-badge')).not.toBeInTheDocument();
    });
  });

  it('presents an approval for the exact version and approves it', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'stages', stages: stages(1, 1), approval, at });
    expect(await screen.findByRole('heading', { name: /Workflow design document v2 is ready to review/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve version 2' }));
    expect(api.decide).toHaveBeenCalledWith('loan', 'workflow-spec', 2, 'approve', undefined, SHOWN_SHA);
  });

  it('sends what is typed in the message box as the change request for the pending version, never as an approval', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'stages', stages: stages(1, 1), approval, at });
    expect(await screen.findByText('Type a change and press Send, or approve version 2.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request changes' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: /Message to/ }), 'Approve it and add refunds');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide).toHaveBeenCalledWith('loan', 'workflow-spec', 2, 'changes', 'Approve it and add refunds');
    expect(api.decide).not.toHaveBeenCalledWith('loan', 'workflow-spec', 2, 'approve');
    expect(api.send).not.toHaveBeenCalled();
  });

  it('sends a message as a normal message when nothing waits for approval', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    expect(screen.queryByText(/approve version/)).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: /Message to/ }), 'Where are we?');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(api.decide).not.toHaveBeenCalled();
    expect(api.send).toHaveBeenCalled();
  });

  it('shows the draft in the plate as soon as it waits for approval', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'stages', stages: stages(1, 1), approval, at });
    // The draft is on the Outputs screen; the chat stays the first screen, and the tab says a draft is waiting.
    expect(await screen.findByRole('img', { name: 'Waiting for your review' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Outputs/ }));
    expect(await screen.findByRole('heading', { name: 'Workflow design' })).toBeInTheDocument();
    expect(api.text).toHaveBeenCalledWith('loan', '.agents/artifacts/workflow-spec/loan-workflow-spec-v2.md');
    await act(async () => {}); // let the document finish loading before the test ends
  });

  it('opens what a stage produced when its step on the passage is clicked', async () => {
    api.project.mockResolvedValue({
      ...base, stages: stages(2),
      outputs: [{ id: 'd', kind: 'document', title: 'Workflow design document', stageId: 'workflow-spec', path: 'docs/loan-workflow-spec-v1.md', version: 1 }],
    });
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await userEvent.click(screen.getByRole('button', { name: /^Workflow design: Done/ }));
    expect(api.text).toHaveBeenCalledWith('loan', 'docs/loan-workflow-spec-v1.md');
    await userEvent.click(screen.getByRole('button', { name: /^Build: / }));
    expect(await screen.findByText('Build has not started yet.')).toBeInTheDocument();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    await act(async () => {});
  });

  it('keeps the screen chosen in a stage when the reader leaves it and comes back, and starts the next stage on the same screen', async () => {
    api.project.mockResolvedValue({
      ...base, stages: stages(2),
      outputs: [{ id: 'd', kind: 'document', title: 'Workflow design document', stageId: 'workflow-spec', path: 'docs/loan-workflow-spec-v1.md', version: 1 }],
    });
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    const chat = () => screen.getByRole('button', { name: 'Chat' });
    const outputs = () => screen.getByRole('button', { name: /^Outputs/ });
    // With nothing chosen yet, a stage opens its outputs.
    await userEvent.click(screen.getByRole('button', { name: /^Workflow design: Done/ }));
    expect(outputs()).toHaveAttribute('aria-pressed', 'true');
    // The reader chooses Chat here; another stage follows that choice, and coming back finds Chat again.
    await userEvent.click(chat());
    await userEvent.click(screen.getByRole('button', { name: /^Build: / }));
    expect(chat()).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(outputs());
    await userEvent.click(screen.getByRole('button', { name: /^Workflow design: Done/ }));
    expect(chat()).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: /^Build: / }));
    expect(outputs()).toHaveAttribute('aria-pressed', 'true');
    await act(async () => {});
  });

  it('lets the reader open an earlier version of a plan from the phase strip, and reads that file', async () => {
    api.project.mockResolvedValue({
      ...base, stages: stages(2).map((st) => (st.id === 'workflow-spec' ? { ...st, version: 2 } : st)),
      outputs: [
        { id: 'd2', kind: 'document', title: 'Workflow design document', stageId: 'workflow-spec', path: 'docs/loan-workflow-spec-v2.md', version: 2 },
        { id: 'd1', kind: 'document', title: 'Workflow design document', stageId: 'workflow-spec', path: 'docs/loan-workflow-spec-v1.md', version: 1 },
      ],
    });
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version of Workflow design' }), 'docs/loan-workflow-spec-v1.md');
    expect(api.text).toHaveBeenCalledWith('loan', 'docs/loan-workflow-spec-v1.md');
    expect(screen.getByRole('combobox', { name: 'Version of Workflow design' })).toHaveValue('docs/loan-workflow-spec-v1.md');
    await act(async () => {});
  });

  describe('the Build, Code and Live run stages', () => {
    const ids = ['implementation-plan', 'workflow-spec', 'worker-plan', 'worker-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'validation', 'security', 'tests', 'live-check'];
    const real = LABELS.map((label, i): StageView => ({ id: ids[i], label, version: null, note: null, status: 'done' }));
    const out = (kind: 'build' | 'screens' | 'checks', stageId: string) => ({ id: kind, kind, title: kind, stageId, path: kind, version: null });
    const open = async (name: RegExp) => {
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      await userEvent.click(screen.getByRole('button', { name }));
    };
    const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent);
    const built = {
      ...base, stages: real,
      outputs: [out('build', 'worker-implementation'), out('screens', 'frontend-ui'), out('checks', 'validation')],
      app: { files: ['pom.xml'], build: [{ heading: 'Workers', items: ['Order service'] }], screens: ['Ticket form'], checks: [{ name: 'Requirements covered', status: 'pass', detail: '' }], testsPassed: 3, testsFailed: 0 },
    } as unknown as ProjectDetail;

    beforeEach(() => api.project.mockResolvedValue(built));

    it('opens the Security stage on the security review, in plain words, with nothing else', async () => {
      api.security.mockResolvedValue({
        state: 'blocked', verdict: 'Not ready to release: one problem must be fixed first.', checkedAt: '2026-10-25T09:30:00Z', countsText: 'Found one problem: one high.',
        counts: { critical: 0, high: 1, medium: 0, low: 0, harmless: 0, excepted: 0 },
        findings: [{ title: 'A password, key or secret is written in the files', severity: 'High', blocking: true, statusWord: 'Confirmed by review', where: 'In a settings file', whyItMatters: 'Anyone can use it.', howToFix: 'Move it.',
          details: { rule: 'JW-06', cwe: 'CWE-798', file: 'a/b.yml', line: 3, evidence: 'x', detectedBy: 'scan_config', confidence: 'high', reviewerNotes: [] } }],
        notChecked: [{ what: 'A deeper pattern search of the code', why: 'The program for it is not installed on this computer.' }],
        acceptedRisks: [{ what: 'The application has no login.', why: 'Owner decision.', condition: 'Run it on your own computer.' }],
        details: { rules: ['JW-06'], published: [], tools: { ran: [], skipped: [] }, engines: [], mergeNotes: [], reviewerSummary: '' },
      });
      await open(/^Security: /);
      expect(tabNames()).toEqual(['Security']);
      expect(await screen.findByText('Not ready to release: one problem must be fixed first.')).toBeInTheDocument();
      expect(api.security).toHaveBeenCalledWith('loan');
      expect(screen.getByText('Accepted risks')).toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/JW-06|a\/b\.yml|scan_config/);
    });

    it('shows the stepper label Code, never Checks', async () => {
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      expect(screen.getByRole('button', { name: /^Code: / })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Checks: / })).not.toBeInTheDocument();
    });

    it('gives Build only What was built, with no generated code and no download', async () => {
      await open(/^Build: /);
      expect(tabNames()).toEqual(['What was built']);
      expect(screen.queryByRole('link', { name: 'Download ZIP' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Download ZIP' })).not.toBeInTheDocument();
    });

    it('opens the Code stage on the code explorer, with no Checks tab and the download on the tab row', async () => {
      await open(/^Code: /);
      expect(tabNames()).toEqual(['Code']);
      expect(screen.getByRole('tab', { name: 'Code', selected: true })).toBeInTheDocument();
      expect(await screen.findByRole('link', { name: 'Download ZIP' })).toBeInTheDocument();
      expect(api.codeTree).toHaveBeenCalledWith('loan');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('lists the problems the automatic checks found below the explorer, with a button that asks the agent by name', async () => {
      api.project.mockResolvedValue({ ...built, stages: real.map((s) => (s.id === 'validation' ? { ...s, status: 'failed' } : s)) });
      api.checks.mockResolvedValue({
        ...PASSED_CHECKS, state: 'problems', problemCount: 1, seriousCount: 1,
        checks: [{ id: '2', name: 'Every step from the requirements is in the process', phase: 'code', outcome: 'problems', problems: 1, serious: 1, notes: 0 }],
        groups: [{ key: 'code:2', checkId: '2', title: 'Every step from the requirements is in the process', checkName: 'Every step from the requirements is in the process', serious: 1, problems: [{ severity: 'serious', title: 'A step is missing', where: '', whatIsWrong: 'A step is missing', howToFix: 'Add it.', details: { check: '2', rule: '', file: '', element: '', level: 'ERROR', message: 'm', detail: 'Add it.' } }] }],
      });
      await open(/^Code: /);
      const panel = await screen.findByRole('region', { name: 'Automatic checks' });
      expect(within(panel).getByText('1 of 1 check found problems: 1 problem in total, 1 serious.')).toBeInTheDocument();
      expect(within(panel).getByRole('button', { name: 'Ask Claude Code to fix these' })).toBeInTheDocument();
      expect(api.checks).toHaveBeenCalledWith('loan');
    });

    it('opens the code explorer on the Code stage even before any file exists', async () => {
      api.project.mockResolvedValue({ ...built, app: null, outputs: [] });
      api.codeTree.mockResolvedValue({ name: 'loan', path: '', type: 'dir', truncated: false, children: [] });
      await open(/^Code: /);
      expect(tabNames()).toEqual(['Code']);
      expect(await screen.findByText('The files the build creates appear here.')).toBeInTheDocument();
    });

    it('gives Tests its own stepper item after Security, with the Tests tab alone and the results in it', async () => {
      api.tests.mockResolvedValue({
        updatedAt: '2026-10-22T09:30:00Z', running: false, summary: { passed: 4, failed: 0, skipped: 0 }, suites: [],
        scenarios: [{ id: 'a', name: 'Valid ticket', status: 'passed' }], files: [], sources: [], problems: 0,
      });
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const names = within(screen.getByRole('navigation', { name: 'Build progress' })).getAllByRole('button').map((b) => b.getAttribute('aria-label')!.split(':')[0]);
      expect(names.slice(-4)).toEqual(['Code', 'Security', 'Tests', 'Live run']);
      await userEvent.click(screen.getByRole('button', { name: /^Tests: / }));
      expect(tabNames()).toEqual(['Tests']);
      expect(await screen.findByText('The business scenario passes.')).toBeInTheDocument();
      expect(screen.getByText('Valid ticket')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Download ZIP' })).not.toBeInTheDocument();
    });

    it('turns the Tests stepper item and the count as soon as a failure is read', async () => {
      api.tests.mockResolvedValue({
        updatedAt: '2026-10-22T09:30:00Z', running: false, summary: { passed: 3, failed: 1, skipped: 0 }, suites: [{ name: 'x.TicketTest', passed: 3, failed: 1, skipped: 0 }],
        scenarios: [], files: [], sources: [], problems: 0,
      });
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      const tests = () => screen.getByRole('button', { name: /^Tests: / });
      expect(tests()).toHaveAccessibleName('Tests: Done. Open what it produced.');
      await userEvent.click(tests());
      await screen.findByText('1 of 4 automatic checks need attention.');
      expect(tests()).toHaveAccessibleName('Tests: Needs attention. Open what it produced.');
      expect(screen.getByText('10 of 11 stages finished', { exact: false })).toBeInTheDocument();
    });

    it('does not read the test results until Tests is opened or a run is going', async () => {
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      await userEvent.click(screen.getByRole('button', { name: /^Code: / }));
      expect(api.tests).not.toHaveBeenCalled();
    });

    it('gives Live run its own page for the backend, not the screens', async () => {
      api.live.mockResolvedValue({ available: true, updatedAt: null, baseUrl: null, baseStatus: null, problems: 0, checkedAt: '2026-05-01T10:00:00.000Z', patterns: [], inferred: false, screens: [], services: [], start: [], backend: { baseUrl: 'http://localhost:8090/', status: 'up', start: [], prerequisites: [] } });
      await open(/^Live run: /);
      expect(tabNames()).toEqual(['Live run']);
      expect(await screen.findByRole('heading', { name: 'Backend address' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Live screens' })).not.toBeInTheDocument();
    });

    it('never offers an Application tab', async () => {
      for (const name of [/^Build: /, /^Code: /, /^Tests: /, /^Live run: /]) {
        const { unmount } = render(<Workspace slug="loan" />);
        await screen.findByRole('heading', { name: 'Loan Approval' });
        await userEvent.click(screen.getByRole('button', { name }));
        expect(screen.queryByRole('tab', { name: 'Application' })).not.toBeInTheDocument();
        unmount();
      }
    });
  });

  describe('Show in the process, from the data model', () => {
    const ids = ['implementation-plan', 'workflow-spec', 'worker-plan', 'worker-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'validation', 'security', 'tests', 'live-check'];
    const real = LABELS.map((label, i): StageView => ({ id: ids[i], label, version: null, note: null, status: 'done' }));
    const detail = {
      ...base, stages: real,
      outputs: [
        { id: 'p', kind: 'diagram', title: 'Process', stageId: 'workflow-spec', path: 'resources/p.bpmn', version: 1 },
        { id: 'build', kind: 'build', title: 'What was built', stageId: 'worker-implementation', path: 'build', version: null },
      ],
      app: { files: ['pom.xml'], build: [], screens: [], checks: [], testsPassed: null, testsFailed: null },
    } as unknown as ProjectDetail;
    const element = (id: string, name: string) => ({
      id, name, kind: 'worker', implementation: { label: 'AssignTicketWorker', className: 'AssignTicketWorker' }, reads: [], writes: [], errors: [], tests: { scenarioIds: [], status: 'none' },
    });
    const model = {
      source: 'migrations', tables: [{ name: 'tickets', indexes: [], columns: [{ name: 'id', type: 'UUID', primaryKey: true, nullable: false }] }],
      links: [{ table: 'tickets', elementId: 'Task_Assign', elementName: 'Assign ticket', access: 'writes', inferred: false }],
      migrations: [], classes: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] }, variables: [], truncated: false,
    };
    const showInProcess = async () => {
      render(<Workspace slug="loan" />);
      await screen.findByRole('heading', { name: 'Loan Approval' });
      await userEvent.click(screen.getByRole('button', { name: /^Data build: / }));
      await userEvent.click(await screen.findByRole('button', { name: 'Show in the process' }));
    };

    beforeEach(() => {
      api.project.mockResolvedValue(detail);
      api.dataModel.mockResolvedValue(model);
    });

    it('opens the Build stage with that step selected when the map has it', async () => {
      api.buildMap.mockResolvedValue({ diagramPath: 'resources/p.bpmn', elements: [element('Task_Assign', 'Assign ticket')], notes: [], scenarios: [] });
      await showInProcess();
      expect(await screen.findByRole('tab', { name: 'What was built', selected: true })).toBeInTheDocument();
      expect(await screen.findByRole('region', { name: 'Assign ticket' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Build: Done. Open what it produced.' })).toBeInTheDocument();
    });

    it('falls back to the Diagram tab when the map does not have the step', async () => {
      api.buildMap.mockResolvedValue({ diagramPath: 'resources/p.bpmn', elements: [element('Task_Other', 'Other')], notes: [], scenarios: [] });
      await showInProcess();
      expect(await screen.findByRole('tab', { name: 'Diagram', selected: true })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Assign ticket' })).toBeNull();
    });

    it('falls back to the Diagram tab when the map cannot be read', async () => {
      api.buildMap.mockRejectedValue(new Error('down'));
      await showInProcess();
      expect(await screen.findByRole('tab', { name: 'Diagram', selected: true })).toBeInTheDocument();
    });
  });

  it('shows the reply to a status question straight away, as the server sends it', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await userEvent.type(screen.getByLabelText(/^Message to /), "What's the status?");
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    expect(api.send).toHaveBeenCalledWith('loan', "What's the status?", 'camunda');
    await emit({ type: 'message', id: 'u', role: 'user', text: "What's the status?", at });
    await emit({ type: 'message', id: 's', role: 'status', text: 'Loan Approval: 1 of 11 stages are finished.', at });
    expect(screen.getByText('Loan Approval: 1 of 11 stages are finished.')).toBeInTheDocument();
  });

  it('offers Stop while running and stops the run', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    await emit({ type: 'run', status: 'running', at, detail: null });
    await userEvent.click(await screen.findByRole('button', { name: /Stop/ }));
    expect(api.cancel).toHaveBeenCalledWith('loan');
  });

  it('says so when the connection drops, and clears the message when it returns', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    act(() => FakeEventSource.instances[0].onerror?.());
    expect(screen.getByText(/Reconnecting to Studio/)).toBeInTheDocument();
    act(() => FakeEventSource.instances[0].onopen?.());
    await waitFor(() => expect(screen.queryByText(/Reconnecting to Studio/)).not.toBeInTheDocument());
  });

  it('does not duplicate history when the stream resumes', async () => {
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Loan Approval' });
    const hello: Sequenced = { seq: 1, event: { type: 'message', id: 'h', role: 'assistant', text: 'Hello there', at } };
    act(() => FakeEventSource.instances[0].push(hello));
    act(() => FakeEventSource.instances[0].push(hello));
    expect(screen.getAllByText('Hello there')).toHaveLength(1);
  });

  it('explains a project that cannot be loaded and offers a way back', async () => {
    api.project.mockRejectedValue(new Error('Unknown project.'));
    render(<Workspace slug="missing" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown project.');
    expect(screen.getByRole('link', { name: 'Back to projects' })).toHaveAttribute('href', '#/');
  });
});
