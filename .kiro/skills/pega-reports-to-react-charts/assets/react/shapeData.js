// Renderer-independent: turns report rows into chart-ready data. Used by the Recharts AND the Plotly renderer (no UI imports here).
export const MAX_SERIES = 8;          // more series fold into "Other"
const MAX_SERIES_SCATTER = 3;  // all-pairs colour separation only holds for 3

/** Rows from the report API -> chart data. Pivots a 2nd group-by into one column per series value. */
export function shapeData(spec, rows, seriesOrder = []) {
  const c = spec.chart || {};
  const cat = c.category;
  const values = c.values && c.values.length ? c.values : (spec.aggregates || []).map((a) => a.key);
  if (!c.series_by) return { data: rows, series: values, cat };
  const val = values[0];
  const totals = new Map();
  rows.forEach((r) => totals.set(r[c.series_by], (totals.get(r[c.series_by]) || 0) + Number(r[val] || 0)));
  let names = [...totals.keys()];
  names.sort((a, b) => {
    const ia = seriesOrder.indexOf(a); const ib = seriesOrder.indexOf(b);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) || totals.get(b) - totals.get(a);
  });
  const limit = c.kind === 'scatter' || c.kind === 'bubble' ? MAX_SERIES_SCATTER : MAX_SERIES;
  const keep = new Set(names.slice(0, names.length > limit ? limit - 1 : limit));
  const byCat = new Map();
  rows.forEach((r) => {
    const k = r[cat];
    const s = keep.has(r[c.series_by]) ? r[c.series_by] : 'Other';
    const o = byCat.get(k) || { [cat]: k };
    o[s] = (o[s] || 0) + Number(r[val] || 0);
    byCat.set(k, o);
  });
  const series = [...keep];
  if (names.length > keep.size) series.push('Other');
  return { data: [...byCat.values()], series, cat };
}
