import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import { CentralConfigError } from './central-config.js';

/**
 * How Studio talks to the shared vault: HTTPS only, trusting only the certificate authority file it was given, no redirects, one absolute deadline for the
 * whole answer, and a cap on its size. The transport is injectable so a test can stand in for the network; the default one is node:https.
 */

export interface TransportRequest {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Aborts the whole exchange, answer included. */
  signal: AbortSignal;
  maxBytes: number;
}
export interface TransportResponse { status: number; body: string }
export type Transport = (request: TransportRequest) => Promise<TransportResponse>;

export type TransportFailure = 'timeout' | 'too-large' | 'untrusted' | 'network';

/** Why an exchange did not finish. It holds no text of the server, a header or a body. */
export class TransportError extends Error {
  constructor(readonly kind: TransportFailure) {
    super(`vault transport: ${kind}`);
  }
}

const CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The certificates of the authority file, as text. Anything else in the file (a key, a comment) is not passed on. */
export function loadCaFile(file: string): string {
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch { throw new CentralConfigError('The certificate authority file of the shared vault cannot be read. Check "central.caFile" in configuration/openbao.local.json.'); }
  const blocks = text.match(CERTIFICATE) ?? [];
  if (blocks.length === 0) throw new CentralConfigError('The certificate authority file of the shared vault holds no certificate. Check "central.caFile".');
  for (const block of blocks) {
    try { new X509Certificate(block); } catch { throw new CentralConfigError('The certificate authority file of the shared vault is damaged: one certificate in it cannot be read.'); }
  }
  return blocks.join('\n');
}

/** Whether `candidate` is on the configured origin over https, with no credentials. Anything else is refused before a request is made. */
export function isAllowedUrl(origin: string, candidate: string): boolean {
  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' && url.origin === origin && url.username === '' && url.password === '' && url.hash === '';
  } catch {
    return false;
  }
}

/** Security floor: no older protocol than this is spoken. */
const MIN_TLS = 'TLSv1.2';
const UNTRUSTED = /CERT|SIGNATURE|SELF_SIGNED|^ERR_TLS|ISSUER|ALTNAME/i;

export function httpsTransport(ca: string): Transport {
  return (request) => new Promise<TransportResponse>((resolve, reject) => {
    const url = new URL(request.url);
    if (url.protocol !== 'https:') { reject(new TransportError('untrusted')); return; }
    let finished = false;
    const end = (action: () => void): void => { if (!finished) { finished = true; action(); } };
    const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf-8');
    const outgoing = https.request({
      method: request.method,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port === '' ? 443 : Number(url.port),
      path: `${url.pathname}${url.search}`,
      headers: { ...request.headers, ...(body ? { 'Content-Length': String(body.length) } : {}) },
      ca,
      minVersion: MIN_TLS,
      rejectUnauthorized: true,
      agent: false,
      signal: request.signal,
    }, (res) => {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > request.maxBytes) { end(() => reject(new TransportError('too-large'))); res.destroy(); outgoing.destroy(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > request.maxBytes) { end(() => reject(new TransportError('too-large'))); res.destroy(); outgoing.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => end(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') })));
      res.on('error', () => end(() => reject(new TransportError(request.signal.aborted ? 'timeout' : 'network'))));
      res.on('aborted', () => end(() => reject(new TransportError(request.signal.aborted ? 'timeout' : 'network'))));
    });
    outgoing.on('error', (error: NodeJS.ErrnoException) => {
      end(() => reject(new TransportError(request.signal.aborted ? 'timeout' : UNTRUSTED.test(error.code ?? '') ? 'untrusted' : 'network')));
    });
    if (body) outgoing.write(body);
    outgoing.end();
  });
}
