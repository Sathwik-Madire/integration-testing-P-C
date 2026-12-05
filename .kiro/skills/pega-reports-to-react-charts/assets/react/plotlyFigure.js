// Pure mapper: migrated Pega report spec + API rows -> Plotly figure(s). No DOM, no React component, no plotly import:
// it can be unit-tested in Node and reused by any Plotly host (react-plotly.js, Dash, plotly.js directly).
// It follows the same rules as ReportChart.jsx (Recharts): same data shaping, same palette, same "never two y-axes" rule.
import { shapeData } from './shapeData';
import { colorFor } from './palette';

const labelOf = (spec, key) => {
  const a = (spec.aggregates || []).find((x) => x.key === key) || (spec.group_by || []).find((x) => x.key === key);
  return a ? a.label : key;
};

const baseLayout = (pal, height) => ({
  height,
  paper_bgcolor: pal.surface,
  plot_bgcolor: pal.surface,
  font: { color: pal.text, size: 12 },
  margin: { t: 24, r: 16, b: 48, l: 56 },
  xaxis: { gridcolor: pal.grid, linecolor: pal.axis, tickfont: { color: pal.textMuted }, automargin: true },
  yaxis: { gridcolor: pal.grid, linecolor: pal.axis, tickfont: { color: pal.textMuted }, automargin: true },
  legend: { font: { color: pal.text } },
  hoverlabel: { bgcolor: pal.surface, font: { color: pal.text }, bordercolor: pal.grid },
});

const CONFIG = { displaylogo: false, responsive: true };

/**
 * One figure for a spec whose chart shows ONE kind of measure (or one series set).
 * @returns {{data:Array, layout:Object, config:Object, kind:string}|null}  null when there is nothing to draw
 */
