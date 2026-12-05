import { describe, expect, it } from 'vitest';
import type { DataTable } from '../../../shared/types';
import { BOX_WIDTH, layoutEr } from './erLayout';

const table = (name: string, parents: string[] = [], extra = 1): DataTable => ({
  name, indexes: [],
  columns: [
    { name: 'id', type: 'INT', primaryKey: true, nullable: false },
    ...parents.map((p) => ({ name: `${p}_id`, type: 'INT', primaryKey: false, nullable: false, references: { table: p, column: 'id' } })),
    ...Array.from({ length: extra - 1 }, (_, i) => ({ name: `c${i}`, type: 'TEXT', primaryKey: false, nullable: true })),
  ],
});
const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe('layoutEr', () => {
  it('puts parents left of the tables that reference them', () => {
    const { boxes } = layoutEr([table('items', ['orders']), table('orders', ['customers']), table('customers')]);
    const x = (n: string) => boxes.find((b) => b.name === n)!.x;
    expect(x('customers')).toBeLessThan(x('orders'));
    expect(x('orders')).toBeLessThan(x('items'));
  });

  it('never overlaps boxes, for any number of tables with relations', () => {
    for (const n of [1, 2, 3, 7, 8, 9, 17, 30, 60]) {
      const tables = Array.from({ length: n }, (_, i) => table(`t${i}`, i > 0 ? [`t${Math.floor(i / 2)}`, `t${(i * 7) % i}`] : [], 1 + (i % 15)));
      const { boxes, width, height } = layoutEr(tables);
      expect(boxes).toHaveLength(n);
      for (let a = 0; a < boxes.length; a += 1) {
        expect(boxes[a].x + boxes[a].width).toBeLessThanOrEqual(width);
        expect(boxes[a].y + boxes[a].height).toBeLessThanOrEqual(height);
        for (let b = a + 1; b < boxes.length; b += 1) expect(overlaps(boxes[a], boxes[b])).toBe(false);
      }
    }
  });

  it('is stable: the same tables in any order give the same picture', () => {
    const tables = [table('a'), table('b', ['a']), table('c', ['a', 'b']), table('d'), table('e', ['d'])];
    const first = layoutEr(tables);
    expect(layoutEr(tables)).toEqual(first);
    expect(layoutEr([...tables].reverse())).toEqual(first);
  });

  it('terminates on cycles and self references', () => {
    const { boxes } = layoutEr([table('a', ['b']), table('b', ['a']), table('c', ['c'])]);
    expect(boxes.map((b) => b.name).sort()).toEqual(['a', 'b', 'c']);
  });

  it('wraps tables with no relations into a grid instead of one tall column', () => {
    const { boxes } = layoutEr(Array.from({ length: 12 }, (_, i) => table(`t${i}`)));
    expect(new Set(boxes.map((b) => b.x)).size).toBeGreaterThan(1);
    expect(boxes.every((b) => b.width === BOX_WIDTH)).toBe(true);
  });

  it('shows at most 12 columns and counts the rest', () => {
    const [box] = layoutEr([table('wide', [], 20)]).boxes;
    expect(box.columns).toHaveLength(12);
    expect(box.hidden).toBe(8);
  });

  it('lays out nothing for no tables', () => {
    expect(layoutEr([])).toEqual({ boxes: [], width: 0, height: 0 });
  });
});
