// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLE_ADMIN, ROLE_DEVELOPER, type AuthMe } from '../../../shared/types';

const api = vi.hoisted(() => ({
  config: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), testAgent: vi.fn(), camunda: vi.fn(), detectAgent: vi.fn(), installedAgents: vi.fn(), agentsWorking: vi.fn(), doctor: vi.fn(), skills: vi.fn(), organization: vi.fn(), limits: vi.fn(), modelProviders: vi.fn(), providerKeys: vi.fn(), templates: vi.fn(), agentModels: vi.fn(),
  project: vi.fn(async () => ({ model: null })), cost: vi.fn(async () => ({ available: false })),
}));
vi.mock('../api/client', () => ({ api }));

import { ADMIN_ONLY_ANSWER, failureMessage } from '../api/messages';
import { ADMIN_ONLY_REASON, AccessProvider, SETTINGS_BANNER, accessFor, useAccess } from '../hooks/useAccess';
import { FAKE_CONFIG, FAKE_ENGINES } from '../test-engines';
import { NeedsAdmin } from './NeedsAdmin';
import { PermissionCard } from './PermissionCard';
import { SettingsPage } from './SettingsPage';
import { TopNav } from './TopNav';

const person = (role: typeof ROLE_ADMIN | typeof ROLE_DEVELOPER): AuthMe => ({ username: 'pat', email: null, name: 'Pat', roles: [role], expiresAt: 9_999_999_999 });
const as = (role: typeof ROLE_ADMIN | typeof ROLE_DEVELOPER, ui: React.ReactNode) => (
  <AccessProvider user={person(role)} onSignOut={async () => undefined}>{ui}</AccessProvider>
);

const AGENTS = [{ id: 'claude', label: 'Claude Code', verified: true, supportsWsl: true, findHelp: { windows: ['x'], macos: ['x'], linux: ['x'] } }];

beforeEach(() => {
  vi.resetAllMocks();
  api.config.mockResolvedValue({ ...FAKE_CONFIG, engines: FAKE_ENGINES, agents: AGENTS, selectedAgent: null });
  api.settings.mockResolvedValue({ agentId: null, executablePath: null, wsl: null, camundaVersion: null });
  api.skills.mockResolvedValue({ dir: '.claude/skills', count: 1, expected: 1, state: 'ready' });
  api.camunda.mockResolvedValue({ versions: [{ id: '8.9', label: '8.9' }], defaultVersion: '8.9', installs: [] });
  api.installedAgents.mockResolvedValue({ installed: ['claude'] });
  api.agentsWorking.mockResolvedValue({ working: [] });
  api.detectAgent.mockResolvedValue({ candidates: [], searched: [] });
  api.doctor.mockResolvedValue({ verdict: 'ready', headline: 'This computer is ready.', checks: [] });
  api.organization.mockResolvedValue({ groups: [] });
  api.modelProviders.mockResolvedValue({ providers: [] });
  api.agentModels.mockResolvedValue({ models: [], efforts: [] });
  api.providerKeys.mockResolvedValue({});
  api.templates.mockResolvedValue([]);
  api.limits.mockResolvedValue({ extensions: [], organizationExtensions: {}, maxFiles: 10, maxLibraryFiles: 100, maxFileMb: 25 });
  api.project.mockResolvedValue({ model: null });
  api.cost.mockResolvedValue({ available: false });
});
afterEach(cleanup);

describe('useAccess', () => {
  it('reads the role from the signed-in person: an administrator may do everything, a developer none of the administrator actions', () => {
    const admin = accessFor(person(ROLE_ADMIN));
    const developer = accessFor(person(ROLE_DEVELOPER));
    expect([admin.isAdmin, admin.roleLabel, admin.can('settings.edit'), admin.can('project.delete')]).toEqual([true, 'Administrator', true, true]);
    expect([developer.isAdmin, developer.roleLabel, developer.can('settings.edit')]).toEqual([false, 'Developer', false]);
    expect(accessFor(null).isAdmin).toBe(false);
  });

  it('a person with no known role gets nothing', () => {
    const none = accessFor({ ...person(ROLE_DEVELOPER), roles: [] });
    expect([none.isAdmin, none.roleLabel, none.can('secrets.write')]).toEqual([false, '', false]);
  });

  it('is plain data for a component', () => {
    const Probe = () => <p>{useAccess().roleLabel}</p>;
    render(as(ROLE_DEVELOPER, <Probe />));
    expect(screen.getByText('Developer')).toBeInTheDocument();
  });
});