export function plotlyFigure(spec, rows, { pal, seriesOrder = [], height } = {}) {
  const c = spec.chart || {};
  if (!pal) throw new Error('plotlyFigure: pal (palette) is required');
  if (!c.kind || c.kind === 'table' || !rows || !rows.length) return null;
  const h = height || Math.min(Number(c.height) || 320, 420);
  const { data: shaped, series, cat } = shapeData(spec, rows, seriesOrder);
  const order = c.series_by ? [...seriesOrder, ...series.filter((s) => !seriesOrder.includes(s))] : series;
  const color = (s, i) => (c.series_by ? colorFor(s, order, pal) : pal.series[i % pal.series.length]);
  const xs = shaped.map((r) => r[cat]);
  const col = (s) => shaped.map((r) => Number(r[s] || 0));
  const layout = baseLayout(pal, h);
  layout.showlegend = series.length >= 2;
  let data;

  if (c.kind === 'bar' || c.kind === 'combo') {
    const horizontal = c.orientation === 'horizontal';
    const stacked = c.stacked || c.percent;
    data = series.map((s, i) => {
      const asLine = c.kind === 'combo' && i > 0;
      const t = { name: labelOf(spec, s), marker: { color: color(s, i) } };
      if (asLine) {
        return { ...t, type: 'scatter', mode: 'lines+markers', x: xs, y: col(s), line: { color: color(s, i), width: 2 } };
      }
      return horizontal ? { ...t, type: 'bar', orientation: 'h', y: xs, x: col(s) } : { ...t, type: 'bar', x: xs, y: col(s) };
    });
    layout.barmode = stacked ? 'stack' : 'group';
    if (c.percent) layout.barnorm = 'percent';
    if (horizontal) layout.yaxis = { ...layout.yaxis, autorange: 'reversed' };
  } else if (c.kind === 'line' || c.kind === 'spark') {
    const spark = c.kind === 'spark';
    data = series.map((s, i) => ({ type: 'scatter', mode: spark ? 'lines' : 'lines+markers', name: labelOf(spec, s), x: xs, y: col(s),
      line: { color: color(s, i), width: 2, shape: 'spline' }, marker: { color: color(s, i) } }));
    if (spark) {
      layout.showlegend = false;
      layout.xaxis = { ...layout.xaxis, visible: false };
      layout.yaxis = { ...layout.yaxis, visible: false };
      layout.margin = { t: 4, r: 4, b: 4, l: 4 };
    }
  } else if (c.kind === 'area') {
    const stacked = c.stacked || c.percent;
    data = series.map((s, i) => ({ type: 'scatter', mode: 'lines', name: labelOf(spec, s), x: xs, y: col(s), line: { color: color(s, i), width: 2 },
      fill: stacked && i > 0 ? 'tonexty' : 'tozeroy', fillcolor: color(s, i) + '40', stackgroup: stacked ? 'a' : undefined,
      groupnorm: c.percent ? 'percent' : undefined }));
  } else if (c.kind === 'pie' || c.kind === 'donut') {
    const v = series[0];
    const items = c.series_by ? series.map((s) => ({ name: s, value: shaped.reduce((t, r) => t + Number(r[s] || 0), 0) }))
      : shaped.map((r) => ({ name: r[cat], value: Number(r[v] || 0) }));
    const pieOrder = c.series_by ? order : (seriesOrder.length ? seriesOrder : items.map((d) => d.name));
    data = [{ type: 'pie', labels: items.map((d) => d.name), values: items.map((d) => d.value), hole: c.kind === 'donut' ? 0.55 : 0,
      marker: { colors: items.map((d) => colorFor(d.name, pieOrder, pal)), line: { color: pal.surface, width: 2 } }, sort: false }];
    layout.showlegend = true;
  } else if (c.kind === 'funnel') {
    const v = series[0];
    const f = shaped.map((r) => ({ name: r[cat], value: Number(r[v] || 0) })).sort((a, b) => b.value - a.value);
    data = [{ type: 'funnel', y: f.map((d) => d.name), x: f.map((d) => d.value),
      marker: { color: f.map((d, i) => pal.ordinal[Math.min(i, pal.ordinal.length - 1)]) } }];
    layout.showlegend = false;
  } else if (c.kind === 'gauge') {
    const v = series[0];
    const total = shaped.reduce((t, r) => t + Number(r[v] || 0), 0);
    const max = Number(c.max) || Math.max(total, 1);
    data = [{ type: 'indicator', mode: 'gauge+number', value: total, title: { text: labelOf(spec, v) },
      gauge: { axis: { range: [0, max] }, bar: { color: pal.series[0] }, bgcolor: pal.grid } }];
    layout.showlegend = false;
  } else if (c.kind === 'scatter' || c.kind === 'bubble') {
    const [x, y, z] = series;
    const zs = z ? col(z) : null;
    const zmax = zs ? Math.max(...zs, 1) : 1;
    data = [{ type: 'scatter', mode: 'markers', name: labelOf(spec, y || x), x: col(x), y: col(y || x),
      marker: { color: pal.series[0], line: { color: pal.surface, width: 2 },
        size: c.kind === 'bubble' && zs ? zs.map((q) => 8 + 32 * (q / zmax)) : 10 } }];
    layout.xaxis = { ...layout.xaxis, title: { text: labelOf(spec, x) } };
    layout.yaxis = { ...layout.yaxis, title: { text: labelOf(spec, y || x) } };
    layout.showlegend = false;
  } else {
    return null;
  }
  return { data, layout, config: CONFIG, kind: c.kind };
}

/**
 * All figures a spec needs. Several aggregates with different meaning (sum vs count...) become small multiples,
 * one figure per measure - never two y-axes (same rule as the Recharts renderer).
 * @returns {Array<{key:string,title:string|null,figure:Object}>}
 */
export function plotlyFigures(spec, rows, opts = {}) {
  const c = spec.chart || {};
  if (!c.kind || c.kind === 'table' || !rows || !rows.length) return [];
  const { series } = shapeData(spec, rows, opts.seriesOrder || []);
  if (!c.series_by && series.length > 1 && ['bar', 'line', 'area', 'combo'].includes(c.kind)) {
    const fns = new Set((spec.aggregates || []).map((a) => a.function));
    if (fns.size > 1) {
      return series.map((s) => ({ key: s, title: labelOf(spec, s),
        figure: plotlyFigure({ ...spec, chart: { ...c, values: [s] } }, rows, opts) })).filter((f) => f.figure);
    }
  }
  const fig = plotlyFigure(spec, rows, opts);
  return fig ? [{ key: spec.id || 'chart', title: null, figure: fig }] : [];
}
