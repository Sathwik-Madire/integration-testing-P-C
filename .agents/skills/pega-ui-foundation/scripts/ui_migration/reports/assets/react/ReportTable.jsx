import React, { useMemo, useState } from 'react';
import { usePalette } from './palette';

/** Columns shown for a spec: summary = group-by + aggregates; list = visible columns (Pega audit .px/.pz hidden unless asked). */
export function columnsOf(spec, includeAudit = false) {
  if (spec.kind === 'summary') return [...(spec.group_by || []), ...(spec.aggregates || []).map((a) => ({ ...a, numeric: true }))];
  return (spec.columns || []).filter((c) => !c.hidden && (includeAudit || !/^\.(px|pz)/.test(c.field || '') || /pxCreateDateTime|pxUpdateDateTime/.test(c.field)));
}

const fmtCell = (v) => {
  if (v == null) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).toLocaleString();
  return String(v);
};

/** Accessible table view of any migrated report (also the fallback when a chart cannot be drawn). */
export default function ReportTable({ spec, rows = [], includeAudit = false, pageSize }) {
  const pal = usePalette();
  const cols = columnsOf(spec, includeAudit);
  const size = Number(pageSize || spec.page_size || 50);
  const [sort, setSort] = useState((spec.sort || [])[0] || null);
  const [page, setPage] = useState(0);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const dir = String(sort.direction || 'ASC').startsWith('DESC') ? -1 : 1;
    return [...rows].sort((a, b) => (a[sort.key] > b[sort.key] ? dir : a[sort.key] < b[sort.key] ? -dir : 0));
  }, [rows, sort]);
  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const view = sorted.slice(page * size, page * size + size);
  const th = { textAlign: 'left', padding: '6px 10px', borderBottom: `1px solid ${pal.grid}`, color: pal.textMuted, fontWeight: 600, cursor: 'pointer' };
  const td = { padding: '6px 10px', borderBottom: `1px solid ${pal.grid}`, color: pal.text };
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 14 }}>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.key} style={{ ...th, textAlign: c.numeric ? 'right' : 'left' }} aria-sort={sort && sort.key === c.key ? (sort.direction === 'DESC' ? 'descending' : 'ascending') : 'none'}
                onClick={() => setSort({ key: c.key, direction: sort && sort.key === c.key && sort.direction === 'ASC' ? 'DESC' : 'ASC' })}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {view.map((r, i) => (
            <tr key={i}>{cols.map((c) => <td key={c.key} style={{ ...td, textAlign: c.numeric ? 'right' : 'left' }}>{fmtCell(r[c.key])}</td>)}</tr>
          ))}
          {!view.length && <tr><td colSpan={cols.length} style={{ ...td, color: pal.textMuted }}>No rows</td></tr>}
        </tbody>
      </table>
      {pages > 1 && (
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
          <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span style={{ color: pal.textMuted }}>{page + 1} / {pages}</span>
          <button type="button" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}
