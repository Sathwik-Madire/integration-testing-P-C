import { useEffect, useState, type ReactNode } from 'react';
import type { PegaEdgeDetail } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { secondary } from '../lib/ui';

const cap = (v: string): string => `${v.charAt(0).toUpperCase()}${v.slice(1)}`;
const NAMES: Record<string, string> = { submit: 'Submit', cancel: 'Cancel', next: 'Next', previous: 'Previous' };

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-4 border-t border-rule pt-3 first:mt-0 first:border-t-0 first:pt-0">
      <h3 className="m-0 text-label font-semibold text-ink">{title}</h3>
      <div className="mt-1.5 text-label text-ink">{children}</div>
    </section>
  );
}

const Row = ({ k, v }: { k: string; v: ReactNode }) => (
  <div className="grid grid-cols-[7.5rem_1fr] gap-x-3 py-0.5"><dt className="text-haze">{k}</dt><dd className="m-0 min-w-0 break-words">{v}</dd></div>
);

/**
 * Everything known about one connection of a Pega workflow, in plain words: what it does, what fires it, the screen it shows with its fields, the
 * rules around it and the passages of the documentation the person added. Read from the files Studio holds, so it needs no agent and costs nothing.
 */
export function PegaEdgePanel({ slug, workflow, edge, onExplain }: { slug: string; workflow: string; edge: string; onExplain?: (detail: PegaEdgeDetail) => void }) {
  const [detail, setDetail] = useState<PegaEdgeDetail | null>(null);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let current = true;
    setDetail(null);
    setProblem('');
    api.pegaEdge(slug, workflow, edge).then((d) => current && setDetail(d), (e) => current && setProblem(e instanceof ApiError ? e.message : 'The details of this connection could not be read.'));
    return () => { current = false; };
  }, [slug, workflow, edge]);

  if (problem) return <p role="alert" className="m-0 mt-1 text-label text-red-700">{problem}</p>;
  if (!detail) return <p role="status" className="m-0 mt-1 text-label text-haze">Reading this connection…</p>;
  const a = detail.flowAction;
  return (
    <div>
      <p className="m-0 text-label font-medium text-ink">{detail.summary}</p>
      <Block title="Connection">
        <dl className="m-0">
          <Row k="From" v={<>{detail.from.label} <span className="text-haze">({detail.from.type})</span></>} />
          <Row k="To" v={<>{detail.to.label} <span className="text-haze">({detail.to.type})</span></>} />
          <Row k="Fired by" v={detail.trigger ? <>{detail.trigger.kind || 'Trigger'}: {detail.trigger.label || detail.trigger.name}{detail.trigger.name && detail.trigger.name !== detail.trigger.label ? <span className="text-haze"> ({detail.trigger.name})</span> : null}</> : 'Nothing: it follows on by itself'} />
          <Row k="Workflow" v={<>{detail.workflow.name} <span className="text-haze">· {detail.workflow.className}{detail.workflow.ruleset ? ` · ${detail.workflow.ruleset}` : ''}</span></>} />
          <Row k="How sure" v={`${detail.edge.status ?? 'unknown'}${typeof detail.edge.confidence === 'number' ? `, confidence ${Math.round(detail.edge.confidence * 100)}%` : ''}${detail.edge.evidence ? `, from ${detail.edge.evidence.replace(/_/g, ' ')}` : ''}`} />
        </dl>
      </Block>

      {a && (
        <Block title={`Action: ${a.label}`}>
          <dl className="m-0">
            <Row k="Rule" v={<>{a.name} <span className="text-haze">· {a.className}</span></>} />
            {a.usedAs && <Row k="Used as" v={cap(a.usedAs.toLowerCase().replace(/_/g, ' '))} />}
            {a.visible && <Row k="Shown" v={cap(a.visible.toLowerCase())} />}
            {Object.keys(a.buttons).length > 0 && <Row k="Buttons" v={Object.entries(a.buttons).map(([k, v]) => `${NAMES[k] ?? cap(k)}: ${v}`).join(' · ')} />}
            {Object.entries(a.behaviour).map(([k, v]) => <Row key={k} k={k} v={v} />)}
            {a.updatedBy && <Row k="Last changed" v={`${a.updated ?? a.created ?? ''} by ${a.updatedBy}`.trim()} />}
          </dl>
        </Block>
      )}

      {detail.screen && (
        <Block title={`Screen: ${detail.screen.label} (${detail.screen.fields.length} field${detail.screen.fields.length === 1 ? '' : 's'})`}>
          {detail.screen.fields.length === 0 ? <span className="text-haze">No fields could be read from this screen.</span> : (
            <ul className="m-0 list-none space-y-2 p-0">
              {detail.screen.fields.map((f) => (
                <li key={f.property}>
                  <span className="font-medium">{f.label}</span>
                  <span className="text-haze"> · {f.property}{f.type ? ` · ${f.type}` : ''}</span>
                  {f.validation && <span className="block text-haze">Checked by the rule {f.validation}</span>}
                  {f.choices && <span className="block text-haze">Choices: {f.choices.join(', ')}</span>}
                  {f.decoded === false && <span className="block text-haze">This property's own rule is not in the export.</span>}
                </li>
              ))}
            </ul>
          )}
        </Block>
      )}

      {detail.relatedRules.length > 0 && (
        <Block title="Rules tied to this action">
          <ul className="m-0 list-none p-0">{detail.relatedRules.map((r, i) => <li key={`${r.type}${i}`}>{r.type.replace(/_/g, ' ')} <span className="text-haze">· {r.status}{r.evidence ? ` · ${r.evidence}` : ''}</span></li>)}</ul>
        </Block>
      )}

      <Block title="In your documentation">
        {detail.documentation.length === 0 ? <span className="text-haze">Nothing found that mentions this connection.</span> : (
          <ul className="m-0 list-none space-y-2 p-0">{detail.documentation.map((p) => <li key={p.text}><span className="block text-haze">{p.file}</span>{p.text}</li>)}</ul>
        )}
      </Block>

      <Block title="Your screen pictures">
        {detail.screenPictures.length === 0 ? <span className="text-haze">No screen pictures were added.</span> : (
          <span className="text-haze">{detail.screenPictures.length} added ({detail.screenPictures.join(', ')}). Studio cannot read pictures; the agent can.</span>
        )}
      </Block>

      {detail.notes.length > 0 && <Block title="Not found"><ul className="m-0 list-none space-y-1 p-0 text-haze">{detail.notes.map((n) => <li key={n}>{n}</li>)}</ul></Block>}

      {onExplain && <button type="button" className={`${secondary} mt-4`} onClick={() => onExplain(detail)}>Ask the agent to explain this connection</button>}
    </div>
  );
}
