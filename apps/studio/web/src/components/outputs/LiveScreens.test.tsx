// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveInfo } from '../../../../shared/types';

const api = vi.hoisted(() => ({ live: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));

import { LiveScreens } from './LiveScreens';

const BASE = 'http://localhost:5173/';
const info = (over: Partial<Extract<LiveInfo, { available: true }>> = {}): LiveInfo => ({
  available: true, updatedAt: '2026-05-01T10:00:00.000Z', baseUrl: BASE, baseStatus: 'up', problems: 0, checkedAt: '2026-05-01T10:00:05.000Z', patterns: [], inferred: false,
  screens: [
    { name: 'Ticket form', url: `${BASE}tickets/new`, description: 'Raise a ticket', status: 'up' },
    { name: 'Ticket status', url: `${BASE}tickets/status`, status: 'down' },
  ],
  services: [{ name: 'Backend health', url: 'http://localhost:8080/health', status: 'up' }],
  start: [{ name: 'Backend', cwd: 'backend', command: 'mvn quarkus:dev' }], backend: null,
  ...over,
});

beforeEach(() => {
  api.live.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('LiveScreens', () => {
  it('says the addresses appear once the screens are running, when nothing has been written yet', async () => {
    api.live.mockResolvedValue({ available: false, problems: 0 });
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByText('The addresses appear once the screens are running.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says so when the list the build wrote could not be used', async () => {
    api.live.mockResolvedValue({ available: false, problems: 1 });
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByText(/could not be used/)).toBeInTheDocument();
  });

  it('shows the base address as a link, then each screen with its address, an Open link and a status in words', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    const base = await screen.findByRole('link', { name: BASE });
    expect(base).toHaveAttribute('href', BASE);
    expect(base).toHaveAttribute('target', '_blank');
    expect(base).toHaveAttribute('rel', 'noopener noreferrer');

    const rows = within(screen.getByRole('list', { name: 'Screens' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const form = within(rows[0]);
    expect(form.getByText('Ticket form')).toBeInTheDocument();
    expect(form.getByText('Raise a ticket')).toBeInTheDocument();
    expect(form.getByText(`${BASE}tickets/new`)).toBeInTheDocument();
    const open = form.getByRole('link', { name: 'Open Ticket form in a new tab' });
    expect(open).toHaveAttribute('href', `${BASE}tickets/new`);
    expect(open).toHaveAttribute('target', '_blank');
    expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    expect(form.getByText('Running')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Not running right now')).toBeInTheDocument();
  });

  it('lists the other addresses under a quieter heading', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByRole('heading', { name: 'Other addresses' })).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Other addresses' });
    expect(within(list).getByText('Backend health')).toBeInTheDocument();
    expect(within(list).getByText('http://localhost:8080/health')).toBeInTheDocument();
  });

  it('offers the start commands as text when something is not running, and never runs them', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByText('mvn quarkus:dev')).toBeInTheDocument();
    expect(screen.getByText(/Studio does not run these/)).toBeInTheDocument();
    expect(screen.getByText('backend')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(run|start)/i })).toBeNull();
  });

  it('leaves the start commands out when everything is running', async () => {
    api.live.mockResolvedValue(info({ screens: [{ name: 'Home', url: BASE, status: 'up' }] }));
    render(<LiveScreens slug="shop" />);
    await screen.findByText('Home');
    expect(screen.queryByText('mvn quarkus:dev')).toBeNull();
  });

  it('copies an address and says it did', async () => {
    api.live.mockResolvedValue(info());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<LiveScreens slug="shop" />);
    const button = await screen.findByRole('button', { name: 'Copy address of Ticket form' });
    await userEvent.click(button);
    expect(writeText).toHaveBeenCalledWith(`${BASE}tickets/new`);
    expect(await screen.findByRole('button', { name: 'Address of Ticket form copied' })).toBeInTheDocument();
  });

  it('copies a start command', async () => {
    api.live.mockResolvedValue(info());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<LiveScreens slug="shop" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Copy the command to start Backend' }));
    expect(writeText).toHaveBeenCalledWith('mvn quarkus:dev');
  });

  it('checks again when asked', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    await screen.findByText('Ticket form');
    expect(api.live).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(api.live).toHaveBeenCalledTimes(2));
  });

  it('checks again by itself every ten seconds while the tab is in view, and not while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.live).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.live).toHaveBeenCalledTimes(2);

    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.live).toHaveBeenCalledTimes(2);

    state.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api.live).toHaveBeenCalledTimes(3);
    state.mockRestore();
  });

  it('announces a change of status to a screen reader, not the first reading', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    api.live.mockResolvedValue(info({ screens: [{ name: 'Ticket form', url: `${BASE}tickets/new`, status: 'down' }, { name: 'Ticket status', url: `${BASE}tickets/status`, status: 'up' }] }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(region).toHaveTextContent('Ticket form is not running right now.');
    expect(region).toHaveTextContent('Ticket status is running.');
  });

  it('keeps what it knew and says so when Studio cannot check', async () => {
    api.live.mockResolvedValueOnce(info());
    render(<LiveScreens slug="shop" />);
    await screen.findByText('Ticket form');
    api.live.mockRejectedValue(new Error('down'));
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Studio could not check just now. The last answer is shown.')).toBeInTheDocument();
    expect(screen.getByText('Ticket form')).toBeInTheDocument();
  });

  it('mentions entries that were left out, in plain words', async () => {
    api.live.mockResolvedValue(info({ problems: 2 }));
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByText('2 entries in the list were left out because they were not complete or not on this computer.')).toBeInTheDocument();
  });

  it('is a short list of the base address and screens when compact', async () => {
    api.live.mockResolvedValue(info());
    render(<LiveScreens slug="shop" compact />);
    await screen.findByRole('link', { name: BASE });
    expect(screen.getByText('Ticket status')).toBeInTheDocument();
    expect(screen.queryByText('Raise a ticket')).toBeNull();
    expect(screen.queryByText('Other addresses')).toBeNull();
    expect(screen.queryByText('mvn quarkus:dev')).toBeNull();
  });
});

