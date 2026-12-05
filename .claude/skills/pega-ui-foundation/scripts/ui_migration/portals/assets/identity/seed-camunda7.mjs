// Create the migrated groups / users / memberships / authorizations in Camunda 7 (REST API).
//   node seed-camunda7.mjs camunda7.json [--dry-run]
// Env: CAMUNDA7_URL (default http://localhost:8080/engine-rest), CAMUNDA7_AUTH ("user:password" for basic auth, optional)
// New users get a random initial password printed once (rotate it / use your SSO). Pega passwords are never migrated.
import fs from 'node:fs';
import crypto from 'node:crypto';

const file = process.argv[2] || 'camunda7.json';
const dry = process.argv.includes('--dry-run');
const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
const base = (process.env.CAMUNDA7_URL || 'http://localhost:8080/engine-rest').replace(/\/$/, '');
const headers = { 'Content-Type': 'application/json' };
if (process.env.CAMUNDA7_AUTH) headers.Authorization = `Basic ${Buffer.from(process.env.CAMUNDA7_AUTH).toString('base64')}`;

async function call(method, path, body, okIfExists = true) {
  if (dry) { console.log('[dry-run]', method, path, body ? JSON.stringify(body) : ''); return; }
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (r.ok) return;
  const t = await r.text();
  if (okIfExists && (r.status === 400 || r.status === 409) && /exist|duplicate|unique/i.test(t)) { console.log('exists:', path); return; }
  throw new Error(`${method} ${path} -> ${r.status} ${t}`);
}

for (const g of seed.groups) await call('POST', '/group/create', g);
for (const u of seed.users || []) {
  const password = crypto.randomBytes(12).toString('base64url');
  await call('POST', '/user/create', { profile: { id: u.id, firstName: u.firstName, lastName: u.lastName, email: u.email }, credentials: { password } });
  if (!dry) console.log(`user ${u.id} initial password: ${password}`);
}
for (const m of seed.memberships || []) await call('PUT', `/group/${encodeURIComponent(m.group)}/members/${encodeURIComponent(m.user)}`);
for (const a of seed.authorizations) await call('POST', '/authorization/create', a);
console.log('camunda7 identity seeded');
