// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail, StageView } from '../../../shared/types';

const api = vi.hoisted(() => ({
  config: vi.fn(), project: vi.fn(), send: vi.fn(), checkDocuments: vi.fn(), text: vi.fn(), codeTree: vi.fn(), live: vi.fn(), tests: vi.fn(), buildMap: vi.fn(), security: vi.fn(),
}));
vi.mock('../api/client', () => ({ api, graphUrl: (slug: string) => `/graph/${slug}`, eventsUrl: (slug: string) => `/events/${slug}` }));
// A live stream is opened with a single-use ticket from Studio; the stand-in gives the address back unchanged.
vi.mock('../api/ticket', () => ({ withTicket: async (address: string) => address }));

import { forgetProject } from '../state/pages';
import { Workspace } from './Workspace';

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  close() {}
}

const at = '2026-01-01T00:00:00Z';
const ids = ['implementation-plan', 'workflow-spec', 'worker-plan', 'worker-implementation', 'db-design', 'db-implementation', 'frontend-ui', 'validation', 'security', 'tests', 'live-check'];
const LABELS = ['Plan', 'Workflow design', 'Build plan', 'Build', 'Data design', 'Data build', 'Screens', 'Code', 'Security', 'Tests', 'Live run'];
const done = LABELS.map((label, i): StageView => ({ id: ids[i], label, version: null, note: null, status: 'done' }));
const project = (slug: string): ProjectDetail => ({
  summary: { slug, name: `Project ${slug}`, engine: 'camunda', createdAt: at, currentStage: 'Plan', done: 11, total: 11, run: 'idle', needsYou: false },
  files: [], stages: done, approval: null, outputs: [], app: { files: ['pom.xml'], build: [], screens: [], checks: [], testsPassed: 0, testsFailed: 0 },
} as unknown as ProjectDetail);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('EventSource', FakeEventSource);
  api.config.mockResolvedValue({ engines: [{ id: 'camunda', label: 'Camunda', versions: [], defaultVersion: null }], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  api.project.mockImplementation(async (slug: string) => project(slug));
  api.tests.mockResolvedValue({ updatedAt: null, running: false, summary: { passed: 0, failed: 0, skipped: 0 }, suites: [], scenarios: [], files: [], sources: [], problems: 0 });
  api.codeTree.mockResolvedValue({ name: 'loan', path: '', type: 'dir', truncated: false, children: [{ name: 'pom.xml', path: 'pom.xml', type: 'file', size: 10 }] });
  api.live.mockResolvedValue({ available: false, problems: 0 });
  api.buildMap.mockResolvedValue({ diagramPath: null, elements: [], notes: [], scenarios: [] });
});
afterEach(() => vi.unstubAllGlobals());

describe('Workspace keeps its place', () => {
  it('opens on the stage and tab that were open when the person left, for that project only', async () => {
    const first = render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Project loan' });
    await userEvent.click(screen.getByRole('button', { name: /^Code: / }));
    expect(await screen.findByRole('tab', { name: 'Code', selected: true })).toBeInTheDocument();
    first.unmount();

    const again = render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Project loan' });
    expect(await screen.findByRole('tab', { name: 'Code', selected: true })).toBeInTheDocument();
    again.unmount();

    render(<Workspace slug="orders" />);
    await screen.findByRole('heading', { name: 'Project orders' });
    expect(screen.queryByRole('tab', { name: 'Code' })).not.toBeInTheDocument();
  });

  it('forgets the place of a deleted project', async () => {
    const first = render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Project loan' });
    await userEvent.click(screen.getByRole('button', { name: /^Code: / }));
    await screen.findByRole('tab', { name: 'Code', selected: true });
    first.unmount();
    forgetProject('loan');
    render(<Workspace slug="loan" />);
    await screen.findByRole('heading', { name: 'Project loan' });
    expect(screen.queryByRole('tab', { name: 'Code' })).not.toBeInTheDocument();
  });
});
