// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ loginProtection: vi.fn(), applyLoginProtection: vi.fn() }));
vi.mock('../api/client', async (original) => ({ ...(await original<typeof import('../api/client')>()), api }));

import { ApiError } from '../api/client';
import { SignInProtectionCard } from './SignInProtectionCard';

const OFF = { on: false, matches: false, failedAttempts: 30, lockSeconds: 60, wanted: { failedAttempts: 3, lockSeconds: 90 }, summary: 'Wrong passwords are not limited. Anyone can keep guessing.', technical: ['bruteForceProtected: false (wanted true)', 'failureFactor: 30 (wanted 3)'] };
const ON = { on: true, matches: true, failedAttempts: 3, lockSeconds: 90, wanted: { failedAttempts: 3, lockSeconds: 90 }, summary: 'After 3 wrong tries a person must wait 90 seconds before trying again.', technical: [] };

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('the Sign-in protection card', () => {
  it('says plainly that wrong passwords are not limited, and offers "Turn on"', async () => {
    api.loginProtection.mockResolvedValue(OFF);
    render(<SignInProtectionCard />);
    expect(await screen.findByText(/Wrong passwords are not limited/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sign-in protection' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('says "After 3 wrong tries a person must wait 90 seconds" with the numbers from the server, and has no "Turn on" when it is already so', async () => {
    api.loginProtection.mockResolvedValue({ ...ON, wanted: { failedAttempts: 5, lockSeconds: 120 }, summary: 'After 5 wrong tries a person must wait 120 seconds before trying again.' });
    render(<SignInProtectionCard />);
    expect(await screen.findByText(/After 5 wrong tries a person must wait 120 seconds/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turn on' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('turns it on, shows a clear success message and then the new state', async () => {
    const user = userEvent.setup();
    api.loginProtection.mockResolvedValue(OFF);
    api.applyLoginProtection.mockResolvedValue({ ...ON, changed: true });
    render(<SignInProtectionCard />);
    await user.click(await screen.findByRole('button', { name: 'Turn on' }));
    expect(api.applyLoginProtection).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Turned on, and Keycloak confirmed it.')).toBeInTheDocument();
    expect(screen.getByText(/After 3 wrong tries a person must wait 90 seconds before trying again\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turn on' })).not.toBeInTheDocument();
  });

  it('cannot be pressed twice while it works, and says it is working', async () => {
    const user = userEvent.setup();
    api.loginProtection.mockResolvedValue(OFF);
    let finish: (v: unknown) => void = () => undefined;
    api.applyLoginProtection.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<SignInProtectionCard />);
    await user.click(await screen.findByRole('button', { name: 'Turn on' }));
    const working = await screen.findByRole('button', { name: /Turning on/ });
    expect(working).toBeDisabled();
    await user.click(working);
    expect(api.applyLoginProtection).toHaveBeenCalledTimes(1);
    finish({ ...ON, changed: true });
    await screen.findByText('Turned on, and Keycloak confirmed it.');
  });

  it('checks again on request', async () => {
    const user = userEvent.setup();
    api.loginProtection.mockResolvedValueOnce(OFF).mockResolvedValueOnce(ON);
    render(<SignInProtectionCard />);
    await user.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(/After 3 wrong tries a person must wait 90 seconds/)).toBeInTheDocument();
    expect(api.loginProtection).toHaveBeenCalledTimes(2);
  });

  it('shows what went wrong in plain words with the technical reason behind a fold, and lets the person try again', async () => {
    const user = userEvent.setup();
    api.loginProtection.mockResolvedValue(OFF);
    api.applyLoginProtection.mockRejectedValue(new ApiError('Keycloak will not let your account see or change the realm settings yet. Ask whoever looks after Keycloak to allow your account to manage the realm.', undefined, undefined, 'PUT realm: Keycloak answered 403. In Keycloak, give the "admin" role these realm-management roles: manage-realm, view-realm.'));
    render(<SignInProtectionCard />);
    await user.click(await screen.findByRole('button', { name: 'Turn on' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Keycloak will not let your account see or change the realm settings yet');
    expect(alert.textContent).toContain('Technical details');
    expect(screen.getByText(/manage-realm, view-realm/).closest('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled();
  });

  it('shows a problem when the first look fails, without a "Turn on" that could not know what it changes', async () => {
    api.loginProtection.mockRejectedValue(new ApiError('Orkest-AI cannot reach the sign-in service.'));
    render(<SignInProtectionCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Orkest-AI cannot reach the sign-in service.');
    expect(screen.queryByRole('button', { name: 'Turn on' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('tells the honest limit in plain words: while someone waits, Keycloak still says "Invalid username or password"', async () => {
    api.loginProtection.mockResolvedValue(OFF);
    render(<SignInProtectionCard />);
    expect(await screen.findByText(/still says .Invalid username or password./)).toBeInTheDocument();
  });

  it('keeps the field names and numbers behind "Technical details"', async () => {
    api.loginProtection.mockResolvedValue(OFF);
    render(<SignInProtectionCard />);
    const detail = (await screen.findByText(/failureFactor: 30 \(wanted 3\)/)).closest('details');
    expect(detail).not.toBeNull();
    expect(detail).not.toHaveAttribute('open');
    expect(detail?.querySelector('summary')).toHaveTextContent('Technical details');
  });

  it('shows a hostile summary as text, never as markup', async () => {
    api.loginProtection.mockResolvedValue({ ...OFF, summary: '<img src=x onerror="alert(1)"><script>alert(2)</script>' });
    const { container } = render(<SignInProtectionCard />);
    await waitFor(() => expect(screen.getByText(/<img src=x/)).toBeInTheDocument());
    expect(container.querySelector('img, script')).toBeNull();
  });
});
