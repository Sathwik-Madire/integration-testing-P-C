// Express router that serves every migrated Pega report and report-backed data page from reports.sql.json.
//   GET /api/reports/:id?param=value      -> rows keyed by the spec keys (what ReportView expects)
//   GET /api/datapages/:name?param=value  -> rows for SurveyJS choicesByUrl / read-only tables (Pega D_ pages)
// Usage:
//   import express from 'express'; import pg from 'pg';
//   import { reportsRouter } from './reportsRouter.mjs';
//   const app = express(); app.use('/api', reportsRouter({ pool: new pg.Pool(), sqlFile: '../reports.sql.json', authorize: yourAuthMiddleware }));
// Authentication is required: pass `authorize` (an Express middleware that answers 401/403 itself, or calls next()). Pega report
// privileges (pySecurity) are NOT migrated automatically. A router without `authorize` refuses to start; for a local demo only,
// pass `allowAnonymous: true` on purpose.
import express from 'express';
import fs from 'node:fs';

/** ":name" placeholders -> "$1..$n" (skips PostgreSQL "::type" casts and quoted text). */
export function toPositional(sql, values) {
  const order = [];
  let out = '';
  let inStr = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") inStr = !inStr;
    if (!inStr && ch === ':' && sql[i - 1] !== ':' && sql[i + 1] !== ':' && /[A-Za-z_]/.test(sql[i + 1] || '')) {
      const m = /^[A-Za-z_]\w*/.exec(sql.slice(i + 1));
      let idx = order.indexOf(m[0]);
      if (idx < 0) { order.push(m[0]); idx = order.length - 1; }
      out += `$${idx + 1}`;
      i += m[0].length;
      continue;
    }
    out += ch;
  }
  return { text: out, values: order.map((n) => values[n]), names: order };
}

export function reportsRouter({ pool, sqlFile, maxRows = 5000, authorize, allowAnonymous = false }) {
  if (typeof authorize !== 'function' && allowAnonymous !== true) {
    throw new Error('reportsRouter: pass `authorize` (an authentication middleware), or allowAnonymous: true for a local demo only');
  }
  const defs = JSON.parse(fs.readFileSync(sqlFile, 'utf8'));
  const router = express.Router();
  if (typeof authorize === 'function') router.use(authorize);
  const run = (table) => async (req, res) => {
    const key = req.params.id || req.params.name;
    // Own keys only: a name such as "__proto__" or "constructor" must be an unknown report, not a lookup into Object.prototype.
    const def = typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
    if (!def || !Array.isArray(def.params) || typeof def.sql !== 'string') return res.status(404).json({ error: 'unknown report' });
    const missing = def.params.filter((p) => req.query[p] === undefined || req.query[p] === '');
    if (missing.length) return res.status(400).json({ error: `missing parameter(s): ${missing.join(', ')}` });
    const q = toPositional(def.sql, req.query);
    try {
      const r = await pool.query(q.text, q.values);
      return res.json(r.rows.slice(0, maxRows));
    } catch (e) {
      return res.status(500).json({ error: String(e.message || e) });
    }
  };
  router.get('/reports/:id', run(defs.reports));
  router.get('/datapages/:name', run(defs.data_pages || {}));
  return router;
}
