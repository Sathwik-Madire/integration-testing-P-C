/**
 * Folding and searching for the XML viewer. An element can be folded when its opening tag ends a line and its closing tag starts a later line
 * at the same indentation (which is how both the export's XML files and Studio's rendered records are written, two spaces per level).
 */
export interface Fold { start: number; end: number }

/** Every foldable element: the line of its opening tag and the line of its closing tag. */
export function foldRanges(lines: string[]): Fold[] {
  const out: Fold[] = [];
  const stack: { name: string; indent: number; line: number }[] = [];
  lines.forEach((line, i) => {
    const open = line.match(/^(\s*)<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?>\s*$/);
    if (open && !/\/>\s*$/.test(line)) { stack.push({ name: open[2], indent: open[1].length, line: i }); return; }
    const close = line.match(/^(\s*)<\/([A-Za-z_][\w.:-]*)>\s*$/);
    if (close) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name === close[2] && stack[k].indent === close[1].length) {
          if (i - stack[k].line > 1) out.push({ start: stack[k].line, end: i });
          stack.length = k;
          break;
        }
      }
    }
  });
  return out;
}

/** The line numbers (0-based) that contain the text, ignoring case; empty for an empty search. */
export function matchingLines(lines: string[], needle: string): number[] {
  const n = needle.trim().toLowerCase();
  if (n === '') return [];
  const hits: number[] = [];
  lines.forEach((l, i) => { if (l.toLowerCase().includes(n)) hits.push(i); });
  return hits;
}

/** Which lines are hidden when the given foldable starts are collapsed (the opening and closing lines stay). */
export function hiddenLines(folds: Fold[], collapsed: ReadonlySet<number>): Set<number> {
  const hidden = new Set<number>();
  for (const f of folds) if (collapsed.has(f.start)) for (let i = f.start + 1; i < f.end; i++) hidden.add(i);
  return hidden;
}
