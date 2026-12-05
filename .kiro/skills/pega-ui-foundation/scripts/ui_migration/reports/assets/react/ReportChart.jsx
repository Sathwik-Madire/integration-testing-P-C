import React from 'react';
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, AreaChart, Area, PieChart, Pie, Cell, FunnelChart, Funnel, LabelList,
  RadialBarChart, RadialBar, PolarAngleAxis, ScatterChart, Scatter, ZAxis, ComposedChart, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts';
import { usePalette, colorFor } from './palette';

const MAX_SERIES = 8;          // more series fold into "Other"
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

const labelOf = (spec, key) => {
  const a = (spec.aggregates || []).find((x) => x.key === key) || (spec.group_by || []).find((x) => x.key === key);
  return a ? a.label : key;
};

/**
 * spec        one entry of reports/index.js (generated from the Pega report definition)
 * rows        API rows keyed by spec keys
 * seriesOrder known value order for stable colours (e.g. CASE_STATUSES)
 * width/height  fixed size (omit width to fill the container)
 */
export default function ReportChart({ spec, rows = [], seriesOrder = [], width, height }) {
  const pal = usePalette();
  const c = spec.chart || {};
  const h = height || Math.min(Number(c.height) || 320, 420);
  if (!c.kind || c.kind === 'table' || !rows.length) return null;
  const { data, series, cat } = shapeData(spec, rows, seriesOrder);
  const order = c.series_by ? [...seriesOrder, ...series.filter((s) => !seriesOrder.includes(s))] : series;
  const color = (s, i) => (c.series_by ? colorFor(s, order, pal) : pal.series[i % pal.series.length]);
  const axisProps = { stroke: pal.axis, tick: { fill: pal.textMuted, fontSize: 12 }, tickLine: false };
  const tooltip = <Tooltip contentStyle={{ background: pal.surface, color: pal.text, border: `1px solid ${pal.grid}` }} cursor={{ fill: pal.grid, opacity: 0.4 }} />;
  const legend = series.length >= 2 ? <Legend wrapperStyle={{ color: pal.text }} /> : null;
  const grid = <CartesianGrid stroke={pal.grid} vertical={false} />;
  const wrap = (chart) => (width ? React.cloneElement(chart, { width, height: h })
    : <ResponsiveContainer width="100%" height={h}>{chart}</ResponsiveContainer>);

  // several aggregates with different meaning -> small multiples (never two y-axes)
  if (!c.series_by && series.length > 1 && ['bar', 'line', 'area', 'combo'].includes(c.kind)) {
    const fns = new Set((spec.aggregates || []).map((a) => a.function));
    if (fns.size > 1) {
      return (
        <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          {series.map((s) => (
            <figure key={s} style={{ margin: 0 }}>
              <figcaption style={{ color: pal.textMuted, fontSize: 13 }}>{labelOf(spec, s)}</figcaption>
              <ReportChart spec={{ ...spec, chart: { ...c, values: [s] } }} rows={rows} seriesOrder={seriesOrder} width={width} height={h} />
            </figure>
          ))}
        </div>
      );
    }
  }

  if (c.kind === 'bar' || c.kind === 'combo') {
    const horizontal = c.orientation === 'horizontal';
    const stacked = c.stacked || c.percent;
    const Chart = c.kind === 'combo' ? ComposedChart : BarChart;
    return wrap(
      <Chart data={data} layout={horizontal ? 'vertical' : 'horizontal'} stackOffset={c.percent ? 'expand' : undefined} barGap={2} barCategoryGap="20%">
        {grid}
        {horizontal ? <XAxis type="number" {...axisProps} /> : <XAxis dataKey={cat} {...axisProps} />}
        {horizontal ? <YAxis type="category" dataKey={cat} width={120} {...axisProps} /> : <YAxis {...axisProps} />}
        {tooltip}{legend}
        {series.map((s, i) => (c.kind === 'combo' && i > 0
          ? <Line key={s} dataKey={s} name={labelOf(spec, s)} stroke={color(s, i)} strokeWidth={2} dot={{ r: 4 }} />
          : <Bar key={s} dataKey={s} name={labelOf(spec, s)} fill={color(s, i)} stackId={stacked ? 'a' : undefined}
              stroke={pal.surface} strokeWidth={stacked ? 2 : 0}
              radius={!stacked || i === series.length - 1 ? (horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]) : 0} />))}
      </Chart>,
    );
  }
  if (c.kind === 'line' || c.kind === 'spark') {
    const spark = c.kind === 'spark';
    return wrap(
      <LineChart data={data}>
        {!spark && grid}
        {!spark && <XAxis dataKey={cat} {...axisProps} />}
        {!spark && <YAxis {...axisProps} />}
        {tooltip}{!spark && legend}
        {series.map((s, i) => <Line key={s} type="monotone" dataKey={s} name={labelOf(spec, s)} stroke={color(s, i)} strokeWidth={2}
          dot={spark ? false : { r: 4 }} activeDot={{ r: 5 }} />)}
      </LineChart>,
    );
  }
  if (c.kind === 'area') {
    return wrap(
      <AreaChart data={data} stackOffset={c.percent ? 'expand' : undefined}>
        {grid}<XAxis dataKey={cat} {...axisProps} /><YAxis {...axisProps} />{tooltip}{legend}
        {series.map((s, i) => <Area key={s} type="monotone" dataKey={s} name={labelOf(spec, s)} stroke={color(s, i)} fill={color(s, i)}
          fillOpacity={0.25} strokeWidth={2} stackId={c.stacked || c.percent ? 'a' : undefined} />)}
      </AreaChart>,
    );
  }
  if (c.kind === 'pie' || c.kind === 'donut') {
    const v = series[0];
    const pieData = c.series_by ? series.map((s) => ({ name: s, value: data.reduce((t, r) => t + Number(r[s] || 0), 0) }))
      : data.map((r) => ({ name: r[cat], value: Number(r[v] || 0) }));
    const pieOrder = c.series_by ? order : (seriesOrder.length ? seriesOrder : pieData.map((d) => d.name));
    return wrap(
      <PieChart>
        {tooltip}<Legend wrapperStyle={{ color: pal.text }} />
        <Pie data={pieData} dataKey="value" nameKey="name" innerRadius={c.kind === 'donut' ? '55%' : 0} outerRadius="80%"
          stroke={pal.surface} strokeWidth={2} isAnimationActive={false}>
          {pieData.map((d) => <Cell key={d.name} fill={colorFor(d.name, pieOrder, pal)} />)}
        </Pie>
      </PieChart>,
    );
  }
  if (c.kind === 'funnel') {
    const v = series[0];
    const fData = [...data].map((r) => ({ name: r[cat], value: Number(r[v] || 0) })).sort((a, b) => b.value - a.value);
    return wrap(
      <FunnelChart>
        {tooltip}
        <Funnel dataKey="value" data={fData} isAnimationActive={false} stroke={pal.surface} strokeWidth={2}>
          {fData.map((d, i) => <Cell key={d.name} fill={pal.ordinal[Math.min(i, pal.ordinal.length - 1)]} />)}
          <LabelList position="right" fill={pal.text} stroke="none" dataKey="name" />
        </Funnel>
      </FunnelChart>,
    );
  }
  if (c.kind === 'gauge') {
    const v = series[0];
    const total = data.reduce((t, r) => t + Number(r[v] || 0), 0);
    const max = Number(c.max) || Math.max(total, 1);
    return (
      <div style={{ position: 'relative' }}>
        {wrap(
          <RadialBarChart innerRadius="70%" outerRadius="100%" data={[{ name: labelOf(spec, v), value: total }]} startAngle={180} endAngle={0}>
            <PolarAngleAxis type="number" domain={[0, max]} tick={false} />
            <RadialBar dataKey="value" background={{ fill: pal.grid }} cornerRadius={4} fill={pal.series[0]} />
          </RadialBarChart>,
        )}
        <div style={{ position: 'absolute', inset: '45% 0 auto', textAlign: 'center', color: pal.text, fontSize: 28, fontWeight: 600 }}>{total}</div>
      </div>
    );
  }
  if (c.kind === 'scatter' || c.kind === 'bubble') {
    const [x, y, z] = series;
    return wrap(
      <ScatterChart>
        {grid}<XAxis dataKey={x} name={labelOf(spec, x)} type="number" {...axisProps} />
        <YAxis dataKey={y || x} name={labelOf(spec, y || x)} type="number" {...axisProps} />
        {c.kind === 'bubble' && z && <ZAxis dataKey={z} range={[64, 400]} name={labelOf(spec, z)} />}
        {tooltip}
        <Scatter data={data} fill={pal.series[0]} stroke={pal.surface} strokeWidth={2} />
      </ScatterChart>,
    );
  }
  return null;
}