describe('a control held back for people who are not administrators', () => {
  const Button = ({ onClick }: { onClick: () => void }) => (
    <NeedsAdmin action="project.delete"><button type="button" onClick={onClick}>Delete it</button></NeedsAdmin>
  );

  it('works as it is for an administrator', async () => {
    const onClick = vi.fn();
    render(as(ROLE_ADMIN, <Button onClick={onClick} />));
    await userEvent.click(screen.getByRole('button', { name: 'Delete it' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('stays visible but does nothing for a developer, is reachable by keyboard, and says why', async () => {
    const onClick = vi.fn();
    render(as(ROLE_DEVELOPER, <Button onClick={onClick} />));
    const button = screen.getByRole('button', { name: 'Delete it' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    await userEvent.tab();
    expect(button).toHaveFocus();
    await userEvent.click(button);
    await userEvent.keyboard('{Enter}');
    expect(onClick).not.toHaveBeenCalled();
    const reason = screen.getByRole('tooltip', { hidden: true });
    expect(reason).toHaveTextContent(ADMIN_ONLY_REASON);
    expect(button).toHaveAccessibleDescription(ADMIN_ONLY_REASON);
  });

  it('holds back the permission decision for a developer, and gives it to an administrator', async () => {
    const decide = vi.fn(async () => undefined);
    const card = <PermissionCard title="Run a command" explanation="The agent needs to run it." command={null} status="pending" note={null} onDecide={decide} />;
    const { unmount } = render(as(ROLE_DEVELOPER, card));
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(decide).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Accept' })).toHaveAttribute('aria-disabled', 'true');
    unmount();
    render(as(ROLE_ADMIN, card));
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(decide).toHaveBeenCalledWith('allow');
  });
});

describe('Settings', () => {
  const open = async (role: typeof ROLE_ADMIN | typeof ROLE_DEVELOPER) => {
    render(as(role, <SettingsPage />));
    await screen.findByRole('heading', { name: 'Coding agent' });
  };

  it('can be looked at but not edited by a developer: one plain banner, every control disabled', async () => {
    await open(ROLE_DEVELOPER);
    expect(screen.getByText(SETTINGS_BANNER)).toBeInTheDocument();
    const form = document.querySelector('form') as HTMLFormElement;
    const fieldset = form.querySelector('fieldset') as HTMLFieldSetElement;
    expect(fieldset).toBeDisabled();
    // Every control inside it is disabled (a disabled fieldset disables them).
    const controls = within(fieldset).queryAllByRole('button').filter((b) => b.closest('nav') === null);
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(control.matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('is fully editable for an administrator, with no banner', async () => {
    await open(ROLE_ADMIN);
    expect(screen.queryByText(SETTINGS_BANNER)).toBeNull();
    expect(document.querySelector('fieldset')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Select Claude Code' })).toBeEnabled();
  });
});

describe('the top bar', () => {
  it('keeps Settings in view for a developer and says it is view only; an administrator sees it plain', async () => {
    const { unmount } = render(as(ROLE_DEVELOPER, <TopNav route={{ name: 'projects' }} />));
    await screen.findByRole('link', { name: 'Settings' });
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('title', 'Settings (view only)');
    expect(screen.getByRole('link', { name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New project' })).toBeInTheDocument();
    unmount();
    render(as(ROLE_ADMIN, <TopNav route={{ name: 'projects' }} />));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('title', 'Settings'));
  });

  it('shows People to an administrator and not to a developer', async () => {
    const { unmount } = render(as(ROLE_ADMIN, <TopNav route={{ name: 'people' }} />));
    expect(await screen.findByRole('link', { name: 'People' })).toHaveAttribute('aria-current', 'page');
    unmount();
    render(as(ROLE_DEVELOPER, <TopNav route={{ name: 'projects' }} />));
    await screen.findByRole('link', { name: 'Settings' });
    expect(screen.queryByRole('link', { name: 'People' })).toBeNull();
  });

  it('shows who is signed in', async () => {
    render(as(ROLE_DEVELOPER, <TopNav route={{ name: 'projects' }} />));
    expect(await screen.findByRole('button', { name: 'Pat, Developer. Account menu' })).toBeInTheDocument();
  });
});

describe('a refused request', () => {
  it('says an administrator is needed when the server refuses with 403 and gives no words of its own', () => {
    expect(failureMessage(403, undefined)).toBe(ADMIN_ONLY_ANSWER);
    expect(ADMIN_ONLY_ANSWER).toMatch(/^Only an administrator can do this/);
  });

  it('keeps the server\'s own words, and the usual fallbacks for other answers', () => {
    expect(failureMessage(403, 'Only an administrator can do this. Ask an administrator.')).toBe('Only an administrator can do this. Ask an administrator.');
    expect(failureMessage(403, 'This address is not allowed.')).toBe('This address is not allowed.');
    expect(failureMessage(404, undefined)).toMatch(/not in the version that is running/);
    expect(failureMessage(500, undefined)).toBe('Something went wrong. Try again.');
  });
});
