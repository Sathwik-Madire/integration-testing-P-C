// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { Composer } from './Composer';

beforeEach(() => {
  vi.clearAllMocks();
  URL.createObjectURL = vi.fn(() => 'blob:t/1');
  URL.revokeObjectURL = vi.fn();
  api.config.mockResolvedValue({ engines: [], agents: [{ id: 'claude', label: 'Claude Code' }], selectedAgent: 'claude' });
  api.checkDocuments.mockImplementation(async (files: File[]) => ({ requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })), organization: [] }));
});

describe('Composer: preview of a file waiting to be added', () => {
  it('opens under the list, closes with Esc and Cancel, and is gone when the files are cancelled', async () => {
    render(<Composer engine="camunda" busy={false} onSend={vi.fn()} onStop={vi.fn()} onClear={vi.fn()} onAddFiles={vi.fn()} />);
    await userEvent.upload(screen.getByLabelText('Add requirement files'), new File(['hello'], 'brd.md'));
    const panel = screen.getByRole('group', { name: /Files to add/ });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Preview brd.md' }));
    expect(within(panel).getByRole('region', { name: 'Preview of brd.md' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: 'Preview of brd.md' })).not.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Preview brd.md' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: /^Preview of/ })).not.toBeInTheDocument();
  });
});