describe('LiveScreens previews', () => {
  const screens = [
    { name: 'Ticket form', url: `${BASE}tickets/new`, status: 'up' as const, embeddable: true },
    { name: 'Ticket status', url: `${BASE}tickets/status`, status: 'up' as const, embeddable: true },
    { name: 'Admin', url: `${BASE}admin`, status: 'down' as const },
    { name: 'Reports', url: `${BASE}reports`, status: 'up' as const, embeddable: false },
  ];
  const frames = () => Array.from(document.querySelectorAll('iframe'));

  it('opens the preview of the first running screen only, and puts the others behind Show preview', async () => {
    api.live.mockResolvedValue(info({ screens }));
    render(<LiveScreens slug="shop" />);
    const frame = await screen.findByTitle('Ticket form preview');
    expect(frames()).toHaveLength(1);
    expect(frame).toHaveAttribute('src', `${BASE}tickets/new`);
    expect(screen.getByRole('button', { name: 'Show the Ticket status preview' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show the Ticket form preview' })).toBeNull();
  });

  it('frames the page with a sandbox, no referrer and lazy loading, and no more permission than it needs', async () => {
    api.live.mockResolvedValue(info({ screens }));
    render(<LiveScreens slug="shop" />);
    const frame = await screen.findByTitle('Ticket form preview');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin allow-popups');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(frame).toHaveAttribute('loading', 'lazy');
  });

  it('shows another screen on request, hides one again, and keeps the choices when checked again', async () => {
    api.live.mockResolvedValue(info({ screens }));
    render(<LiveScreens slug="shop" />);
    await screen.findByTitle('Ticket form preview');
    await userEvent.click(screen.getByRole('button', { name: 'Show the Ticket status preview' }));
    expect(frames()).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Hide the Ticket form preview' }));
    expect(screen.queryByTitle('Ticket form preview')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(api.live).toHaveBeenCalledTimes(2));
    expect(screen.queryByTitle('Ticket form preview')).toBeNull();
    expect(screen.getByTitle('Ticket status preview')).toBeInTheDocument();
  });

  it('reloads a preview by mounting a fresh frame, and switches its width', async () => {
    api.live.mockResolvedValue(info({ screens }));
    render(<LiveScreens slug="shop" />);
    const before = await screen.findByTitle('Ticket form preview');
    await userEvent.click(screen.getByRole('button', { name: 'Reload the Ticket form preview' }));
    const after = screen.getByTitle('Ticket form preview');
    expect(after).not.toBe(before);
    expect(after.parentElement).toHaveClass('w-full');
    await userEvent.click(screen.getByRole('button', { name: 'Phone' }));
    expect(screen.getByTitle('Ticket form preview').parentElement).toHaveClass('w-[390px]');
    expect(screen.getByRole('button', { name: 'Phone' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Desktop' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows no frame for an address that is down: the plain state, the start commands and a way to check again', async () => {
    api.live.mockResolvedValue(info({ screens: [screens[2]] }));
    render(<LiveScreens slug="shop" />);
    const card = (await screen.findByText('Admin')).closest('li')!;
    expect(frames()).toHaveLength(0);
    expect(within(card).getAllByText(/Not running right now/).length).toBeGreaterThan(0);
    expect(screen.getByText('mvn quarkus:dev')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Check Admin again' }));
    await waitFor(() => expect(api.live).toHaveBeenCalledTimes(2));
  });

  it('shows no frame for a page that does not allow it, says so, and still offers to open it', async () => {
    api.live.mockResolvedValue(info({ screens: [screens[3]] }));
    render(<LiveScreens slug="shop" />);
    const card = (await screen.findByText('Reports')).closest('li')!;
    expect(frames()).toHaveLength(0);
    expect(within(card).getByText('This page does not allow being shown inside another page. Open it in a new tab.')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Open Reports in a new tab' })).toHaveAttribute('target', '_blank');
    expect(within(card).queryByRole('button', { name: /preview/i })).toBeNull();
  });

  it('skips a page that cannot be framed when choosing the preview to open by itself', async () => {
    api.live.mockResolvedValue(info({ screens: [screens[3], screens[1]] }));
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByTitle('Ticket status preview')).toBeInTheDocument();
    expect(frames()).toHaveLength(1);
  });

  it('labels what was worked out from the code as expected, and shows the commands', async () => {
    api.live.mockResolvedValue(info({ inferred: true, baseStatus: 'down', screens: [{ name: 'Home', url: BASE, status: 'down' }], start: [{ name: 'Frontend', cwd: 'frontend', command: 'npm run dev' }] }));
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByText(/Expected address, worked out from the code\./)).toBeInTheDocument();
    expect(screen.getAllByText('Expected address').length).toBeGreaterThan(0);
    expect(screen.getByText('npm run dev')).toBeInTheDocument();
    expect(frames()).toHaveLength(0);
  });

  it('previews an expected address once it answers, and says it is running', async () => {
    api.live.mockResolvedValue(info({ inferred: true, screens: [{ name: 'Home', url: BASE, status: 'up', embeddable: true }] }));
    render(<LiveScreens slug="shop" />);
    expect(await screen.findByTitle('Home preview')).toHaveAttribute('src', BASE);
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0);
  });

  it('lists a route that needs an id as text, with no link and no frame', async () => {
    api.live.mockResolvedValue(info({ inferred: true, screens: [], patterns: [{ name: 'Orders', route: '/orders/:id' }] }));
    render(<LiveScreens slug="shop" />);
    const list = await screen.findByRole('list', { name: 'Screens that need an id' });
    expect(within(list).getByText('/orders/:id')).toBeInTheDocument();
    expect(within(list).getByText(/Needs an id/)).toBeInTheDocument();
    expect(within(list).queryByRole('link')).toBeNull();
  });

  it('has no previews in the compact form', async () => {
    api.live.mockResolvedValue(info({ screens }));
    render(<LiveScreens slug="shop" compact />);
    await screen.findByText('Ticket form');
    expect(frames()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
  });

  it('removes every frame when it is unmounted', async () => {
    api.live.mockResolvedValue(info({ screens }));
    const { unmount } = render(<LiveScreens slug="shop" />);
    await screen.findByTitle('Ticket form preview');
    unmount();
    expect(frames()).toHaveLength(0);
  });
});
