import { withTicket } from '../api/ticket';

/** Hands a file the person asked for to the browser as a download. The file stays on their computer; nothing is sent anywhere. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Released after the click has been handled, so the download can start first.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Downloads a file the browser would fetch by itself (a link): the browser cannot send the session header, so Studio gives a single-use ticket for exactly
 * this address first. Nothing is downloaded when Studio gives none (the page is then sent to sign in).
 */
export async function downloadWithTicket(address: string, filename: string | null): Promise<void> {
  let url: string;
  try {
    url = await withTicket(address);
  } catch {
    return;
  }
  const link = document.createElement('a');
  link.href = url;
  if (filename) link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
}
