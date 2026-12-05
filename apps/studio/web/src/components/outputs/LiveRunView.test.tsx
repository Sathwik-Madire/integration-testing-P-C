// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveBackend, LiveInfo } from '../../../../shared/types';

const api = vi.hoisted(() => ({ live: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));

import { LiveRunView } from './LiveRunView';

const BACKEND: LiveBackend = {
  baseUrl: 'http://localhost:8090/',
  status: 'up',
  start: [{ name: 'Backend', cwd: '.', command: 'mvn -f backend/pom.xml spring-boot:run' }],
  prerequisites: [{ name: 'Camunda 8 Run 8.9.19', command: 'C:/camunda/c8run/c8run.exe start' }],
};
const info = (backend: LiveBackend | null = BACKEND, over: Partial<Extract<LiveInfo, { available: true }>> = {}): LiveInfo => ({
  available: true, updatedAt: null, baseUrl: 'http://localhost:5173/', baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:05.000Z', patterns: [], inferred: false,
  screens: [{ name: 'Ticket form', url: 'http://localhost:5173/new', status: 'up' }],
  services: [{ name: 'Operate', url: 'http://localhost:8081/', status: 'up' }],
  start: [{ name: 'Frontend', cwd: 'frontend', command: 'npm run dev' }],
  backend,
  ...over,
});

beforeEach(() => api.live.mockReset());
afterEach(() => vi.useRealTimers());

describe('LiveRunView', () => {
  it('shows the backend address as a link with its status in words', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByRole('heading', { name: 'Backend address' })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'http://localhost:8090/' });
    expect(link).toHaveAttribute('href', 'http://localhost:8090/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('Running')).toBeInTheDocument();
  });

  it('says Not running when the backend does not answer', async () => {
    api.live.mockResolvedValue(info({ ...BACKEND, status: 'down' }));
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByText('Not running')).toBeInTheDocument();
  });

  it('lists the start steps in order, the program that must run first leading, each with its folder in plain words', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByRole('heading', { name: 'To start the backend' })).toBeInTheDocument();
    const steps = within(screen.getByRole('list', { name: 'Steps to start the backend' })).getAllByRole('listitem');
    expect(steps).toHaveLength(2);
    expect(within(steps[0]).getByText('Camunda 8 Run 8.9.19')).toBeInTheDocument();
    expect(within(steps[0]).getByText('C:/camunda/c8run/c8run.exe start')).toBeInTheDocument();
    expect(within(steps[1]).getByText('Backend')).toBeInTheDocument();
    expect(within(steps[1]).getByText('In the project folder')).toBeInTheDocument();
    expect(within(steps[1]).getByText('mvn -f backend/pom.xml spring-boot:run')).toBeInTheDocument();
  });

  it('names a folder inside the project in words', async () => {
    api.live.mockResolvedValue(info({ ...BACKEND, prerequisites: [], start: [{ name: 'Worker', cwd: 'backend/worker', command: 'npm run worker' }] }));
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByText('In the backend/worker folder of the project')).toBeInTheDocument();
  });

  it('copies a command', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Copy the command for Backend' }));
    expect(writeText).toHaveBeenCalledWith('mvn -f backend/pom.xml spring-boot:run');
  });

  it('says plainly which Camunda install is missing', async () => {
    api.live.mockResolvedValue(info({ ...BACKEND, prerequisites: [], note: 'Camunda 8 Run 8.7 is not installed on this computer. Install Camunda 8 Run 8.7 to run this project.' }));
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByText(/Camunda 8 Run 8\.7 is not installed on this computer/)).toBeInTheDocument();
  });

  it('says the screens are on the Screens page, and shows no screens, other addresses or frames', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    await screen.findByRole('heading', { name: 'Backend address' });
    expect(screen.getByText('The screens are on the Screens page.')).toBeInTheDocument();
    expect(screen.queryByText('Ticket form')).toBeNull();
    expect(screen.queryByText('Operate')).toBeNull();
    expect(screen.queryByText('npm run dev')).toBeNull();
    expect(screen.queryByTitle(/preview/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'http://localhost:5173/' })).toBeNull();
  });

  it('shows no logs or process output: no log, console or output wording', async () => {
    api.live.mockResolvedValue(info());
    const { container } = render(<LiveRunView slug="shop" />);
    await screen.findByRole('heading', { name: 'Backend address' });
    expect(container.textContent).not.toMatch(/\blogs?\b|console|output|stdout|stderr/i);
  });

  it('a backend with no web address says so and still shows how to start it', async () => {
    api.live.mockResolvedValue(info({ ...BACKEND, baseUrl: null, status: null, prerequisites: [] }));
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByText('This backend has no web address. It works in the background.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('mvn -f backend/pom.xml spring-boot:run')).toBeInTheDocument();
  });

  it('says what appears later when no backend is known, and when the list could not be used', async () => {
    api.live.mockResolvedValue(info(null));
    const first = render(<LiveRunView slug="shop" />);
    expect(await screen.findByText('The backend address and how to start it appear once the backend is built.')).toBeInTheDocument();
    first.unmount();
    api.live.mockResolvedValue({ available: false, problems: 1 });
    render(<LiveRunView slug="shop" />);
    expect(await screen.findByText(/could not be used/)).toBeInTheDocument();
  });

  it('checks again on request and every ten seconds while in view', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    await screen.findByRole('heading', { name: 'Backend address' });
    expect(api.live).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(api.live).toHaveBeenCalledTimes(2));
  });

  it('re-checks on its own timer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.live.mockResolvedValue(info());
    render(<LiveRunView slug="shop" />);
    await screen.findByRole('heading', { name: 'Backend address' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_100);
    });
    expect(api.live.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('announces a change of status to a screen reader', async () => {
    api.live.mockResolvedValueOnce(info());
    render(<LiveRunView slug="shop" />);
    await screen.findByText('Running');
    api.live.mockResolvedValue(info({ ...BACKEND, status: 'down' }));
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('The backend is not running.'));
  });
});
