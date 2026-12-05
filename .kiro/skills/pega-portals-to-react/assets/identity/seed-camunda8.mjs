// Create the migrated roles / groups / memberships / authorizations in Camunda 8.8+ (Orchestration Cluster REST API v2).
//   node seed-camunda8.mjs camunda8.json [--dry-run]
// Env: CAMUNDA8_URL (e.g. http://localhost:8080), CAMUNDA8_TOKEN (bearer, if secured)
// Camunda 8.6 / 8.7: identity lives in Identity/Keycloak - create the same roles/groups there from camunda8.json.
// Verify the endpoint paths and permission names against the API reference of your cluster version.
import fs from 'node:fs';

const file = process.argv[2] || 'camunda8.json';
const dry = process.argv.includes('--dry-run');
const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
const base = (process.env.CAMUNDA8_URL || 'http://localhost:8080').replace(/\/$/, '');
const headers = { 'Content-Type': 'application/json' };
if (process.env.CAMUNDA8_TOKEN) headers.Authorization = `Bearer ${process.env.CAMUNDA8_TOKEN}`;

async function call(method, path, body) {
  if (dry) { console.log('[dry-run]', method, path, body ? JSON.stringify(body) : ''); return; }
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (r.ok) return;
  const t = await r.text();
  if (r.status === 409 || /already exists/i.test(t)) { console.log('exists:', path); return; }
  throw new Error(`${method} ${path} -> ${r.status} ${t}`);
}

for (const r of seed.roles) await call('POST', '/v2/roles', r);
for (const g of seed.groups) await call('POST', '/v2/groups', g);
for (const rg of seed.role_groups || []) await call('PUT', `/v2/roles/${encodeURIComponent(rg.roleId)}/groups/${encodeURIComponent(rg.groupId)}`);
for (const m of seed.memberships || []) await call('PUT', `/v2/groups/${encodeURIComponent(m.group)}/users/${encodeURIComponent(m.user)}`);
for (const a of seed.authorizations) await call('POST', '/v2/authorizations', a);
console.log('camunda8 identity seeded');
