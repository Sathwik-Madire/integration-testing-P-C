// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaStatus: vi.fn(), pegaGraph: vi.fn(), pegaPlan: vi.fn() }));
vi.mock('../api/client', () => ({ api, ApiError: class extends Error {} }));

import { usePegaGraph, usePegaPlan, usePegaStatus } from './usePegaProject';

const done = { state: 'done', hasGraph: true, log: [] };
const graph = { workflows: [{ id: 'a', flow_name: 'A', nodes: [], edges: [] }] };

beforeEach(() => {
  vi.clearAllMocks();
  api.pegaStatus.mockResolvedValue(done);
  api.pegaGraph.mockResolvedValue(graph);
  api.pegaPlan.mockResolvedValue({ state: 'review', text: '# Plan' });
});

describe('Pega project data survives leaving and returning to a step', () => {
  it('shows the last graph at once when the panel is shown again', async () => {
    const first = renderHook(() => { const s = usePegaStatus('loan'); return { s, g: usePegaGraph('loan', s.status) }; });
    await waitFor(() => expect(first.result.current.g.graph).toEqual(graph));
    first.unmount();
    const again = renderHook(() => { const s = usePegaStatus('loan'); return { s, g: usePegaGraph('loan', s.status) }; });
    // No waiting: the very first render already holds the status and the graph.
    expect(again.result.current.s.status).toEqual(done);
    expect(again.result.current.g.graph).toEqual(graph);
  });

  it('shows the last plan at once and says why when the status cannot be read', async () => {
    const first = renderHook(() => usePegaPlan('loan', false));
    await waitFor(() => expect(first.result.current.plan?.text).toBe('# Plan'));
    first.unmount();
    expect(renderHook(() => usePegaPlan('loan', false)).result.current.plan?.text).toBe('# Plan');
    api.pegaStatus.mockRejectedValue(new Error('down'));
    const failing = renderHook(() => usePegaStatus('other'));
    await waitFor(() => expect(failing.result.current.error).not.toBe(''));
    expect(failing.result.current.status).toBeNull();
  });
});
