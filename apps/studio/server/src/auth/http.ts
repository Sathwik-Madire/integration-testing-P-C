import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AuthConfig } from './config.js';

/** Why a sign-in step was refused: `message` is for the person in plain words, `detail` for the technical reader. Neither ever holds a token. */
export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode, message: string, readonly detail?: string) {
    super(message);
  }
}
export type AuthErrorCode = 'UNREACHABLE' | 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'NO_ROLE' | 'LOGIN_FAILED' | 'UNKNOWN_KEY' | 'TOO_MANY' | 'BUSY';

export const UNREACHABLE_MESSAGE = 'Orkest-AI cannot reach the sign-in service.';

export interface HttpRequest { url: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; headers?: Record<string, string>; body?: string; /** Ends the call at the absolute deadline, whatever the other side does. */ signal?: AbortSignal }
export interface HttpResult { status: number; body: string }
/** How Studio talks to the identity provider. Tests supply their own; the real one checks the certificate against the configured authority file. */
export type Transport = (request: HttpRequest) => Promise<HttpResult>;

/** Largest answer read from the identity provider. */
const MAX_BYTES = 1024 * 1024;

/** The real transport: node's own https client with the private authority file as the only trusted authority. Never follows a redirect. */
export function realTransport(cfg: Pick<AuthConfig, 'caFile' | 'requestTimeoutSeconds'>): Transport {
  // Read now, so a configured file that is missing or unreadable fails when Studio starts, not at the first sign-in.
  const ca = cfg.caFile === null ? undefined : fs.readFileSync(cfg.caFile);
  return (request) =>
    new Promise<HttpResult>((resolve, reject) => {
      const url = new URL(request.url);
      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(url, { method: request.method, headers: request.headers, timeout: cfg.requestTimeoutSeconds * 1000, signal: request.signal ?? AbortSignal.timeout(cfg.requestTimeoutSeconds * 1000), ...(url.protocol === 'https:' && ca ? { ca } : {}) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) return void req.destroy(new Error('answer too large'));
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', reject);
      if (request.body !== undefined) req.write(request.body);
      req.end();
    });
}

/**
 * Sends a request and turns any failure to connect into the one plain "cannot reach" error. The deadline is absolute: it counts from the start of the call and
 * ends it even when the other side sends a byte now and then (the socket's own idle timeout alone would not), and even for a transport that ignores the signal.
 */
export async function send(transport: Transport, request: HttpRequest, timeoutSeconds: number): Promise<HttpResult> {
  const signal = AbortSignal.timeout(timeoutSeconds * 1000);
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('the deadline passed'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([transport({ ...request, signal }), deadline]);
  } catch (error) {
    throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, error instanceof Error ? error.message : 'request failed');
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function parseJson(result: HttpResult, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(result.body);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // falls through to the error below
  }
  throw new AuthError('UNREACHABLE', UNREACHABLE_MESSAGE, `${what} did not answer with JSON (status ${result.status})`);
}
