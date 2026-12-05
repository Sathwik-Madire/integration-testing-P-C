import React, { useState, Suspense, lazy } from 'react';
import ReportChart from './ReportChart';
import { CHART_LIB } from './chartLib';
import ReportTable from './ReportTable';
import { useReport } from './useReport';
import { usePalette } from './palette';
import { CASE_STATUSES } from './reports';

// Plotly is loaded only when used, so Recharts-only apps never need plotly.js installed.
const ReportChartPlotly = lazy(() => import('./ReportChartPlotly'));

/**
 * One migrated Pega report: title, Pega filter captions, parameter inputs, chart (when Pega had one) + table toggle.
 *   spec       REPORTS.<id>
 *   rows       optional - pass rows yourself instead of calling the API
 *   renderer   'recharts' | 'plotly' (default: CHART_LIB in chartLib.js)
 *   chartMode  'pega'   : draw the chart only if it was ENABLED in Pega (faithful default)
 *              'always' : draw any chart Pega defined, even if disabled there
 *              'never'  : table only
 */
export default function ReportView({ spec, rows: given, chartMode = 'pega', renderer = CHART_LIB, params: initial = {}, apiBase = '/api', chartWidth }) {
  const pal = usePalette();
  const [params, setParams] = useState(initial);
  const needed = (spec.parameters || []).filter((p) => p.name);
  const ready = needed.every((p) => !p.required || params[p.name]);
  const api = useReport(spec.id, params, { base: apiBase, enabled: !given && ready });
  const rows = given || api.rows;
  const hasChart = spec.chart && spec.chart.kind !== 'table' && spec.kind === 'summary'
    && (chartMode === 'always' || (chartMode === 'pega' && spec.chart.enabled));
  const [showTable, setShowTable] = useState(!hasChart);
  return (
    <section style={{ background: pal.surface, color: pal.text, border: `1px solid ${pal.grid}`, borderRadius: 8, padding: 16 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>{spec.label}</h3>
        {hasChart && (
          <button type="button" onClick={() => setShowTable(!showTable)} aria-pressed={showTable}>
            {showTable ? 'Show chart' : 'Show table'}
          </button>
        )}
      </header>
      {(spec.filters || []).some((f) => f.caption) && (
        <p style={{ margin: '6px 0', color: pal.textMuted, fontSize: 13 }}>
          {(spec.filters || []).filter((f) => f.caption).map((f) => f.caption).join(' · ')}
        </p>
      )}
      {needed.length > 0 && (
        <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0' }} onSubmit={(e) => e.preventDefault()}>
          {needed.map((p) => (
            <label key={p.name} style={{ fontSize: 13 }}>
              {p.description || p.name}{' '}
              <input value={params[p.name] || ''} onChange={(e) => setParams({ ...params, [p.name]: e.target.value })} />
            </label>
          ))}
        </form>
      )}
      {api.error && <p role="alert">{api.error}</p>}
      {api.loading && !given ? <p style={{ color: pal.textMuted }}>Loading…</p>
        : (hasChart && !showTable
          ? (renderer === 'plotly'
            ? <Suspense fallback={<p style={{ color: pal.textMuted }}>Loading chart…</p>}>
                <ReportChartPlotly spec={spec} rows={rows} seriesOrder={CASE_STATUSES} width={chartWidth} />
              </Suspense>
            : <ReportChart spec={spec} rows={rows} seriesOrder={CASE_STATUSES} width={chartWidth} />)
          : <ReportTable spec={spec} rows={rows} />)}
    </section>
  );
}
