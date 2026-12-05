// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeActionResult, RuntimeInfo } from '../../../../shared/types';

const api = vi.hoisted(() => ({ runtime: vi.fn(), runtimeAction: vi.fn(), live: vi.fn() }));
vi.mock('../../api/client', () => ({
  api,
  ApiError: class ApiError extends Error {},
}));

import { RuntimeControl } from './RuntimeControl';

const STOPPED: RuntimeInfo = {
  available: true, family: 'c7', label: 'Camunda 7 Run', port: 8080, running: false, runningVersion: null, url: null, wanted: '7.24.0', installedVersions: ['7.24.0', '7.23.0'], install: '7.24.0',
  problem: null, runningMismatch: false, otherRunning: null, message: 'Camunda 7 Run is not running.',
};
const RUNNING: RuntimeInfo = { ...STOPPED, running: true, runningVersion: '7.24.0', url: 'http://localhost:8080/camunda/app/', message: 'Camunda 7 Run 7.24.0 is running.' };
const result = (over: Partial<RuntimeActionResult> = {}): RuntimeActionResult => ({ family: 'c7', action: 'start', version: '7.24.0', ready: true, stopped: [], stoppedOther: null, clock: {}, url: 'http://localhost:8080/camunda/app/', message: 'Camunda 7 Run 7.24.0 is running at http://localhost:8080/camunda/app/.', ...over });

beforeEach(() => {
  api.runtime.mockReset();
  api.runtimeAction.mockReset();
});

describe('RuntimeControl', () => {
  it('names the runtime of the project and its state in words, with Start the only action open when it is stopped', async () => {
    api.runtime.mockResolvedValue(STOPPED);
    render(<RuntimeControl slug="shop" />);
    expect(await screen.findByRole('heading', { name: 'Camunda 7 Run on this computer' })).toBeInTheDocument();
    expect(screen.getByText('Not running')).toBeInTheDocument();
    expect(screen.getByText('This project needs Camunda 7 Run 7.24.0. Installed: 7.24.0, 7.23.0.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeEnabled();
  });

  it('shows the version and the address when it runs, and opens Stop and Restart', async () => {
    api.runtime.mockResolvedValue(RUNNING);
    render(<RuntimeControl slug="shop" />);
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Version 7.24.0')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'http://localhost:8080/camunda/app/' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('says plainly when the installed version is not the one the project needs, and cannot be started', async () => {
    api.runtime.mockResolvedValue({ ...STOPPED, install: null, installedVersions: ['7.23.0'], problem: 'Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0. Install Camunda 7 Run 7.24.0 to run this project.' });
    render(<RuntimeControl slug="shop" />);
    expect(await screen.findByText(/Camunda 7 Run 7\.23\.0 is installed, but this project needs 7\.24\.0/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeDisabled();
  });

  it('says when the running version is not the one the project needs, and offers a restart', async () => {
    api.runtime.mockResolvedValue({ ...RUNNING, runningVersion: '7.23.0', runningMismatch: true });
    render(<RuntimeControl slug="shop" />);
    expect(await screen.findByText('Camunda 7 Run 7.23.0 is running, but this project needs 7.24.0. Restart it to run the right version.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeEnabled();
  });

  it('warns that starting stops the other runtime when it holds the port', async () => {
    api.runtime.mockResolvedValue({ ...STOPPED, otherRunning: { family: 'c8', label: 'Camunda 8 Run', version: '8.9.19' } });
    render(<RuntimeControl slug="shop" />);
    expect(await screen.findByText('Camunda 8 Run 8.9.19 is using port 8080. Starting Camunda 7 Run stops it first, because both use the same port.')).toBeInTheDocument();
  });

  it('disables every button while an action runs, says what it is doing, then reports the result in words', async () => {
    api.runtime.mockResolvedValue(STOPPED);
    let finish: (r: RuntimeActionResult) => void = () => undefined;
    api.runtimeAction.mockReturnValue(new Promise<RuntimeActionResult>((resolve) => (finish = resolve)));
    render(<RuntimeControl slug="shop" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(api.runtimeAction).toHaveBeenCalledWith('shop', 'start');
    for (const name of ['Start', 'Stop', 'Restart']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Starting Camunda 7 Run.');
    api.runtime.mockResolvedValue(RUNNING);
    finish(result({ stoppedOther: { family: 'c8', label: 'Camunda 8 Run', version: '8.9.19', stopped: [] }, message: 'Camunda 8 Run 8.9.19 was running and was stopped first, because Camunda 7 Run uses the same port (8080) and only one runs at a time. Camunda 7 Run 7.24.0 is running at http://localhost:8080/camunda/app/.' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('was stopped first'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled());
  });

  it('runs Stop and Restart', async () => {
    api.runtime.mockResolvedValue(RUNNING);
    api.runtimeAction.mockResolvedValue(result({ action: 'stop', ready: false, url: null, message: 'Camunda 7 Run 7.24.0 was stopped.' }));
    render(<RuntimeControl slug="shop" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(api.runtimeAction).toHaveBeenLastCalledWith('shop', 'stop');
    expect(await screen.findByText('Camunda 7 Run 7.24.0 was stopped.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(api.runtimeAction).toHaveBeenLastCalledWith('shop', 'restart');
  });

  it('shows a refusal of Studio in its own plain words', async () => {
    const { ApiError } = await import('../../api/client');
    api.runtime.mockResolvedValue(STOPPED);
    api.runtimeAction.mockRejectedValue(new ApiError('Port 8080 is used by another program that is not Camunda 7 Run. Studio will not stop it.'));
    render(<RuntimeControl slug="shop" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/Port 8080 is used by another program/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
  });

  it('shows nothing for an engine that needs no runtime, and nothing when Studio cannot say', async () => {
    api.runtime.mockResolvedValue({ available: false });
    const { container, rerender } = render(<RuntimeControl slug="flows" />);
    await waitFor(() => expect(api.runtime).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    api.runtime.mockRejectedValue(new Error('down'));
    rerender(<RuntimeControl slug="other" />);
    await waitFor(() => expect(api.runtime).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('asks again on its own while the tab is in view', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.runtime.mockResolvedValue(STOPPED);
    render(<RuntimeControl slug="shop" intervalMs={1000} />);
    await screen.findByText('Not running');
    api.runtime.mockResolvedValue(RUNNING);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await screen.findByText('Running')).toBeInTheDocument();
    vi.useRealTimers();
  });
});
