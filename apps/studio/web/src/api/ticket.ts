import { studioFetch } from './person';

/**
 * Some requests are made by the browser itself and cannot carry a header (live updates, a download). For those Studio gives a ticket: single use, short
 * life, good for one GET of exactly this address (path and query). The address comes back with the ticket attached.
 *
 * Studio compares the ticket with the request target as plain text, so the address asked for and the address opened must be the same text apart from the
 * ticket: the query is sent as it is (not rebuilt, which could change its encoding) and the ticket is appended after it.
 */
export async function withTicket(url: string): Promise<string> {
  const target = new URL(url, window.location.origin);
  const address = `${target.pathname}${target.search}`;
  const response = await studioFetch('/api/auth/ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: address.replace(/^\/api/, '') }) });
  if (!response.ok) throw new Error('Studio did not give a ticket for this.');
  const { ticket } = (await response.json()) as { ticket?: unknown };
  if (typeof ticket !== 'string') throw new Error('Studio did not give a ticket for this.');
  return `${address}${target.search === '' ? '?' : '&'}ticket=${encodeURIComponent(ticket)}`;
}
