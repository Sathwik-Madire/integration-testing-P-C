// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '../../../shared/types';
import type { Timeline } from '../lib/timeline';

const api = vi.hoisted(() => ({ pegaPlanGenerate: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('../hooks/useMedia', () => ({ useMedia: () => true }));
vi.mock('../hooks/usePegaProject', () => ({ usePegaPlan: () => ({ plan: { state: 'none', text: null }, error: '', reload: () => undefined }) }));
vi.mock('./Conversation', () => ({ Conversation: () => <div>the chat</div> }));
vi.mock('./PegaPage', () => ({ PegaGraphPanel: () => <div>graph</div> }));
vi.mock('./PegaFactsPanel', () => ({ PegaFactsPanel: () => null }));
vi.mock('./PegaChecksPanel', () => ({ PegaChecksPanel: () => null }));
vi.mock('./PegaBuildPanel', () => ({ PegaBuildPanel: () => null }));
vi.mock('./RenameTitle', () => ({ RenameTitle: () => <span>Name</span> }));
vi.mock('./Passage', () => ({ Passage: () => <nav>steps</nav> }));

const { PegaWorkspace } = await import('./PegaWorkspace');
const detail = { summary: { slug: 'hsbc', name: 'HSBC', engine: 'pega-camunda7', pegaTarget: 'pega-camunda7' }, stages: [{ id: 'graph', label: 'Graph', status: 'done' }], files: [], approval: null } as unknown as ProjectDetail;
const timeline = { items: [], run: 'idle' } as unknown as Timeline;
afterEach(cleanup);

describe('asking for the implementation plan', () => {
  it('sends one request even when the button is pressed twice before the first one is answered', () => {
    let finish: () => void = () => undefined;
    api.pegaPlanGenerate.mockReset();
    api.pegaPlanGenerate.mockReturnValue(new Promise<{ started: boolean }>((r) => { finish = () => r({ started: true }); }));
    render(<PegaWorkspace slug="hsbc" detail={detail} timeline={timeline} connected reload={async () => undefined} building={false} />);
    const button = screen.getByRole('button', { name: 'Write the implementation plan' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.pegaPlanGenerate).toHaveBeenCalledTimes(1);
    finish();
  });
});
