import { Children, cloneElement, isValidElement, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const NUMERIC_CELL = /^[-+(]?[$€£]?\d[\d,.\s]*%?\)?$/;

function textOf(node: ReactNode): string {
  return Children.toArray(node).map((child) => (typeof child === 'string' || typeof child === 'number' ? String(child) : '')).join('').trim();
}

const elementsOf = (node: ReactNode): ReactElement<{ children?: ReactNode; style?: object }>[] =>
  Children.toArray(node).filter((c): c is ReactElement<{ children?: ReactNode; style?: object }> => isValidElement(c));

/**
 * A column whose every body cell is a number is right-aligned as a whole, heading included, so a number always sits under its own heading.
 * (Aligning only the number cells left every heading far from its figures.)
 */
function Table({ node: _node, children, ...props }: ComponentPropsWithoutRef<'table'> & { node?: unknown }) {
  const sections = elementsOf(children);
  const body = sections.find((s) => s.type === 'tbody');
  const rows = body ? elementsOf(body.props.children).map((r) => elementsOf(r.props.children)) : [];
  const width = Math.max(0, ...rows.map((r) => r.length));
  const numeric = Array.from({ length: width }, (_, i) => rows.length > 0 && rows.every((r) => r[i] !== undefined && NUMERIC_CELL.test(textOf(r[i].props.children))));
  const align = (cell: ReactElement<{ style?: object }>, i: number) => (numeric[i] ? cloneElement(cell, { style: { ...cell.props.style, textAlign: 'right' } }) : cell);
  return (
    <div className="md-table-wrap" tabIndex={0} role="region" aria-label="Table">
    <table {...props}>
      {sections.map((section, k) =>
        cloneElement(section, { key: k }, elementsOf(section.props.children).map((row, r) =>
          cloneElement(row, { key: r }, elementsOf(row.props.children).map((cell, i) => cloneElement(align(cell, i), { key: i }))),
        )),
      )}
    </table>
    </div>
  );
}

/** A code block or tree keeps its alignment (no wrapping) and scrolls inside its own box, with a shadow on the edge that has more. */
function Pre({ node: _node, ...props }: ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  return (
    <div className="md-code-wrap" tabIndex={0} role="region" aria-label="Code block, scrolls sideways">
      <pre {...props} />
    </div>
  );
}

type Level = 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

/** The page owns its one h1, so a document's own headings start one level lower. */
const heading = (Tag: Level) =>
  function Heading({ node: _node, ...props }: ComponentPropsWithoutRef<'h1'> & { node?: unknown }) {
    return <Tag {...props} />;
  };

const components: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
  h1: heading('h2'),
  h2: heading('h3'),
  h3: heading('h4'),
  h4: heading('h5'),
  h5: heading('h6'),
  table: Table,
  pre: Pre,
};

/**
 * Renders Markdown from documents and replies. Raw HTML in the source is never rendered (react-markdown's
 * default), and links open in a new tab without handing over the opener.
 */
export function Markdown({ children, variant }: { children: string; variant: 'chat' | 'plate' }) {
  return (
    <div className={variant === 'plate' ? 'prose-plate' : 'prose-chat'}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
