import type { DataColumn, DataTable } from '../../../shared/types';

// A fixed, deterministic picture of the tables: parents (referenced tables) to the left of the tables that point at
// them, each layer a stack, long stacks wrapped into more columns. Same tables in, same boxes out, whatever the order.

export const BOX_WIDTH = 264;
export const HEAD_HEIGHT = 30;
export const ROW_HEIGHT = 22;
const PAD = 8;
const GAP_X = 88;
const GAP_Y = 28;
const MARGIN = 24;
export const MAX_COLUMNS = 12;
const STACK = 8;

export interface ErBox {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  columns: DataColumn[];
  /** Columns left out of the box to keep it a size that can be read. */
  hidden: number;
  /** True when the table's definition could not be read in full. */
  partial: boolean;
}
export interface ErLayout { boxes: ErBox[]; width: number; height: number }

const keyOf = (name: string) => name.toLowerCase();

export function layoutEr(input: DataTable[]): ErLayout {
  if (input.length === 0) return { boxes: [], width: 0, height: 0 };
  const tables = [...input].sort((a, b) => a.name.localeCompare(b.name));
  const known = new Set(tables.map((t) => keyOf(t.name)));
  const parentsOf = (t: DataTable) => [...new Set(t.columns.flatMap((c) => (c.references && known.has(keyOf(c.references.table)) && keyOf(c.references.table) !== keyOf(t.name) ? [keyOf(c.references.table)] : [])))];
  const parents = new Map<string, string[]>(tables.map((t) => [keyOf(t.name), parentsOf(t)]));
  const anyEdge = [...parents.values()].some((p) => p.length > 0);

  // Layer = one more than the deepest parent; the pass count stops cycles from growing without end.
  const layer = new Map<string, number>(tables.map((t) => [keyOf(t.name), 0]));
  for (let pass = 0; pass < tables.length; pass += 1) {
    let changed = false;
    for (const [name, ps] of parents) {
      const next = Math.min(tables.length - 1, ps.reduce((max, p) => Math.max(max, (layer.get(p) ?? 0) + 1), 0));
      if (next > layer.get(name)!) { layer.set(name, next); changed = true; }
    }
    if (!changed) break;
  }
  const ranks = [...new Set(layer.values())].sort((a, b) => a - b);

  const chunk = anyEdge ? STACK : Math.ceil(tables.length / Math.min(3, Math.ceil(tables.length / 3)));
  const order = new Map<string, number>();
  const boxes: ErBox[] = [];
  let slot = 0;
  let height = 0;
  for (const rank of ranks) {
    const members = tables.filter((t) => layer.get(keyOf(t.name)) === rank);
    // The mean position of the parents keeps related tables level with each other; ties fall back to the name.
    const bary = (t: DataTable) => {
      const ps = parents.get(keyOf(t.name))!.map((p) => order.get(p)).filter((n): n is number => n !== undefined);
      return ps.length === 0 ? Number.POSITIVE_INFINITY : ps.reduce((a, b) => a + b, 0) / ps.length;
    };
    members.sort((a, b) => (bary(a) === bary(b) ? 0 : bary(a) < bary(b) ? -1 : 1) || a.name.localeCompare(b.name));
    members.forEach((t, n) => order.set(keyOf(t.name), n));
    for (let start = 0; start < members.length; start += chunk) {
      let y = MARGIN;
      for (const t of members.slice(start, start + chunk)) {
        const shown = t.columns.slice(0, MAX_COLUMNS);
        const hidden = t.columns.length - shown.length;
        const h = HEAD_HEIGHT + Math.max(1, shown.length) * ROW_HEIGHT + ((hidden > 0 ? 1 : 0) + (t.partial ? 1 : 0)) * ROW_HEIGHT + PAD;
        boxes.push({ name: t.name, x: MARGIN + slot * (BOX_WIDTH + GAP_X), y, width: BOX_WIDTH, height: h, columns: shown, hidden, partial: t.partial === true });
        y += h + GAP_Y;
      }
      height = Math.max(height, y - GAP_Y + MARGIN);
      slot += 1;
    }
  }
  return { boxes, width: MARGIN * 2 + slot * BOX_WIDTH + (slot - 1) * GAP_X, height };
}
