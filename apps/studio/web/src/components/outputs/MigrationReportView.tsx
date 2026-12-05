import { CircleAlert, CircleCheck, CircleDashed, CircleX, Clock, Info, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import type { CostReport, CostTokens, MigrationBuckets, MigrationLine, MigrationReport, MigrationStageReport, MigrationStageState } from '../../../../shared/types';
import type { MigrationReportState } from '../../hooks/useMigrationReport';
import { useText } from '../../hooks/useText';
import { DecisionView } from './DecisionView';
import { DiagramView } from './DiagramView';
import { DocumentView } from './DocumentView';
import { Empty, Skeleton } from './Empty';

const STATE_WORD: Record<MigrationStageState, string> = {
  'not-started': 'Not started',
  working: 'In progress',
  waiting: 'Waiting for you',
  attention: 'Needs attention',
  done: 'Done',
};
const STATE_ICON = { 'not-started': CircleDashed, working: Clock, waiting: CircleAlert, attention: CircleX, done: CircleCheck } as const;
const STATE_TONE: Record<MigrationStageState, string> = {
  'not-started': 'text-plate-haze',
  working: 'text-plate-ink',
  waiting: 'text-plate-ink',
  attention: 'text-reef',
  done: 'text-buoy',
};
const LINE_ICON = { good: CircleCheck, warn: TriangleAlert, bad: CircleX, quiet: Info } as const;
const LINE_TONE: Record<MigrationLine['tone'], string> = { good: 'text-buoy', warn: 'text-plate-ink', bad: 'text-reef', quiet: 'text-plate-haze' };
const LINE_WORD: Record<MigrationLine['tone'], string> = { good: 'Good', warn: 'Check', bad: 'Needs a decision', quiet: 'Note' };

/** The three outcome numbers a business reader asks for first. */
function Totals({ totals }: { totals: MigrationReport['totals'] }) {
  const cells = [
    { label: 'Converted', value: totals.converted, hint: 'Works the same on Camunda 8', tone: 'text-buoy' },
    { label: 'Partly converted', value: totals.partial, hint: 'Converted, but a person must confirm or finish it', tone: 'text-plate-ink' },
    { label: 'Not converted', value: totals.notConverted, hint: 'Needs a decision before it can move', tone: 'text-reef' },
  ];
  return (
    <section aria-label="Overall result" className="mb-6">
      <div className="grid grid-cols-1 gap-3 @lg:grid-cols-3">
        {cells.map((c) => (
          <div key={c.label} className="rounded-[6px] border border-plate-rule px-4 py-3">
            <p className={`m-0 text-[2rem] font-semibold leading-none ${c.tone}`}>{c.value}</p>
            <p className="m-0 mt-1 text-label font-semibold text-plate-ink">{c.label}</p>
            <p className="m-0 text-label text-plate-haze">{c.hint}</p>
          </div>
        ))}
      </div>
      <p className="m-0 mt-2 text-label text-plate-haze">
        {totals.final ? 'Final result, from the outcome report.' : 'Running count so far, from the converted process steps. The final result appears when the migration finishes.'}
      </p>
    </section>
  );
}

function Bar({ b }: { b: MigrationBuckets }) {
  const total = b.converted + b.partial + b.notConverted;
  if (total === 0) return null;
  const pct = (n: number) => `${(n / total) * 100}%`;
  return (
    <div aria-hidden className="mt-3 flex h-2 overflow-hidden rounded-full bg-plate-rule">
      <div style={{ width: pct(b.converted) }} className="bg-buoy" />
      <div style={{ width: pct(b.partial) }} className="bg-plate-haze" />
      <div style={{ width: pct(b.notConverted) }} className="bg-reef" />
    </div>
  );
}

interface FormField { label: string; type: string; required: boolean; detail: string }
interface FormNode {
  components?: unknown[];
  type?: string;
  label?: string;
  key?: string;
  validate?: { required?: boolean; minLength?: number; maxLength?: number; min?: number; max?: number };
  defaultValue?: unknown;
  readonly?: boolean;
  disabled?: boolean;
  values?: { label?: string }[];
}

/** The fields of a Camunda form in plain words: what the person sees, whether it is required, and its limits and default. */
export function fieldsOf(schema: unknown, out: FormField[] = []): FormField[] {
  const node = schema as FormNode | null;
  if (!node || typeof node !== 'object') return out;
  const layout = ['default', 'group', 'dynamiclist'].includes(String(node.type));
  if (node.type && !layout && node.type !== 'text' && node.type !== 'separator') {
    const v = node.validate ?? {};
    const bits = [
      node.readonly || node.disabled ? 'read-only' : '',
      v.minLength !== undefined || v.maxLength !== undefined ? `length ${v.minLength ?? 0} to ${v.maxLength ?? 'any'}` : '',
      v.min !== undefined || v.max !== undefined ? `between ${v.min ?? 'any'} and ${v.max ?? 'any'}` : '',
      node.defaultValue !== undefined && node.defaultValue !== '' ? `default ${String(node.defaultValue)}` : '',
      Array.isArray(node.values) ? `choices: ${node.values.map((x) => x.label).filter(Boolean).join(', ')}` : '',
    ].filter(Boolean);
    out.push({ label: String(node.label ?? node.key ?? node.type), type: String(node.type), required: v.required === true, detail: bits.join('; ') });
  }
  for (const c of Array.isArray(node.components) ? node.components : []) fieldsOf(c, out);
  return out;
}

const FIELD_TYPE: Record<string, string> = { textfield: 'Text', textarea: 'Long text', number: 'Number', checkbox: 'Checkbox', select: 'Drop-down', radio: 'Choice', datetime: 'Date or time', checklist: 'Checklist', taglist: 'Tags', button: 'Button', expression: 'Calculated', filepicker: 'File', table: 'Table', iframe: 'Embedded page' };

function FormSummary({ slug, path }: { slug: string; path: string }) {
  const loaded = useText(slug, path);
  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') return <p role="alert" className="m-0 text-plate-ink">{loaded.message}</p>;
  let fields: FormField[];
  try {
    fields = fieldsOf(JSON.parse(loaded.text));
  } catch {
    return <p className="m-0 text-plate-ink">This form file could not be read.</p>;
  }
  return (
    <table className="w-full text-label">
      <caption className="mb-1 text-left text-plate-haze">{fields.length} fields, as a person sees them</caption>
      <thead><tr className="text-left text-plate-haze"><th className="py-1 font-normal">Field</th><th className="py-1 font-normal">Kind</th><th className="py-1 font-normal">Required</th><th className="py-1 font-normal">Limits and defaults</th></tr></thead>
      <tbody>
        {fields.map((f, i) => (
          <tr key={`${i}-${f.label}`} className="border-t border-plate-rule"><td className="py-1 text-plate-ink">{f.label}</td><td className="py-1 text-plate-haze">{FIELD_TYPE[f.type] ?? f.type}</td><td className="py-1 text-plate-ink">{f.required ? 'Yes' : 'No'}</td><td className="py-1 text-plate-haze">{f.detail || '-'}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function FileLink({ slug, file, startOpen = false }: { slug: string; file: { label: string; path: string }; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const ext = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
  return (
    <div className="mt-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="text-label font-semibold text-plate-ink underline underline-offset-2">
        {open ? 'Hide' : 'Show'} {file.label}
      </button>
      {open && (
        <div className="mt-2 rounded-[6px] border border-plate-rule p-3">
          {ext === '.form' ? <FormSummary slug={slug} path={file.path} /> : ext === '.bpmn' ? <DiagramView slug={slug} path={file.path} /> : ext === '.dmn' ? <DecisionView slug={slug} path={file.path} /> : <DocumentView slug={slug} path={file.path} />}
        </div>
      )}
    </div>
  );
}

function StageCard({ slug, index, stage, review = false }: { slug: string; index: number; stage: MigrationStageReport; review?: boolean }) {
  const Icon = STATE_ICON[stage.state];
  return (
    <li className="rounded-[6px] border border-plate-rule px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="m-0 text-section font-semibold text-plate-ink">
          <span className="mr-2 text-plate-haze">{index}</span>
          {stage.label}
        </h3>
        <span className={`inline-flex items-center gap-1.5 text-label font-semibold ${STATE_TONE[stage.state]}`}>
          <Icon aria-hidden size={16} />
          {STATE_WORD[stage.state]}
        </span>
      </div>
      <p className="m-0 mt-1 text-label text-plate-haze">{stage.purpose}</p>
      <p className="m-0 mt-2 text-plate-ink">{stage.headline}</p>
      {stage.metrics.length > 0 && (
        <dl className="m-0 mt-3 flex flex-wrap gap-x-6 gap-y-2">
          {stage.metrics.map((m) => (
            <div key={m.label}>
              <dt className="text-label text-plate-haze">{m.label}</dt>
              <dd className="m-0 text-section font-semibold text-plate-ink">{m.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {stage.buckets && <Bar b={stage.buckets} />}
      {stage.lines.length > 0 && (
        <ul className="m-0 mt-3 list-none space-y-1 p-0">
          {stage.lines.map((l, i) => {
            const LineIcon = LINE_ICON[l.tone];
            return (
              <li key={`${i}-${l.text}`} className={`flex items-start gap-2 text-label ${LINE_TONE[l.tone]}`}>
                <LineIcon aria-hidden size={15} className="mt-0.5 shrink-0" />
                <span>
                  <span className="sr-only">{LINE_WORD[l.tone]}: </span>
                  {l.text}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {review && stage.files.length > 0 && <p className="m-0 mt-3 text-label font-semibold text-plate-ink">Review these, then approve in the Chat tab.</p>}
      {stage.files.map((f) => <FileLink key={f.path} slug={slug} file={f} startOpen={review} />)}
    </li>
  );
}

const nf = new Intl.NumberFormat('en-US');
const dollars = (v: number | null) => (v === null ? 'No price known' : v < 0.01 && v > 0 ? '< $0.01' : `$${v.toFixed(2)}`);
const PRICE_SOURCE = { agent: "the agent's own report", custom: 'your price file', table: 'price table' } as const;

const sumTokens = (t: CostTokens) => t.input + t.output + t.cacheRead + t.cacheWrite;
interface UsageRow { key: string; label: string; tokens: CostTokens; usd: number | null; note?: string }

/** One table of token counts, a column for each kind of token, with a total row when it has several rows. */
function UsageTable({ title, hint, first, rows, noteHeader, total, partial = false }: { title: string; hint?: string; first: string; rows: UsageRow[]; noteHeader?: string; total?: CostReport; partial?: boolean }) {
  const head = 'border border-plate-rule bg-plate-rule/30 px-3 py-2 font-semibold text-plate-ink';
  const cell = 'border border-plate-rule px-3 py-2 tabular-nums text-plate-ink';
  const line = (r: UsageRow, bold = false) => (
    <tr key={r.key} className={bold ? 'font-semibold' : undefined}>
      <th scope="row" className={`${cell} text-left ${bold ? 'font-semibold' : 'font-normal'}`}>{r.label}</th>
      <td className={`${cell} text-right`}>{nf.format(r.tokens.input)}</td>
      <td className={`${cell} text-right`}>{nf.format(r.tokens.output)}</td>
      <td className={`${cell} text-right`}>{nf.format(r.tokens.cacheRead)}</td>
      <td className={`${cell} text-right`}>{nf.format(r.tokens.cacheWrite)}</td>
      <td className={`${cell} text-right font-semibold`}>{nf.format(sumTokens(r.tokens))}</td>
      {noteHeader && <td className={`${cell} text-left text-plate-haze`}>{r.note ?? ''}</td>}
      <td className={`${cell} text-right`}>{dollars(r.usd)}{r.usd !== null && partial && (r.key === 'total' || r.key === 'all') ? '+' : ''}</td>
    </tr>
  );
  return (
    <div className="mt-5 overflow-x-auto">
      <h4 className="m-0 mb-1 text-label font-semibold text-plate-ink">{title}{hint && <span className="ml-2 font-normal text-plate-haze">{hint}</span>}</h4>
      <table className="w-full min-w-[640px] border-collapse text-label">
        <thead>
          <tr>
            <th scope="col" className={`${head} text-left`}>{first}</th>
            <th scope="col" className={`${head} text-right`}>Input</th><th scope="col" className={`${head} text-right`}>Output</th>
            <th scope="col" className={`${head} text-right`}>Cache read</th><th scope="col" className={`${head} text-right`}>Cache write</th>
            <th scope="col" className={`${head} text-right`}>Total tokens</th>
            {noteHeader && <th scope="col" className={`${head} text-left`}>{noteHeader}</th>}
            <th scope="col" className={`${head} text-right`}>Cost</th>
          </tr>
        </thead>
        <tbody>{rows.map((r) => line(r))}</tbody>
        {total && rows.length > 1 && <tfoot>{line({ key: 'total', label: 'Total', tokens: total.tokens, usd: total.usd }, true)}</tfoot>}
      </table>
    </div>
  );
}

/** What the coding agent used on this migration, and an estimated cost. Labelled an estimate: it is for seeing where the work goes, not a bill. */
/** One row per coding agent (CLI), adding up its models. A cost is unknown when any of its models has no price. */
function byAgent(cost: CostReport): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const m of cost.byModel) {
    const name = m.agent || 'Unknown agent';
    const row = rows.get(name) ?? { key: name, label: name, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: 0 };
    row.tokens = { input: row.tokens.input + m.tokens.input, output: row.tokens.output + m.tokens.output, cacheRead: row.tokens.cacheRead + m.tokens.cacheRead, cacheWrite: row.tokens.cacheWrite + m.tokens.cacheWrite };
    row.usd = row.usd === null || m.usd === null ? null : row.usd + m.usd;
    rows.set(name, row);
  }
  return [...rows.values()];
}

export function CostCard({ cost }: { cost: CostReport }) {
  if (!cost.available) {
    return (
      <section aria-label="Cost" className="mt-6 rounded-[6px] border border-plate-rule px-4 py-3">
        <h3 className="m-0 text-section font-semibold text-plate-ink">Tokens and cost</h3>
        <p className="m-0 mt-1 text-label text-plate-haze">{cost.reason}</p>
      </section>
    );
  }
  return (
    <section aria-label="Cost" className="mt-6 rounded-[6px] border border-plate-rule px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="m-0 text-section font-semibold text-plate-ink">Tokens and cost <span className="text-label font-normal text-plate-haze">{cost.agents.length > 0 ? `for ${cost.agents.join(' and ')}` : ''}</span></h3>
        <p className="m-0 text-[1.5rem] font-semibold leading-none text-plate-ink">{dollars(cost.usd)}{cost.usd !== null && cost.unpricedModels.length > 0 ? '+' : ''} <span className="text-label font-normal text-plate-haze">{cost.usd === null ? 'no price is known for the models used' : cost.unpricedModels.length > 0 ? `at list price, not counting ${cost.unpricedModels.join(', ')} (no price known)` : 'at list price'}</span></p>
      </div>
      <UsageTable partial={cost.unpricedModels.length > 0} title="Total" first="Overall" rows={[{ key: 'all', label: 'All work', tokens: cost.tokens, usd: cost.usd }]} />
      {cost.helpers && (
        <p className="m-0 mt-2 text-label text-plate-haze">The total includes the helpers the agent started{cost.helpers.usd === null ? '' : `: ${dollars(cost.helpers.usd)} of it`}. Studio did not count them before, so older totals you may have noted are lower than what was really used.</p>
      )}
      {cost.byModel.length > 0 && (
        <UsageTable partial={cost.unpricedModels.length > 0} title="By coding agent (CLI)" hint="Each CLI the project has used, with everything its models used." first="Coding agent" rows={byAgent(cost)} total={cost} />
      )}
      {cost.byModel.length > 0 && (
        <UsageTable partial={cost.unpricedModels.length > 0} title="By model and effort" hint="The price depends on the model; the effort changes how many tokens the model uses, and the tokens are what is priced." first="Model" rows={cost.byModel.map((m) => ({ key: `${m.agent}|${m.model}|${m.effort ?? ''}`, label: [m.agent, m.model, m.effort ? `${m.effort.charAt(0).toUpperCase()}${m.effort.slice(1)} effort` : ''].filter(Boolean).join(' · '), tokens: m.tokens, usd: m.usd, note: m.priceSource ? PRICE_SOURCE[m.priceSource] : 'no price known' }))} noteHeader="Price from" total={cost} />
      )}
      {cost.byStage.length > 0 && (
        <UsageTable partial={cost.unpricedModels.length > 0} title="By stage" hint="Rough: the work is split at the time each stage finished." first="Stage" rows={cost.byStage.map((st) => ({ key: st.id, label: st.label, tokens: st.tokens, usd: st.usd }))} total={cost} />
      )}
      <ConversationSize cost={cost} />
      <p className="m-0 mt-3 text-label text-plate-haze">
        Tokens are counted from the usage each agent records on this computer, or prints in its own output while it works. The dollar figure is those tokens at the provider's published list price, not an invoice: the agent's own reported cost when it gives one, else {cost.customPrices ? 'your price file, else ' : ''}the table at {cost.pricesSource.replace('https://', '')} read on {cost.pricesReadAt}. Pay-as-you-go API use bills at these rates; a subscription is not billed per call, so there it is what the same use would cost on the API.
        {cost.unpricedModels.length > 0 && ` No price is known for ${cost.unpricedModels.join(', ')}, so those tokens are counted but not priced. To price a model, add a row to prices.json in Studio's folder (~/.orkest-studio): { "rows": [ { "idPrefix": "model-id", "input": 1.0, "output": 4.0 } ] }, in US dollars per million tokens.`}
      </p>
    </section>
  );
}

/** How much the main agent carried into each request, by stage: the number that decides most of the cost. Behind Technical details, because it is for whoever tunes it. */
function ConversationSize({ cost }: { cost: CostReport }) {
  const rows = cost.byStage.flatMap((st) => (st.conversation ? [{ id: st.id, label: st.label, ...st.conversation }] : []));
  if (rows.length === 0) return null;
  const cell = 'border border-plate-rule px-3 py-2 tabular-nums text-plate-ink';
  return (
    <details className="mt-4 text-label text-plate-haze">
      <summary className="cursor-pointer underline underline-offset-4">Technical details</summary>
      <p className="m-0 mt-2">Tokens the main agent sent with each request (its conversation size), and how often the provider's cache of that conversation had to be written again, which costs far more than reading it. Helpers are not included in the sizes.</p>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[480px] border-collapse">
          <thead>
            <tr>
              {['Stage', 'Average per request', 'Largest', 'Cache written again'].map((h, i) => <th key={h} scope="col" className={`${cell} font-semibold ${i === 0 ? 'text-left' : 'text-right'}`}>{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <th scope="row" className={`${cell} text-left font-normal`}>{r.label}</th>
                <td className={`${cell} text-right`}>{nf.format(r.average)}</td>
                <td className={`${cell} text-right`}>{nf.format(r.largest)}</td>
                <td className={`${cell} text-right`}>{nf.format(r.rebuilds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** The report of a Camunda 7 to 8 migration, shown on its last stage: the three outcome numbers, then every step with its evidence, read from the files the migration wrote. */
export function MigrationReportView({ slug, state, waiting }: { slug: string; state: MigrationReportState; waiting?: { label: string; stageId: string; open?: () => void } }) {
  const { report, error } = state;
  if (error && !report) return <p role="alert" className="m-0 py-6 text-plate-ink">{error}</p>;
  if (!report) return <Skeleton />;
  if (!report.solution) {
    return <Empty title="The migration report appears here.">It is written at the end of the migration, once the Camunda 7 project has been read and every step has run.</Empty>;
  }
  const s = report.solution;
  return (
    <div className="max-w-4xl">
      {waiting && (
        <div role="status" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-plate-ink px-4 py-3">
          <p className="m-0 text-plate-ink"><span className="font-semibold">Waiting for you:</span> {waiting.label}</p>
          {waiting.open ? <button type="button" onClick={waiting.open} className="inline-flex h-[34px] items-center rounded-full border border-plate-ink px-4 text-label font-semibold text-plate-ink transition-colors hover:bg-plate-rule">Open it to review</button> : <span className="text-label text-plate-haze">Its files are open below.</span>}
        </div>
      )}
      <header className="mb-5">
        <h2 className="m-0 text-section font-semibold text-plate-ink">{s.name}</h2>
        <p className="m-0 mt-1 text-plate-haze">
          Camunda 7 to Camunda {s.target ?? '8'}: {s.processes} {s.processes === 1 ? 'process' : 'processes'}, {s.elements} process steps, {s.decisions} decision {s.decisions === 1 ? 'table' : 'tables'}, {s.javaClasses} Java {s.javaClasses === 1 ? 'class' : 'classes'}.
        </p>
        {report.outcome && <p className="m-0 mt-1 text-plate-ink">{report.outcome.verdict}</p>}
      </header>
      <Totals totals={report.totals} />
      <ol className="m-0 list-none space-y-3 p-0">
        {report.stages.map((stage, i) => <StageCard key={stage.id} slug={slug} index={i + 1} stage={stage} review={waiting?.stageId === stage.id} />)}
      </ol>
      <p className="m-0 mt-5 text-label text-plate-haze">
        Every number here is counted from files the migration wrote. A passing check shows which checks ran, not that the migration is correct: the items marked "Check" or "Needs a decision" are where a person looks first.
      </p>
    </div>
  );
}
