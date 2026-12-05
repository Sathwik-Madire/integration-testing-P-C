// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPerson, openFromLink, studioFetch } from '../api/person';
import { PersonNotice } from './PersonNotice';

/** A Studio that knows one value; everything else is a browser page it does not recognise (`restarted`: it knows none of this page's). */
function studio(options: { shown?: boolean; restarted?: boolean } = {}) {
  const known = options.restarted ? 'a-value-of-the-new-start' : 'value-of-this-browser';
  const sent: { url: string; header: string | undefined; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const header = (init?.headers as Record<string, string> | undefined)?.['x-orkest-person'];
    sent.push({ url, header, body: init?.body });
    if (url === '/api/person/open') return Response.json({ header: 'value-of-this-browser' });
    if (url === '/api/person/link') return Response.json({ shown: options.shown ?? true });
    if (url === '/api/person') return Response.json({ proven: header === known });
    return new Response('{}', header === known ? { status: 200 } : { status: 401, headers: { 'x-orkest-person': 'missing' } });
  }));
  return sent;
}

afterEach(async () => {
  // Leaves the page recognised, so the next test starts without the notice.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ proven: true })));
  await act(() => checkPerson());
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('the proof on the page', () => {
  it('uses the code of the link once, takes it out of the address, and sends the value from then on, also after a reload', async () => {
    const sent = studio();
    window.location.hash = '#open=abc_DEF-123';
    await openFromLink();
    expect(window.location.hash).toBe('#/');
    expect(sent[0]).toMatchObject({ url: '/api/person/open', body: JSON.stringify({ code: 'abc_DEF-123' }) });
    expect(localStorage.getItem('orkest.person')).toBe('value-of-this-browser');
    expect((await studioFetch('/api/settings', { method: 'PUT' })).status).toBe(200);
    expect(sent.at(-1)?.header).toBe('value-of-this-browser');
  });

  it('says nothing while Studio recognises the page', () => {
    studio();
    render(<PersonNotice />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what to do when a change is refused, and can ask for the link again', async () => {
    const sent = studio({ restarted: true });
    render(<PersonNotice />);
    await act(() => studioFetch('/api/settings', { method: 'PUT' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Go to the window where you started Studio and open the link it shows.');
    await userEvent.click(screen.getByRole('button', { name: 'Show the link again' }));
    expect(sent.at(-1)?.url).toBe('/api/person/link');
    expect(await screen.findByRole('status')).toHaveTextContent('A link is now in the window where you started Studio.');
  });

  it('says to start Studio from a terminal window when it has no window to show the link in', async () => {
    studio({ shown: false, restarted: true });
    render(<PersonNotice />);
    await act(() => checkPerson());
    await userEvent.click(screen.getByRole('button', { name: 'Show the link again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('start it again from a terminal window');
  });
});
