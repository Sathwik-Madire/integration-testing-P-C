import React from 'react';
import Plotly from 'plotly.js-dist-min';
import createPlotlyComponent from 'react-plotly.js/factory';
import { usePalette } from './palette';
import { plotlyFigures } from './plotlyFigure';

// Plotly renderer for a migrated Pega report. Same props as ReportChart (the Recharts renderer), so ReportView can use either.
// All chart logic lives in plotlyFigure.js (pure, unit-tested); this file only hands the figure to react-plotly.js.
const Plot = createPlotlyComponent(Plotly);

export default function ReportChartPlotly({ spec, rows = [], seriesOrder = [], width, height }) {
  const pal = usePalette();
  const figs = plotlyFigures(spec, rows, { pal, seriesOrder, height });
  if (!figs.length) return null;
  const draw = (f) => (
    <Plot data={f.figure.data} layout={{ ...f.figure.layout, ...(width ? { width } : { autosize: true }) }} config={f.figure.config}
      useResizeHandler style={{ width: width ? `${width}px` : '100%' }} />
  );
  if (figs.length === 1) return draw(figs[0]);
  return (
    <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
      {figs.map((f) => (
        <figure key={f.key} style={{ margin: 0 }}>
          <figcaption style={{ color: pal.textMuted, fontSize: 13 }}>{f.title}</figcaption>
          {draw(f)}
        </figure>
      ))}
    </div>
  );
}
