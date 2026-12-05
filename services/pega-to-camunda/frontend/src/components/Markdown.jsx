import { useMemo } from "react";
import { parseInline, parseMarkdown } from "../lib/markdown.js";
import { Scroll, useMore } from "./common.jsx";

function Inline({ text }) {
  return parseInline(text).map((part, i) => {
    if (part.type === "code") return <code key={i}>{part.text}</code>;
    if (part.type === "strong") return <strong key={i}>{part.text}</strong>;
    return part.text;
  });
}

function Table({ head, rows, label }) {
  const [shown, more] = useMore(rows);
  return (
    <>
      <Scroll label={label}>
        <table>
          <thead><tr>{head.map((cell, i) => <th key={i} scope="col"><Inline text={cell} /></th>)}</tr></thead>
          <tbody>
            {shown.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}><Inline text={cell} /></td>)}</tr>)}
          </tbody>
        </table>
      </Scroll>
      {more}
    </>
  );
}

/** The document's headings start two levels down, below the page's own. */
export default function Markdown({ text }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const [shown, more] = useMore(blocks, 300);
  let section = "Table";
  return (
    <div className="markdown">
      {shown.map((block, i) => {
        if (block.type === "heading") {
          section = block.text;
          const Tag = `h${Math.min(block.level + 2, 6)}`;
          return <Tag key={i}><Inline text={block.text} /></Tag>;
        }
        if (block.type === "table") return <Table key={i} {...block} label={`Table: ${section}`} />;
        if (block.type === "code") return <pre key={i} tabIndex={0}><code>{block.text}</code></pre>;
        if (block.type === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return <Tag key={i}>{block.items.map((item, j) => <li key={j}><Inline text={item} /></li>)}</Tag>;
        }
        return <p key={i}><Inline text={block.text} /></p>;
      })}
      {more}
    </div>
  );
}
