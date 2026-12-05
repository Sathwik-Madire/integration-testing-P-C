// Camunda 7 -> reporting projection (polling the History REST API).
//   node sync-camunda7.mjs --process <processDefinitionKey> --class <Pega case class> [--since 2026-01-01T00:00:00.000+0000]
// Env: CAMUNDA7_URL (default http://localhost:8080/engine-rest), PG* (standard pg connection variables), MODEL (reporting_model.json path)
// For real-time updates prefer a Java ExecutionListener / history event handler that writes the same row; this poller is the simple start.
import pg from 'pg';
import { loadModel, upsertCase } from './projection.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const base = (process.env.CAMUNDA7_URL || 'http://localhost:8080/engine-rest').replace(/\/$/, '');
const key = arg('process');
const cls = arg('class');
if (!key || !cls) { console.error('usage: --process <key> --class <Pega class>'); process.exit(2); }

const get = async (p) => { const r = await fetch(base + p); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r.json(); };
const pool = new pg.Pool();
const model = loadModel(process.env.MODEL || '../reporting_model.json');

let first = 0;
const page = 200;
for (;;) {
  const q = new URLSearchParams({ processDefinitionKey: key, firstResult: String(first), maxResults: String(page) });
  if (arg('since')) q.set('startedAfter', arg('since'));
  const instances = await get(`/history/process-instance?${q}`);
  if (!instances.length) break;
  const ids = instances.map((i) => i.id).join(',');
  const vars = await get(`/history/variable-instance?processInstanceIdIn=${ids}&deserializeValues=false&maxResults=10000`);
  for (const inst of instances) {
    const v = {};
    vars.filter((x) => x.processInstanceId === inst.id).forEach((x) => {
      let val = x.value;
      if (x.type === 'Json' || x.type === 'Object') { try { val = JSON.parse(x.value); } catch { /* keep */ } }
      v[x.name] = val;
    });
    await upsertCase(pool, model, cls, { key: inst.id, businessKey: inst.businessKey, start: inst.startTime, end: inst.endTime, state: inst.state }, v);
  }
  first += page;
}
await pool.end();
console.log('camunda7 sync done');
