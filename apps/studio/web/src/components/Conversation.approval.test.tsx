// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '../../../shared/types';
import { replay } from '../lib/timeline';
import { Conversation } from './Conversation';

vi.mock('../hooks/useConfig', () => ({ useConfig: () => ({ agentName: 'your coding agent', selectedAgent: null }) }));
vi.mock('../hooks/useModelLabel', () => ({ useModelLabel: () => (id: string) => id }));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./SecretsPanel', () => ({ SecretsPanel: () => null }));

const sha1 = '1'.repeat(64);
const sha2 = '2'.repeat(64);
const detail = {
  summary: { engine: null }, files: [], stages: [], modelVersions: [],
  approval: {
    stageId: 'implementation-plan', stageLabel: 'Plan', version: 2, documentTitle: 'Plan', documentPath: null,
    versions: [
      { version: 2, path: 'v2.md', createdAt: '2026-10-28T08:00:00Z', status: 'pending_approval', sha256: sha2 },
      { version: 1, path: 'v1.md', createdAt: '2026-10-28T07:00:00Z', status: 'superseded', sha256: sha1 },
    ],
  },
} as unknown as ProjectDetail;

afterEach(() => vi.unstubAllGlobals());

describe('the Approve button (round 4)', () => {
  it('sends the hash of the version the card showed, so Studio approves exactly that version', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ handled: 'run' }) });
    vi.stubGlobal('fetch', fetchMock);
    render(<Conversation slug="p" detail={detail} timeline={replay([])} connected onChanged={async () => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve version 2' }));
    const approvals = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/approvals'));
    expect(approvals).toHaveLength(1);
    expect(JSON.parse((approvals[0][1] as RequestInit).body as string)).toMatchObject({ stageId: 'implementation-plan', version: 2, decision: 'approve', sha256: sha2 });
    await userEvent.selectOptions(screen.getByLabelText('Version to approve'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Approve version 1' }));
    const second = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/approvals'))[1];
    expect(JSON.parse((second[1] as RequestInit).body as string)).toMatchObject({ version: 1, sha256: sha1 });
  });
});
