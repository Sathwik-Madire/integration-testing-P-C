// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), project: vi.fn(async () => ({ model: null })), settings: vi.fn(async () => ({ agentId: 'codex', executablePath: 'C:/codex.exe', wsl: null, camundaVersion: null, model: 'gpt-6-luna', effort: 'high' })), cost: vi.fn(async () => ({ available: false })) }));
vi.mock('../api/client', () => ({ api }));

import { FAKE_CONFIG, FAKE_ENGINES, TEMPORAL_ONLY } from '../test-engines';
import { AccessProvider } from '../hooks/useAccess';
import { TopNav } from './TopNav';

const served = (engines: typeof FAKE_ENGINES) => api.config.mockResolvedValue({ ...FAKE_CONFIG, engines });

beforeEach(() => {
  vi.clearAllMocks();
  served(FAKE_ENGINES);
});

describe('TopNav', () => {
  it('shows the CLI and model chosen in Settings on every page, and the tokens and cost only on a project', async () => {
    const { rerender } = render(<TopNav route={{ name: 'projects' }} />);
    expect(await screen.findByRole('link', { name: /Coding agent in use: .*gpt-6-luna/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Token and cost monitoring' })).toBeNull();
    rerender(<TopNav route={{ name: 'settings' }} />);
    expect(await screen.findByRole('link', { name: /Coding agent in use/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Token and cost monitoring' })).toBeNull();
    rerender(<TopNav route={{ name: 'project', slug: 'loan' }} />);
    expect(await screen.findByRole('link', { name: 'Token and cost monitoring' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Coding agent in use/ })).toBeInTheDocument();
  });

  it('shows the Orkest AI icon beside the name and keeps the Truviq Systems logo on the right', async () => {
    const { container } = render(<TopNav route={{ name: 'projects' }} />);
    await screen.findByRole('link', { name: 'Migration' });
    const home = screen.getByRole('link', { name: 'Orkest AI Studio home' });
    expect(home.querySelector('img')).toHaveAttribute('src', '/Orkest-AI-icon.png');
    expect(screen.getByRole('img', { name: 'Truviq Systems' })).toHaveAttribute('src', '/truviq-logo.png');
    for (const img of Array.from(container.querySelectorAll('img'))) {
      expect(img.getAttribute('src')).toMatch(/^\/(Orkest-AI-icon|truviq-logo)\.png$/);
    }
  });

  it('lists Projects, New project, Migration, People and Settings in that order for an administrator when Camunda is shown', async () => {
    render(<TopNav route={{ name: 'projects' }} />);
    await screen.findByRole('link', { name: 'Migration' });
    const names = within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link').map((l) => l.textContent?.trim());
    expect(names).toEqual(['Projects', 'New project', 'Migration', 'People', 'Settings', 'Guide']);
    expect(screen.getByRole('link', { name: 'Migration' })).toHaveAttribute('href', '#/migration');
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '#/settings');
  });

  it('has no Migration link when Camunda is not shown (a Temporal-only setting)', async () => {
    served(TEMPORAL_ONLY);
    render(<TopNav route={{ name: 'projects' }} />);
    await waitFor(() => expect(api.config).toHaveBeenCalled());
    await screen.findByRole('link', { name: 'Settings' });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Migration' })).toBeNull());
    expect(within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link').map((l) => l.textContent?.trim())).toEqual(['Projects', 'New project', 'People', 'Settings', 'Guide']);
  });

  it('shows a developer no People link: it is for administrators only', async () => {
    const me = { username: 'dave', email: null, name: null, roles: ['developer' as const], expiresAt: 4_102_444_800_000 };
    render(<AccessProvider user={me} onSignOut={async () => undefined}><TopNav route={{ name: 'projects' }} /></AccessProvider>);
    await screen.findByRole('link', { name: 'Migration' });
    const names = within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link').map((l) => l.textContent?.trim());
    expect(names).toEqual(['Projects', 'New project', 'Migration', 'Settings', 'Guide']);
  });

  it('marks only the open page as current; a project counts as Projects', async () => {
    const { rerender } = render(<TopNav route={{ name: 'projects' }} />);
    await screen.findByRole('link', { name: 'Migration' });
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Settings' })).not.toHaveAttribute('aria-current');
    rerender(<TopNav route={{ name: 'project', slug: 'a' }} />);
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page');
    rerender(<TopNav route={{ name: 'migration' }} />);
    expect(screen.getByRole('link', { name: 'Migration' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Projects' })).not.toHaveAttribute('aria-current');
  });
});
