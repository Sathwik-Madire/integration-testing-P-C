// @vitest-environment jsdom
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgLibrary } from '../../../shared/types';

const api = vi.hoisted(() => ({ organization: vi.fn(), setOrganizationProjects: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { useOrganizationSummary } from '../hooks/useOrganizationSummary';
import { OrganizationFollowDialog } from './OrganizationFollowDialog';

const entry = (name: string, projects: { slug: string; name: string }[]) => ({ name, kind: 'folder' as const, fileCount: 3, size: 10, addedAt: '', check: { verdict: 'ok' as const, findingIds: [] }, projects });
const library = (frontendProjects: { slug: string; name: string }[]): OrgLibrary => ({
  groups: [
    { id: 'rules', label: 'Rules', purpose: '', files: [entry('policy.md', [{ slug: 'loan', name: 'Loan' }])] },
    { id: 'frontend', label: 'Frontend', purpose: '', files: [entry('company-ui', frontendProjects)] },
    { id: 'backend-skills', label: 'Backend skills', purpose: '', files: [] },
  ],
  projects: [{ slug: 'loan', name: 'Loan' }, { slug: 'claims', name: 'Claims' }],
});

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  vi.resetAllMocks();
  api.organization.mockResolvedValue(library([{ slug: 'claims', name: 'Claims' }]));
  api.setOrganizationProjects.mockResolvedValue(library([]));
});

describe('useOrganizationSummary', () => {
  it('lists the library files this project does not follow, keeping who else follows them', async () => {
    const { result } = renderHook(() => useOrganizationSummary('loan'));
    await waitFor(() => expect(result.current.has).toBe(true));
    expect(result.current.unfollowed).toEqual([{ group: 'frontend', groupLabel: 'Frontend', name: 'company-ui', slugs: ['claims'] }]);
  });

  it('says nothing when the project follows everything, or when the library cannot be read', async () => {
    api.organization.mockResolvedValue(library([{ slug: 'loan', name: 'Loan' }]));
    const followed = renderHook(() => useOrganizationSummary('loan'));
    await waitFor(() => expect(followed.result.current.has).toBe(true));
    expect(followed.result.current.unfollowed).toEqual([]);
    api.organization.mockRejectedValue(new Error('down'));
    const failed = renderHook(() => useOrganizationSummary('loan'));
    await waitFor(() => expect(api.organization).toHaveBeenCalledTimes(2));
    expect(failed.result.current).toMatchObject({ has: false, unfollowed: [] });
  });

  it('adds this project to every file it does not follow, without removing the projects that follow them', async () => {
    const { result } = renderHook(() => useOrganizationSummary('loan'));
    await waitFor(() => expect(result.current.unfollowed).toHaveLength(1));
    await result.current.followAll();
    expect(api.setOrganizationProjects).toHaveBeenCalledWith('frontend', 'company-ui', ['claims', 'loan']);
    expect(api.setOrganizationProjects).toHaveBeenCalledTimes(1);
  });
});

describe('OrganizationFollowDialog', () => {
  const summary = (over = {}) => ({ has: true, unfollowed: [{ group: 'frontend' as const, groupLabel: 'Frontend', name: 'company-ui', slugs: [] }], followAll: vi.fn().mockResolvedValue(undefined), ...over });

  it('names what the project is missing and what that costs, and offers to follow it', async () => {
    const s = summary();
    render(<OrganizationFollowDialog summary={s} open onClose={vi.fn()} />);
    expect(screen.getByText(/not used by this project/)).toBeInTheDocument();
    expect(screen.getByText('company-ui')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Follow this file' }));
    expect(s.followAll).toHaveBeenCalledTimes(1);
  });

  it('reports a failure plainly and keeps the button', async () => {
    const s = summary({ followAll: vi.fn().mockRejectedValue(new Error('The library is busy.')) });
    render(<OrganizationFollowDialog summary={s} open onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Follow this file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The library is busy.');
    expect(screen.getByRole('button', { name: 'Follow this file' })).toBeEnabled();
  });

  it('says so when the project follows everything', () => {
    render(<OrganizationFollowDialog summary={summary({ unfollowed: [] })} open onClose={vi.fn()} />);
    expect(screen.getByText(/follows all of your organization's files/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Follow/ })).not.toBeInTheDocument();
  });
});
