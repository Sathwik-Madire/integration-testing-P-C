// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectDetail, Sequenced, UiEvent } from '../../../shared/types';
import { replay } from '../lib/timeline';
import { Conversation } from './Conversation';

vi.mock('../hooks/useConfig', () => ({ useConfig: () => ({ agentName: 'your coding agent', selectedAgent: null }) }));
vi.mock('../hooks/useModelLabel', () => ({ useModelLabel: () => (id: string) => id }));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./SecretsPanel', () => ({ SecretsPanel: () => null }));

const at = '2026-01-01T00:00:00.000Z';
const seqd = (events: UiEvent[]): Sequenced[] => events.map((event, i) => ({ seq: i + 1, event }));
const detail = { summary: { engine: null }, files: [], stages: [], approval: null, modelVersions: [] } as unknown as ProjectDetail;
const show = (events: UiEvent[]) => render(<Conversation slug="p" detail={detail} timeline={replay(seqd(events))} connected onChanged={async () => {}} />);

describe('a test run in the conversation', () => {
  const loop = Array.from({ length: 8 }, (_, i): UiEvent[] => [
    { type: 'work', id: `c${i}`, label: 'Running the backend tests', status: 'running', background: false, at },
    { type: 'step', id: `r${i}`, label: 'Running the tests', stageId: null, at },
    { type: 'work', id: `c${i}`, label: '', status: 'done', background: false, at },
    { type: 'message', id: `m${i}`, role: 'assistant', text: `Round ${i}.`, at },
  ]).flat();

  it('appears once, however often the tests ran', () => {
    show([{ type: 'run', status: 'running', at, detail: null }, ...loop]);
    expect(screen.getAllByText(/Running the (backend )?tests/)).toHaveLength(1);
    expect(screen.getByText('Run 8 times')).toBeInTheDocument();
    expect(screen.getAllByText(/^Round \d\.$/)).toHaveLength(8);
  });

  it('appears once in an older chat that has only progress lines', () => {
    show([{ type: 'run', status: 'running', at, detail: null }, ...loop.filter((e) => e.type !== 'work')]);
    expect(screen.getAllByText(/Running the tests/)).toHaveLength(1);
  });
});
