import { Check, ChevronDown, ChevronRight, ChevronUp, Copy } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useCopy } from '../hooks/useCopy';
import { tokenize } from '../lib/highlight';
import { foldRanges, hiddenLines, matchingLines, type Fold } from '../lib/xmlFold';

const small = 'inline-flex h-7 items-center gap-1.5 rounded-full border border-code-border px-3 text-small text-code-fg code-ease hover:bg-code-hover disabled:opacity-50';

/** A long document opens with its deep parts folded, so the structure is visible first. */
const initialFolds = (lines: string[], folds: Fold[]): ReadonlySet<number> =>
  new Set(lines.length > 1500 ? folds.filter((f) => (lines[f.start].match(/^\s*/)?.[0].length ?? 0) >= 4).map((f) => f.start) : []);

/** One line, coloured, with the search text marked. Lines are coloured one at a time, so a comment that spans lines is shown plainly. */
function Line({ text, needle }: { text: string; needle: string }) {
  const tokens = useMemo(() => tokenize(text, 'xml'), [text]);
  const n = needle.trim().toLowerCase();
  const mark = (s: string): ReactNode => {
    if (n === '') return s;
    const parts: ReactNode[] = [];
    let at = 0;
    const low = s.toLowerCase();
    for (let i = low.indexOf(n); i >= 0; i = low.indexOf(n, at)) {
      if (i > at) parts.push(s.slice(at, i));
      parts.push(<mark key={i} className="rounded-sm bg-code-select text-code-fg">{s.slice(i, i + n.length)}</mark>);
      at = i + n.length;
    }
    if (at === 0) return s;
    if (at < s.length) parts.push(s.slice(at));
    return parts;
  };
  return <>{tokens.map((t, i) => (t.kind === 'plain' ? <span key={i}>{mark(t.text)}</span> : <span key={i} className={`tok-${t.kind}`}>{mark(t.text)}</span>))}</>;
}

/**
 * The whole XML of an item: line numbers, colours, folding of elements, search with next and previous, and copy.
 * It is written small on purpose (no editor library) and reads only the text it is given.
 */
export function XmlViewer({ text, label }: { text: string; label: string }) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text]);
  const folds = useMemo(() => foldRanges(lines), [lines]);
  const foldAt = useMemo(() => new Map(folds.map((f) => [f.start, f])), [folds]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => initialFolds(lines, folds));
  useEffect(() => { setCollapsed(initialFolds(lines, folds)); }, [lines, folds]);
  const [needle, setNeedle] = useState('');
  const [current, setCurrent] = useState(0);
  const hits = useMemo(() => matchingLines(lines, needle), [lines, needle]);
  const hidden = useMemo(() => hiddenLines(folds, collapsed), [folds, collapsed]);
  const [copied, copy] = useCopy(text);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => setCurrent(0), [needle]);
  const goTo = (k: number) => {
    if (hits.length === 0) return;
    const next = (k + hits.length) % hits.length;
    setCurrent(next);
    const line = hits[next];
    // A match inside a folded element opens the folds around it.
    setCollapsed((c) => { const n = new Set(c); for (const f of folds) if (f.start < line && line < f.end) n.delete(f.start); return n; });
    requestAnimationFrame(() => body.current?.querySelector(`[data-line="${line}"]`)?.scrollIntoView?.({ block: 'center' }));
  };
  const toggle = (start: number) => setCollapsed((c) => { const n = new Set(c); if (!n.delete(start)) n.add(start); return n; });
  const width = String(lines.length).length;
  return (
    <div className="code-theme flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-code-border bg-code-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-code-border bg-code-bar px-3 py-1.5">
        <input type="search" aria-label="Search in the XML" value={needle} placeholder="Search the XML" onChange={(e) => setNeedle(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); goTo(current + (e.shiftKey ? -1 : 1)); } }}
          className="h-7 min-w-[10rem] flex-1 rounded-full border border-code-border bg-code-bg px-3 text-small text-code-fg placeholder:text-code-muted focus:border-code-accent focus:outline-none" />
        <span role="status" className="text-small text-code-muted">{needle.trim() === '' ? `${lines.length} lines` : hits.length === 0 ? 'No match' : `${current + 1} of ${hits.length} lines`}</span>
        <button type="button" className={small} aria-label="Previous match" disabled={hits.length === 0} onClick={() => goTo(current - 1)}><ChevronUp size={13} aria-hidden="true" /></button>
        <button type="button" className={small} aria-label="Next match" disabled={hits.length === 0} onClick={() => goTo(current + 1)}><ChevronDown size={13} aria-hidden="true" /></button>
        <button type="button" className={small} disabled={folds.length === 0} onClick={() => setCollapsed(new Set(folds.map((f) => f.start)))}>Collapse all</button>
        <button type="button" className={small} disabled={collapsed.size === 0} onClick={() => setCollapsed(new Set())}>Expand all</button>
        <button type="button" className={small} onClick={copy}>{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}{copied ? 'Copied' : 'Copy XML'}</button>
      </div>
      <div ref={body} className="min-h-0 flex-1 overflow-auto">
        <div role="region" aria-label={label} className="min-w-max font-mono text-small leading-[1.35rem] text-code-fg [font-variant-ligatures:none]">
          {lines.map((line, i) => {
            if (hidden.has(i)) return null;
            const fold = foldAt.get(i);
            const isCollapsed = fold !== undefined && collapsed.has(i);
            return (
              <div key={i} data-line={i} className={`flex ${hits[current] === i ? 'bg-code-sel' : ''}`}>
                <span aria-hidden="true" className="sticky left-0 select-none bg-code-bg pl-3 pr-2 text-right text-code-muted" style={{ minWidth: `${width + 2}ch` }}>{i + 1}</span>
                <span className="w-5 shrink-0 text-center">
                  {fold && (
                    <button type="button" aria-expanded={!isCollapsed} aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} lines ${fold.start + 1} to ${fold.end + 1}`} onClick={() => toggle(i)} className="inline-flex h-[1.35rem] w-5 items-center justify-center text-code-muted hover:text-code-fg">
                      {isCollapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                    </button>
                  )}
                </span>
                <span className="whitespace-pre pr-6"><Line text={line} needle={needle} />{isCollapsed && fold && <span className="text-code-muted"> … {fold.end - fold.start - 1} lines</span>}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
