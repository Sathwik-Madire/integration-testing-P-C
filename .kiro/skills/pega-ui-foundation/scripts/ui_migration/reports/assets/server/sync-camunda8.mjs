// Camunda 8 -> reporting projection (Orchestration Cluster REST API v2, 8.6+ - verify paths for your version).
//   node sync-camunda8.mjs --process <bpmnProcessId> --class <Pega case class>
// Env: CAMUNDA8_URL (e.g. http://localhost:8080), CAMUNDA8_TOKEN (bearer, if secured), PG* , MODEL
// For continuous updates prefer an exporter or a job worker at each stage that writes the same row.
import pg from 'pg';
import { loadModel, upsertCase } from './projection.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const base = (process.env.CAMUNDA8_URL || 'http://localhost:8080').replace(/\/$/, '');
const id = arg('process');
const cls = arg('class');
if (!id || !cls) { console.error('usage: --process <bpmnProcessId> --class <Pega class>'); process.exit(2); }

const post = async (p, body) => {
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.CAMUNDA8_TOKEN) headers.Authorization = `Bearer ${process.env.CAMUNDA8_TOKEN}`;
  const r = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`);
  return r.json();
};
const pool = new pg.Pool();
const model = loadModel(process.env.MODEL || '../reporting_model.json');

let after;
for (;;) {
  const res = await post('/v2/process-instances/search', { filter: { processDefinitionId: id }, page: { limit: 100, ...(after ? { after } : {}) } });
  const items = res.items || [];
  if (!items.length) break;
  for (const inst of items) {
    const vr = await post('/v2/variables/search', { filter: { processInstanceKey: inst.processInstanceKey }, page: { limit: 1000 } });
    const v = {};
    (vr.items || []).forEach((x) => { try { v[x.name] = JSON.parse(x.value); } catch { v[x.name] = x.value; } });
    await upsertCase(pool, model, cls, { key: inst.processInstanceKey, businessKey: null, start: inst.startDate, end: inst.endDate, state: inst.state }, v);
  }
  after = res.page && res.page.endCursor;
  if (!after) break;
}
await pool.end();
console.log('camunda8 sync done');
