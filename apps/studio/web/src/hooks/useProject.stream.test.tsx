// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ project: vi.fn() }));
const ticket = vi.hoisted(() => ({ withTicket: vi.fn() }));
vi.mock('../api/client', () => ({ api, eventsUrl: (slug: string) => `/api/projects/${slug}/events` }));
vi.mock('../api/ticket', () => ticket);

import { useProject } from './useProject';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: { lastEventId: string; data: string }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  api.project.mockResolvedValue({ summary: { slug: 'loan' }, stages: [] });
  let n = 0;
  ticket.withTicket.mockImplementation(async (address: string) => `${address}&ticket=t${++n}`);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('the live stream of a project', () => {
  it('opens with a ticket, and after it ends opens again with a new ticket from the last event it saw', async () => {
    const { unmount } = renderHook(() => useProject('loan'));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    expect(FakeEventSource.instances[0].url).toBe('/api/projects/loan/events?after=0&ticket=t1');
    act(() => FakeEventSource.instances[0].onmessage?.({ lastEventId: '7', data: JSON.stringify({ type: 'message', id: 'a', role: 'assistant', text: 'hi', at: '2026-01-01T00:00:00Z' }) }));
    act(() => FakeEventSource.instances[0].onerror?.());
    expect(FakeEventSource.instances[0].closed).toBe(true);
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 4000 });
    // A new single-use ticket, and no event is asked for twice.
    expect(FakeEventSource.instances[1].url).toBe('/api/projects/loan/events?after=7&ticket=t2');
    unmount();
    expect(FakeEventSource.instances[1].closed).toBe(true);
  });

  it('does not open again once the page left, and keeps trying when no ticket is given', async () => {
    ticket.withTicket.mockRejectedValueOnce(new Error('no ticket'));
    const { unmount, result } = renderHook(() => useProject('loan'));
    await waitFor(() => expect(result.current.connected).toBe(false));
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1), { timeout: 4000 });
    unmount();
    await new Promise((r) => setTimeout(r, 50));
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
