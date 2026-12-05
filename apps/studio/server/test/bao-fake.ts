// A stand-in for the OpenBao HTTP API, answering with the status codes and shapes a real 2.7.3 server gave (key-value version 2 with check-and-set,
// sealed and uninitialised answers, a refused token). Nothing here reaches the network: it is a fetch function.
import { BaoClient, loadBaoConfig } from '../src/openbao/client.js';
import { SecretStore } from '../src/openbao/store.js';

export const FAKE_TOKEN = 'fake-studio-token';
export const FAKE_ADDRESS = 'http://127.0.0.1:1';

/** A store that already holds `initial`, as if it had been read from the fake: for code that reads values without a request in front of it. */
export function seededStore(initial: Record<string, Record<string, string>>): SecretStore {
  const store = fakeBao(initial).store();
  const held = (store as unknown as { cache: Map<string, Map<string, string>> }).cache;
  for (const [name, values] of Object.entries(initial)) held.set(name, new Map(Object.entries(values)));
  (store as unknown as { state: string }).state = 'ready';
  return store;
}

export function fakeBao(initial: Record<string, Record<string, string>> = {}) {
  const config = loadBaoConfig({ BAO_ADDR: FAKE_ADDRESS });
  const data = new Map(Object.entries(initial).map(([name, values]) => [name, { values: { ...values }, version: 1 }]));
  const state = { up: true, initialized: true, sealed: false, mounted: true, token: FAKE_TOKEN };
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const answer = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (!state.up) throw new TypeError('fetch failed');
    const path = new URL(String(input)).pathname.replace(/^\/v1\//, '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as { data?: Record<string, string>; options?: { cas?: number } }) : undefined;
    calls.push({ method, path, body });
    if (path === 'sys/seal-status') return answer(200, { initialized: state.initialized, sealed: state.sealed, t: 2, n: 3, progress: 0 });
    if (!state.initialized || state.sealed) return answer(503, { errors: ['Vault is sealed'] });
    const token = new Headers(init.headers).get('X-Vault-Token');
    if (token !== state.token) return answer(403, { errors: ['permission denied'] });
    if (path === 'auth/token/lookup-self' || path === 'auth/token/renew-self') return answer(200, { data: { policies: ['default', config.policyName] } });
    const prefix = `${config.mount}/data/`;
    if (!path.startsWith(prefix)) return answer(403, { errors: ['permission denied'] });
    if (!state.mounted) return answer(404, { errors: [`no handler for route "${path}". route entry not found.`] });
    const name = path.slice(prefix.length);
    const held = data.get(name);
    if (method === 'GET') return held ? answer(200, { data: { data: held.values, metadata: { version: held.version } } }) : answer(404, { errors: [] });
    if (body?.options?.cas !== undefined && body.options.cas !== (held?.version ?? 0)) return answer(400, { errors: ['check-and-set parameter did not match the current version'] });
    data.set(name, { values: { ...(body?.data ?? {}) }, version: (held?.version ?? 0) + 1 });
    return answer(200, { data: { version: data.get(name)!.version } });
  }) as typeof fetch;
  const client = new BaoClient(config, FAKE_TOKEN, fetchImpl);
  return {
    config, client, fetchImpl, state, calls,
    /** What the fake holds for one name. */
    saved: (name: string): Record<string, string> => data.get(name)?.values ?? {},
    /** A change made behind the client's back. */
    put: (name: string, values: Record<string, string>) => data.set(name, { values: { ...values }, version: (data.get(name)?.version ?? 0) + 1 }),
    store: (always: string[] = []) => new SecretStore(client, always, { cacheMs: 0 }),
  };
}
