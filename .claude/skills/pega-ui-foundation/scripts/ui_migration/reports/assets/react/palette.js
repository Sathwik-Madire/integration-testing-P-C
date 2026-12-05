// Chart colours. Categorical order is FIXED (identity follows the entity, never its rank) and was validated
// for colour-vision deficiency in both modes; dark mode uses its own steps, not an automatic flip.
// To apply your brand: replace these values and re-validate (dataviz palette validator).
import { useEffect, useState } from 'react';

export const PALETTE = {
  light: {
    surface: '#ffffff', text: '#191919', textMuted: '#666666', grid: '#e6e6e6', axis: '#9c9c9c',
    series: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
    other: '#9c9c9c',
    ordinal: ['#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#2370cd', '#1b64be', '#1757ac'],
  },
  dark: {
    surface: '#191919', text: '#efefef', textMuted: '#9c9c9c', grid: '#333333', axis: '#666666',
    series: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
    other: '#666666',
    ordinal: ['#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#6aabf1', '#84b9f3'],
  },
};

function currentMode() {
  if (typeof document === 'undefined') return 'light';
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark' || t === 'light') return t;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function usePalette() {
  const [mode, setMode] = useState(currentMode);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const update = () => setMode(currentMode());
    mq && mq.addEventListener && mq.addEventListener('change', update);
    const obs = new MutationObserver(update);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => { mq && mq.removeEventListener && mq.removeEventListener('change', update); obs.disconnect(); };
  }, []);
  return PALETTE[mode];
}

// Stable colour per series value: position in a known order (e.g. CASE_STATUSES), so filtering never repaints survivors.
export function colorFor(value, order, pal) {
  const i = order.indexOf(value);
  if (value === 'Other' || i < 0 || i >= pal.series.length) return pal.other;
  return pal.series[i];
}
