import { useEffect, useState } from 'react';

/** Fetch rows for a migrated report from server/reportsRouter.mjs: GET {base}/reports/{id}?param=value */
export function useReport(id, params = {}, { base = '/api', enabled = true } = {}) {
  const [state, setState] = useState({ rows: [], loading: enabled, error: null });
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')).toString();
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    fetch(`${base}/reports/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`, { headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : r.text().then((t) => Promise.reject(new Error(t || r.statusText)))))
      .then((rows) => live && setState({ rows, loading: false, error: null }))
      .catch((e) => live && setState({ rows: [], loading: false, error: String(e.message || e) }));
    return () => { live = false; };
  }, [id, qs, base, enabled]);
  return state;
}
