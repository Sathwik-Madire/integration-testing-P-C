// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '../../../shared/types';
import type { Timeline } from '../lib/timeline';

vi.mock('../hooks/useMedia', () => ({ useMedia: () => true }));
vi.mock('../hooks/usePegaProject', () => ({ usePegaPlan: () => ({ plan: null, error: '', reload: () => undefined }) }));
vi.mock('./Conversation', () => ({ Conversation: () => <div>the chat</div> }));
vi.mock('./PegaPage', () => ({ PegaGraphPanel: () => <div>graph</div> }));
vi.mock('./PegaFactsPanel', () => ({ PegaFactsPanel: () => null }));
vi.mock('./PegaBuildPanel', () => ({ PegaBuildPanel: () => null }));
vi.mock('./RenameTitle', () => ({ RenameTitle: () => <span>Name</span> }));
vi.mock('./Passage', () => ({ Passage: () => <nav>steps</nav> }));

const { PegaWorkspace } = await import('./PegaWorkspace');

const detail = {
  summary: { slug: 'hsbc', name: 'HSBC', engine: 'pega-camunda7', pegaTarget: 'pega-camunda7' },
  stages: [{ id: 'graph', label: 'Graph', status: 'done' }],
  files: [], approval: null,
} as unknown as ProjectDetail;
const timeline = { items: [], run: 'idle' } as unknown as Timeline;

describe('the Pega project page', () => {
  beforeEach(() => { try { localStorage.clear(); } catch { /* blocked */ } });

  it('has a Hide chat button that hides the chat for the whole screen, and a Show chat button that brings it back', async () => {
    render(<PegaWorkspace slug="hsbc" detail={detail} timeline={timeline} connected reload={async () => undefined} building={false} />);
    const chat = () => document.getElementById('pega-chat-panel') as HTMLElement;
    expect(chat().hidden).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(chat().hidden).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: /show chat/i }));
    expect(chat().hidden).toBe(false);
  });
});
