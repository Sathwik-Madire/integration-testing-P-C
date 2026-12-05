// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RequiredEnvView, RequiredEnvVariable } from '../../../shared/types';
import { RequiredEnvPanel } from './RequiredEnvPanel';

const NAME = 'GMAIL_APP_PASSWORD';
const secret = () => `synthetic-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const variable = (over: Partial<RequiredEnvVariable> = {}): RequiredEnvVariable => ({
  name: NAME, purpose: 'lets the app send e-mail through Gmail', neededFor: 'the confirmation e-mail', optional: false, present: false, source: null,
  help: { steps: ['Open the account page.', 'Create one.'], format: '<your-app-password>', link: 'https://example.com/help', unverified: false }, ...over,
});
const view = (over: Partial<RequiredEnvVariable> = {}, example = false): RequiredEnvView => ({ variables: [variable(over)], maxLength: 64, storedIn: '/home/user/.orkest-studio/env', exampleFound: example });

describe('the environment variables card', () => {
  it('shows nothing when the project declares none', async () => {
    const get = vi.fn().mockResolvedValue({ variables: [], maxLength: 64, storedIn: '', exampleFound: false });
    const { container } = render(<RequiredEnvPanel slug="demo" io={{ get }} />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each name with purpose and status, and offers a masked box that is not saved by the browser', async () => {
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()) }} />);
    expect(await screen.findByText(NAME)).toBeInTheDocument();
    expect(screen.getByText(/lets the app send e-mail through Gmail/)).toBeInTheDocument();
    expect(screen.getByText('Missing')).toBeInTheDocument();
    expect(screen.getByText(/never sent to the agent's chat and never shown again/)).toBeInTheDocument();
    expect(screen.queryByText(/then restart/i)).toBeNull();
    const input = screen.getByLabelText(`Value for ${NAME}`) as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('new-password');
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(input.name).not.toMatch(/user|pass/i);
    expect(input.maxLength).toBe(64);
  });

  it('says Camunda needs a restart, through Studio, only for values the process uses to reach other systems', async () => {
    const io = { get: vi.fn().mockResolvedValue({ ...view(), connectorNames: [NAME] }) };
    const { unmount } = render(<RequiredEnvPanel slug="demo" io={io} />);
    const note = await screen.findByText(/restart Camunda/);
    expect(note).toHaveTextContent(NAME);
    expect(note).toHaveTextContent('Restart on the Live run page');
    expect(note).toHaveTextContent('ask the agent');
    unmount();
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue({ ...view(), connectorNames: [] }) }} />);
    expect(await screen.findByText(NAME)).toBeInTheDocument();
    expect(screen.queryByText(/restart Camunda/)).toBeNull();
  });

  it('marks an optional name', async () => {
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({ optional: true })) }} />);
    expect(await screen.findByText('optional')).toBeInTheDocument();
  });

  it('saves what was typed, then clears the box and never puts the value in the page', async () => {
    const value = secret();
    const save = vi.fn().mockResolvedValue(view({ present: true, source: 'this project' }));
    const { container } = render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()), save }} />);
    const input = (await screen.findByLabelText(`Value for ${NAME}`)) as HTMLInputElement;
    const saveButton = screen.getByRole('button', { name: 'Save' });
    expect(saveButton).toBeDisabled();
    await userEvent.type(input, value);
    expect(saveButton).toBeEnabled();
    await userEvent.click(saveButton);
    expect(save).toHaveBeenCalledWith('demo', NAME, value);
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByText('(for this project)')).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(value);
    expect(screen.queryByLabelText(`Value for ${NAME}`)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(((await screen.findByLabelText(`Value for ${NAME}`)) as HTMLInputElement).value).toBe('');
  });

  it('removes a value typed here, and offers Remove only for such a value', async () => {
    const remove = vi.fn().mockResolvedValue(view());
    const { unmount } = render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({ present: true, source: 'this project' })), remove }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(remove).toHaveBeenCalledWith('demo', NAME);
    expect(await screen.findByText('Missing')).toBeInTheDocument();
    unmount();
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({ present: true, source: 'Orkest .env' })) }} />);
    expect(await screen.findByText(/in the \.env file in the Orkest folder/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Replace' })).toBeInTheDocument();
  });

  it('shows a plain error, clears the typed value and keeps it out of the page', async () => {
    const value = secret();
    const save = vi.fn().mockRejectedValue(new Error('A value must be on one line and cannot contain line breaks.'));
    const { container } = render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()), save }} />);
    await userEvent.type(await screen.findByLabelText(`Value for ${NAME}`), value);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A value must be on one line and cannot contain line breaks.');
    expect((screen.getByLabelText(`Value for ${NAME}`) as HTMLInputElement).value).toBe('');
    expect(container.innerHTML).not.toContain(value);
  });

  it('has a closed "How to get this" disclosure with the steps, the format and a safe link', async () => {
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()) }} />);
    const summary = await screen.findByText('How to get this');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(summary.tagName).toBe('SUMMARY');
    expect(details.querySelectorAll('ol > li')).toHaveLength(2);
    expect(details).toHaveTextContent('<your-app-password>');
    const link = screen.getByRole('link', { name: 'More help' });
    expect(link).toHaveAttribute('href', 'https://example.com/help');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('never makes a link of an address that is not https, and says when help is only general advice', async () => {
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({ help: { steps: ['Ask.'], format: null, link: 'javascript:alert(1)', unverified: true } })) }} />);
    await screen.findByText('How to get this');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/Check it with your administrator/)).toBeInTheDocument();
  });

  it('says whether the generated project already holds .env.example', async () => {
    const { unmount } = render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({}, false)) }} />);
    expect(await screen.findByText('Not created yet')).toBeInTheDocument();
    unmount();
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view({}, true)) }} />);
    expect(await screen.findByText('Found')).toBeInTheDocument();
    expect(screen.getByText(/lists these names, so anyone who gets the project knows what to fill in/)).toBeInTheDocument();
  });

  it('asks again on Check again and shows Saved', async () => {
    const get = vi.fn().mockResolvedValueOnce(view()).mockResolvedValue(view({ present: true, source: 'computer environment' }));
    render(<RequiredEnvPanel slug="demo" io={{ get }} />);
    await screen.findByText('Missing');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('has an (i) button that opens the purpose and how-to-get steps, and Escape closes it', async () => {
    const user = userEvent.setup();
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()) }} />);
    const info = await screen.findByRole('button', { name: `About ${NAME}` });
    expect(info).toHaveAttribute('aria-expanded', 'false');
    await user.click(info);
    expect(info).toHaveAttribute('aria-expanded', 'true');
    const note = screen.getByRole('note');
    expect(info.getAttribute('aria-describedby')).toBe(note.id);
    expect(note).toHaveTextContent('Open the account page.');
    expect(note).toHaveTextContent('The application cannot work without it.');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('note')).toBeNull();
    expect(info).toHaveFocus();
  });

  it('sizes the (i) note to the row it opens under, never to the window, so it cannot run off a phone screen', async () => {
    const user = userEvent.setup();
    render(<RequiredEnvPanel slug="demo" io={{ get: vi.fn().mockResolvedValue(view()) }} />);
    await user.click(await screen.findByRole('button', { name: `About ${NAME}` }));
    const note = screen.getByRole('note');
    expect(note.className).toContain('w-full');
    expect(note.className).not.toMatch(/vw/);
    expect(note.parentElement?.parentElement?.className).toContain('relative'); // the row, not the small button, is what the note is placed against
  });

  it('says why nothing can be saved when the secret store is closed, and offers no way to type or remove a value', async () => {
    const store = { ready: false, state: 'locked' as const, message: 'The secret store is locked. In a terminal, run: npm run secrets:start' };
    const get = vi.fn().mockResolvedValueOnce({ ...view(), store }).mockResolvedValue(view());
    render(<RequiredEnvPanel slug="demo" io={{ get }} />);
    expect(await screen.findByRole('status')).toHaveTextContent(/Nothing can be saved or removed yet.*locked.*npm run secrets:start.*Check again/);
    expect(screen.getByLabelText(`Value for ${NAME}`)).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(screen.getByLabelText(`Value for ${NAME}`)).toBeEnabled();
  });

  it('shows the empty note when the project declares nothing', async () => {
    const get = vi.fn().mockResolvedValue({ variables: [], maxLength: 64, storedIn: '', exampleFound: false });
    render(<RequiredEnvPanel slug="demo" io={{ get }} emptyNote="Nothing needed." />);
    expect(await screen.findByText('Nothing needed.')).toBeInTheDocument();
  });
});
