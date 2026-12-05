// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLE_ADMIN, ROLE_DEVELOPER, type AuthMe } from '../../../shared/types';

const api = vi.hoisted(() => ({ people: vi.fn(), invitePerson: vi.fn(), changePersonRole: vi.fn(), disablePerson: vi.fn(), enablePerson: vi.fn(), resendInvite: vi.fn(), config: vi.fn(), loginProtection: vi.fn(), applyLoginProtection: vi.fn() }));
vi.mock('../api/client', async (original) => ({ ...(await original<typeof import('../api/client')>()), api }));

import { ApiError } from '../api/client';
import { ADMIN_ONLY_REASON, AccessProvider } from '../hooks/useAccess';
import { FAKE_CONFIG, FAKE_ENGINES } from '../test-engines';
import { PeoplePage } from './PeoplePage';

const me = (role: typeof ROLE_ADMIN | typeof ROLE_DEVELOPER): AuthMe => ({ username: 'pat', email: null, name: 'Pat', roles: [role], expiresAt: 9_999_999_999 });
const as = (role: typeof ROLE_ADMIN | typeof ROLE_DEVELOPER, ui: React.ReactNode) => <AccessProvider user={me(role)} onSignOut={async () => undefined}>{ui}</AccessProvider>;

const PEOPLE = [
  { id: 'id-pat', email: 'pat@example.test', name: 'Pat Admin', role: ROLE_ADMIN, enabled: true, status: 'active', self: true },
  { id: 'id-dee', email: 'dee@example.test', name: 'Dee Dev', role: ROLE_DEVELOPER, enabled: true, status: 'active', self: false },
  { id: 'id-ivy', email: 'ivy@example.test', name: null, role: ROLE_DEVELOPER, enabled: true, status: 'invited', self: false },
  { id: 'id-off', email: 'off@example.test', name: 'Off Person', role: 'none', enabled: false, status: 'disabled', self: false },
];

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  vi.resetAllMocks();
  api.people.mockResolvedValue({ people: PEOPLE, total: 4, first: 0, max: 25 });
  api.config.mockResolvedValue({ ...FAKE_CONFIG, engines: FAKE_ENGINES, agents: [], selectedAgent: null });
  api.loginProtection.mockResolvedValue({ on: true, matches: true, failedAttempts: 3, lockSeconds: 90, wanted: { failedAttempts: 3, lockSeconds: 90 }, summary: 'After 3 wrong tries a person must wait 90 seconds before trying again.', technical: [] });
});
afterEach(cleanup);

const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });

describe('the People page for an administrator', () => {
  it('lists people with role and status in plain words, and marks the signed-in person', async () => {
    render(as(ROLE_ADMIN, <PeoplePage />));
    expect(await screen.findByText('Dee Dev')).toBeInTheDocument();
    expect(within(row('Pat Admin')).getByText('(you)')).toBeInTheDocument();
    expect(within(row('Pat Admin')).getByText('Administrator')).toBeInTheDocument();
    expect(within(row('Dee Dev')).getByText('Developer')).toBeInTheDocument();
    expect(within(row('ivy@example.test')).getByText(/Invited/)).toBeInTheDocument();
    expect(within(row('Off Person')).getByText('Turned off')).toBeInTheDocument();
    expect(within(row('Off Person')).getByText('No access yet')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'People who can use Orkest-AI' })).toBeInTheDocument();
  });

  it('shows a hostile name or address as plain text, never as markup', async () => {
    api.people.mockResolvedValue({ people: [{ ...PEOPLE[1], name: '<img src=x onerror="alert(1)">', email: '"><script>alert(2)</script>@e.test' }], total: 1, first: 0, max: 25 });
    const { container } = render(as(ROLE_ADMIN, <PeoplePage />));
    expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeInTheDocument();
    expect(container.querySelector('img, script, [onerror]')).toBeNull();
  });

  it('holds back the actions that would lock you out', async () => {
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    expect(within(row('Pat Admin')).getByRole('button', { name: 'Make developer' })).toBeDisabled();
    expect(within(row('Pat Admin')).getByRole('button', { name: 'Turn off' })).toBeDisabled();
    expect(within(row('Dee Dev')).getByRole('button', { name: 'Turn off' })).toBeEnabled();
    expect(within(row('Dee Dev')).queryByRole('button', { name: 'Resend invitation' })).toBeNull();
  });

  it('searches, and pages with the size the server gave', async () => {
    api.people.mockResolvedValue({ people: PEOPLE.slice(0, 2), total: 6, first: 0, max: 2 });
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    expect(screen.getByText('Showing 1 to 2 of 6')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.people).toHaveBeenLastCalledWith({ search: '', first: 2 }));
    await userEvent.type(screen.getByLabelText('Find a person'), '  dee ');
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(api.people).toHaveBeenLastCalledWith({ search: 'dee', first: 0 }));
  });

  it('invites a person with an email and a role, then says so', async () => {
    api.invitePerson.mockResolvedValue({ ...PEOPLE[1], email: 'new@example.test' });
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    await userEvent.click(screen.getByRole('button', { name: 'Invite person' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Email address'), 'new@example.test');
    await userEvent.selectOptions(within(dialog).getByLabelText('What may they do?'), ROLE_ADMIN);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    await waitFor(() => expect(api.invitePerson).toHaveBeenCalledWith('new@example.test', ROLE_ADMIN));
    expect(await screen.findByText('An invitation was sent to new@example.test.')).toBeInTheDocument();
  });

  it('keeps the dialog open and shows the reason, with technical details folded, when an invitation is refused', async () => {
    api.invitePerson.mockRejectedValue(new ApiError('Somebody with that email address already has an account.', undefined, undefined, 'POST /users: Keycloak answered 409'));
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    await userEvent.click(screen.getByRole('button', { name: 'Invite person' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Send invitation' })).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Email address'), 'dee@example.test');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    expect(await within(dialog).findByText(/already has an account/)).toBeInTheDocument();
    expect(within(dialog).getByText('Technical details')).toBeInTheDocument();
    expect(dialog).toHaveAttribute('open');
  });

  it('asks before changing a role, then changes it', async () => {
    api.changePersonRole.mockResolvedValue({ ...PEOPLE[1], role: ROLE_ADMIN });
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    await userEvent.click(within(row('Dee Dev')).getByRole('button', { name: 'Make administrator' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/will become Administrator/)).toBeInTheDocument();
    expect(api.changePersonRole).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change role' }));
    await waitFor(() => expect(api.changePersonRole).toHaveBeenCalledWith('id-dee', ROLE_ADMIN));
    expect(await screen.findByText('Dee Dev is now Administrator.')).toBeInTheDocument();
  });

  it('asks before turning someone off, and does nothing when cancelled', async () => {
    api.disablePerson.mockResolvedValue({ ...PEOPLE[1], enabled: false, status: 'disabled' });
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    await userEvent.click(within(row('Dee Dev')).getByRole('button', { name: 'Turn off' }));
    let dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.disablePerson).not.toHaveBeenCalled();
    await userEvent.click(within(row('Dee Dev')).getByRole('button', { name: 'Turn off' }));
    dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(api.disablePerson).toHaveBeenCalledWith('id-dee'));
  });

  it('turns a person on, resends an invitation, and shows the last-administrator refusal in words', async () => {
    api.enablePerson.mockResolvedValue({ ...PEOPLE[3], enabled: true });
    api.resendInvite.mockResolvedValue({ ok: true });
    render(as(ROLE_ADMIN, <PeoplePage />));
    await screen.findByText('Dee Dev');
    await userEvent.click(within(row('Off Person')).getByRole('button', { name: 'Turn on' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(api.enablePerson).toHaveBeenCalledWith('id-off'));
    await userEvent.click(within(row('ivy@example.test')).getByRole('button', { name: 'Resend invitation' }));
    await waitFor(() => expect(api.resendInvite).toHaveBeenCalledWith('id-ivy'));
    expect(await screen.findByText('The invitation was sent again to ivy@example.test.')).toBeInTheDocument();
    api.changePersonRole.mockRejectedValue(new ApiError('This is the last administrator. Make someone else an administrator first.'));
    await userEvent.click(within(row('Dee Dev')).getByRole('button', { name: 'Make administrator' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Change role' }));
    expect(await screen.findByText(/last administrator/)).toBeInTheDocument();
  });

  it('shows what Keycloak is missing when the list is refused', async () => {
    api.people.mockRejectedValue(new ApiError('Keycloak will not let your account manage people yet. Ask whoever looks after Keycloak to allow your account to manage users, then sign out of Orkest-AI and sign in again.', undefined, undefined, 'GET /users: Keycloak answered 403. Give the "admin" role these realm-management roles: manage-users, view-users, query-users.'));
    render(as(ROLE_ADMIN, <PeoplePage />));
    const alert = await screen.findByRole('alert');
    // Plain words first; the Keycloak role names are only in the fold.
    expect(within(alert).getByText(/will not let your account manage people yet/)).toBeInTheDocument();
    expect(within(alert).getByText(/manage-users, view-users, query-users/).closest('details')).not.toBeNull();
    expect(screen.getByText('Technical details')).toBeInTheDocument();
  });
});

describe('the People page for a developer', () => {
  it('says only an administrator can do this, asks Keycloak for nothing and has no working button', async () => {
    render(as(ROLE_DEVELOPER, <PeoplePage />));
    expect(screen.getAllByText(new RegExp(ADMIN_ONLY_REASON)).length).toBeGreaterThan(0);
    const invite = screen.getByRole('button', { name: 'Invite person' });
    expect(invite).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(invite);
    expect(api.people).not.toHaveBeenCalled();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sign-in protection' })).toBeNull();
    expect(api.loginProtection).not.toHaveBeenCalled();
  });
});

describe('sign-in protection on the People page', () => {
  it('shows the card to an administrator, with the limit read from Keycloak through Studio', async () => {
    render(as(ROLE_ADMIN, <PeoplePage />));
    expect(await screen.findByRole('heading', { name: 'Sign-in protection' })).toBeInTheDocument();
    expect(await screen.findByText(/After 3 wrong tries a person must wait 90 seconds/)).toBeInTheDocument();
    expect(api.loginProtection).toHaveBeenCalledTimes(1);
  });
});
