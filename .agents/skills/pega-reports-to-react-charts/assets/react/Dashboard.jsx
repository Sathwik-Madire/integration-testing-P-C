import React from 'react';
import { usePalette } from './palette';

/** Grid of report widgets (a Pega landing page / dashboard). Children are usually <ReportView/>. */
export default function Dashboard({ title, children }) {
  const pal = usePalette();
  return (
    <main style={{ background: pal.surface, color: pal.text, padding: 16 }}>
      {title && <h2 style={{ marginTop: 0 }}>{title}</h2>}
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))' }}>
        {children}
      </div>
    </main>
  );
}
