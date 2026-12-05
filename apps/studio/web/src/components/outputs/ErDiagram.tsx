import { useId } from 'react';
import type { DataTable } from '../../../../shared/types';
import { BOX_WIDTH, HEAD_HEIGHT, layoutEr, ROW_HEIGHT, type ErBox } from '../../lib/erLayout';

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const keyOf = (name: string) => name.toLowerCase();

interface Edge { id: string; from: string; to: string; path: string }

/** One arrow per foreign key, from the column's row to the head of the table it points at. */
function edgesOf(boxes: ErBox[]): Edge[] {
  const byName = new Map(boxes.map((b) => [keyOf(b.name), b]));
  const edges: Edge[] = [];
  for (const box of boxes) {
    box.columns.forEach((column, row) => {
      const target = column.references ? byName.get(keyOf(column.references.table)) : undefined;
      if (!column.references || !target) return;
      const sy = box.y + HEAD_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
      const ty = target.y + HEAD_HEIGHT / 2;
      let sx: number;
      let ex: number;
      let d: number;
      if (target.x === box.x) {
        // Same stack: leave and return on the right-hand side so the arrow does not cross the boxes.
        sx = box.x + BOX_WIDTH; ex = target.x + BOX_WIDTH; d = 56;
        edges.push({ id: `${box.name}.${column.name}->${column.references.table}.${column.references.column}`, from: box.name, to: target.name, path: `M ${sx} ${sy} C ${sx + d} ${sy}, ${ex + d} ${ty}, ${ex} ${ty}` });
        return;
      }
      const right = target.x > box.x;
      sx = right ? box.x + BOX_WIDTH : box.x;
      ex = right ? target.x : target.x + BOX_WIDTH;
      d = Math.max(40, Math.abs(ex - sx) / 2);
      const dir = right ? 1 : -1;
      edges.push({ id: `${box.name}.${column.name}->${column.references.table}.${column.references.column}`, from: box.name, to: target.name, path: `M ${sx} ${sy} C ${sx + dir * d} ${sy}, ${ex - dir * d} ${ty}, ${ex} ${ty}` });
    });
  }
  return edges;
}

interface Props {
  tables: DataTable[];
  selected: string | null;
  onSelect: (name: string) => void;
}

/**
 * The tables as boxes with their columns and the foreign keys as arrows, in plain SVG. Keys are drawn as a shape and
 * a word (PK, FK), never by colour alone. The keyboard path is the table list beside it; the picture scrolls inside
 * its own pane, which can take focus.
 */
export function ErDiagram({ tables, selected, onSelect }: Props) {
  const uid = useId().replace(/:/g, '');
  const { boxes, width, height } = layoutEr(tables);
  const edges = edgesOf(boxes);
  const title = `Entity relationship diagram, ${tables.length} ${tables.length === 1 ? 'table' : 'tables'}`;
  const touches = (e: Edge) => selected !== null && (e.from === selected || e.to === selected);
  return (
    <div role="region" aria-label="Entity relationship diagram, scrollable" tabIndex={0} className="max-h-[30rem] overflow-auto border border-plate-rule bg-plate">
      <svg role="img" aria-labelledby={`${uid}-title`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-none font-sans">
        <title id={`${uid}-title`}>{title}</title>
        <defs>
          <marker id={`${uid}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" className="fill-plate-haze" />
          </marker>
          <marker id={`${uid}-arrow-on`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" className="fill-plate-course" />
          </marker>
        </defs>
        {edges.map((edge) => (
          <path
            key={edge.id} data-fk={edge.id} d={edge.path} fill="none"
            className={touches(edge) ? 'stroke-plate-course' : 'stroke-plate-haze'} strokeWidth={touches(edge) ? 2 : 1.25}
            markerEnd={`url(#${uid}-arrow${touches(edge) ? '-on' : ''})`}
          />
        ))}
        {boxes.map((box) => {
          const on = box.name === selected;
          return (
            <g key={box.name} data-table={box.name} data-selected={on ? 'true' : 'false'} transform={`translate(${box.x} ${box.y})`} onClick={() => onSelect(box.name)} className="cursor-pointer">
              <rect width={box.width} height={box.height} rx={4} className={`fill-plate ${on ? 'stroke-plate-course' : 'stroke-plate-haze'}`} strokeWidth={on ? 2.5 : 1} />
              <rect width={box.width} height={HEAD_HEIGHT} rx={4} className={on ? 'fill-plate-course' : 'fill-plate-rule'} />
              <text x={10} y={HEAD_HEIGHT / 2 + 4.5} fontSize={13} fontWeight={600} className={on ? 'fill-course-ink' : 'fill-plate-ink'}>{short(box.name, 26)}<title>{box.name}</title></text>
              {box.columns.map((column, row) => {
                const cy = HEAD_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
                const fk = column.references !== undefined;
                const marks = column.primaryKey && fk ? 'PK FK' : column.primaryKey ? 'PK' : fk ? 'FK' : '';
                return (
                  <g key={column.name} transform={`translate(0 ${cy})`}>
                    {column.primaryKey && <path d="M14 -4 L18 0 L14 4 L10 0 z" className="fill-plate-ink" />}
                    {fk && <circle cx={column.primaryKey ? 24 : 14} cy={0} r={3} fill="none" strokeWidth={1.5} className="stroke-plate-ink" />}
                    {marks && <text x={column.primaryKey && fk ? 32 : 24} y={3.5} fontSize={10} fontWeight={600} className="fill-plate-ink">{marks}</text>}
                    <text x={66} y={4} fontSize={12} className="fill-plate-ink">{short(column.name, 17)}<title>{`${column.name}${column.references ? `, references ${column.references.table}${column.references.column ? `.${column.references.column}` : ''}` : ''}`}</title></text>
                    <text x={box.width - 8} y={4} fontSize={11} textAnchor="end" className="fill-plate-haze">{short(column.type, 14)}<title>{column.type}</title></text>
                  </g>
                );
              })}
              {box.columns.length === 0 && <text x={10} y={HEAD_HEIGHT + 15} fontSize={12} className="fill-plate-haze">No columns read</text>}
              {box.hidden > 0 && <text x={10} y={HEAD_HEIGHT + Math.max(1, box.columns.length) * ROW_HEIGHT + 15} fontSize={11} className="fill-plate-haze">{`+ ${box.hidden} more ${box.hidden === 1 ? 'column' : 'columns'}`}</text>}
              {box.partial && <text x={10} y={HEAD_HEIGHT + (Math.max(1, box.columns.length) + (box.hidden > 0 ? 1 : 0)) * ROW_HEIGHT + 15} fontSize={11} fontStyle="italic" className="fill-plate-haze">Columns not fully read</text>}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
