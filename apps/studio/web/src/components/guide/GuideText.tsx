import { Check, Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { GUIDE_OUTSIDE, GUIDE_PARTS, type GuideBlock } from '../../lib/guide-content';
import { secondary } from '../../lib/ui';

const MARKS = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(#[^)]+\))/g;
const LINK = /^\[([^\]]+)\]\((#[^)]+)\)$/;

/** Plain text with `code`, **bold** and [text](#/guide/section) only. Everything is drawn as text, never as HTML. */
export function Inline({ text }: { text: string }): ReactNode {
  return text.split(MARKS).map((part, i) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[0.85em] [overflow-wrap:anywhere]">{part.slice(1, -1)}</code>;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong>;
    const link = LINK.exec(part);
    if (link) return <a key={i} href={link[2]} className="text-course underline underline-offset-2 hover:text-course-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-course">{link[1]}</a>;
    return part;
  });
}

/** A command the person can copy. */
function Code({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <figure className="m-0 my-3 rounded-[10px] border border-rule bg-raised print:break-inside-avoid">
      <figcaption className="flex items-center justify-between gap-3 border-b border-rule px-3 py-1.5 text-small text-haze">
        <span>{label}</span>
        <button type="button" onClick={() => void copy()} className={`${secondary} !h-8 inline-flex items-center gap-1.5 !px-3 print:hidden`}>
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copied ? 'Copied' : 'Copy'}<span className="sr-only"> {label}</span>
        </button>
      </figcaption>
      <pre tabIndex={0} className="m-0 overflow-x-auto px-3 py-2.5 font-mono text-[0.8rem] leading-6 text-ink print:whitespace-pre-wrap"><code>{text}</code></pre>
      <span role="status" className="sr-only">{copied ? 'Copied to the clipboard.' : ''}</span>
    </figure>
  );
}

function Parts() {
  const box = 'rounded-[10px] border border-rule bg-surface p-3';
  return (
    <figure aria-labelledby="guide-parts-caption" className="m-0 my-4 grid gap-3 print:break-inside-avoid">
      <figcaption id="guide-parts-caption" className="text-small text-haze">The parts of the Windows app, and what it talks to.</figcaption>
      <div className="rounded-[12px] border border-control bg-ground p-3">
        <p className="m-0 mb-2 text-label font-semibold">On your computer</p>
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
          {GUIDE_PARTS.map((p) => (
            <li key={p.name} className={box}><span className="block text-label font-semibold">{p.name}</span><span className="block text-small text-haze">{p.text}</span></li>
          ))}
        </ul>
      </div>
      <p className="m-0 text-small text-haze" aria-hidden="true">Studio talks to:</p>
      <div className="rounded-[12px] border border-dashed border-control p-3">
        <p className="m-0 mb-2 text-label font-semibold">Outside the app</p>
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-3">
          {GUIDE_OUTSIDE.map((p) => (
            <li key={p.name} className={box}><span className="block text-label font-semibold">{p.name}</span><span className="block text-small text-haze">{p.text}</span></li>
          ))}
        </ul>
      </div>
    </figure>
  );
}

export function Block({ block }: { block: GuideBlock }) {
  switch (block.t) {
    case 'p':
      return <p className="m-0 my-3 max-w-prose text-body"><Inline text={block.text} /></p>;
    case 'steps':
      return <ol className="m-0 my-3 grid max-w-prose list-decimal gap-2 pl-5 text-body marker:font-semibold marker:text-course">{block.items.map((s, i) => <li key={i} className="pl-1"><Inline text={s} /></li>)}</ol>;
    case 'list':
      return <ul className="m-0 my-3 grid max-w-prose list-disc gap-1.5 pl-5 text-body marker:text-haze">{block.items.map((s, i) => <li key={i} className="pl-1"><Inline text={s} /></li>)}</ul>;
    case 'note':
    case 'warn':
      return (
        <aside role="note" aria-label={block.title} className={`my-4 max-w-prose rounded-[10px] border border-l-[3px] bg-surface px-4 py-3 print:break-inside-avoid ${block.t === 'warn' ? 'border-rule border-l-lantern' : 'border-rule border-l-course'}`}>
          <p className="m-0 text-label font-semibold">{block.t === 'warn' ? 'Important: ' : ''}{block.title}</p>
          <p className="m-0 mt-1 text-body text-haze"><Inline text={block.text} /></p>
        </aside>
      );
    case 'code':
      return <Code label={block.label} text={block.text} />;
    case 'table':
      return (
        <div role="region" tabIndex={0} aria-label={`Table: ${block.head.join(', ')}`} className="my-4 overflow-x-auto rounded-[10px] border border-rule bg-surface">
          <table className="w-full min-w-[34rem] border-collapse text-left text-label">
            <thead className="bg-raised"><tr>{block.head.map((h) => <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>)}</tr></thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r} className="border-t border-rule align-top">
                  {row.map((cell, c) => (c === 0 ? <th key={c} scope="row" className="w-[22%] px-3 py-2 font-semibold"><Inline text={cell} /></th> : <td key={c} className="px-3 py-2 text-haze [overflow-wrap:anywhere]"><Inline text={cell} /></td>))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'parts':
      return <Parts />;
  }
}
