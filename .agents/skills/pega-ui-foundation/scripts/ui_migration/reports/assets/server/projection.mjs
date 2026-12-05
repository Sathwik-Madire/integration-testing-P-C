// Shared by sync-camunda7.mjs / sync-camunda8.mjs: write one case (process instance + its variables) into the
// reporting table that reporting_model.json maps the Pega case class to. Variables keep their Pega names
// (pyStatusWork, Amount, ...), so the same mapping that built the SQL also fills the table.
import fs from 'node:fs';

export function loadModel(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function tableFor(model, pegaClass) {
  const c = model.classes[pegaClass];
  if (!c) throw new Error(`Pega class ${pegaClass} not in reporting_model.json`);
  return c;
}

/** instance: { key, businessKey, start, end, state } ; vars: { name: value } */
export async function upsertCase(pool, model, pegaClass, instance, vars) {
  const c = tableFor(model, pegaClass);
  const row = { process_instance_key: String(instance.key) };
  for (const [prop, col] of Object.entries(c.columns)) {
    const v = prop.split('.').reduce((o, k) => (o == null ? undefined : o[k]), vars);
    if (v !== undefined) row[col] = typeof v === 'object' && v !== null ? JSON.stringify(v) : v;
  }
  // Pega system properties -> engine facts when the process did not set them
  const known = new Set(Object.values(c.columns));
  row.case_id ??= vars.pyID ?? instance.businessKey ?? String(instance.key);
  if (known.has('created_at')) row.created_at ??= instance.start;
  if (known.has('updated_at')) row.updated_at ??= instance.end || new Date().toISOString();
  if (known.has('status')) row.status ??= instance.state;
  const cols = Object.keys(row);
  const sql = `INSERT INTO ${c.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
    ON CONFLICT (case_id) DO UPDATE SET ${cols.filter((x) => x !== 'case_id').map((x) => `${x} = EXCLUDED.${x}`).join(', ')}`;
  await pool.query(sql, cols.map((k) => row[k]));
}
