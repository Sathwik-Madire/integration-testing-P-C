import { CircleAlert, CircleCheck } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ConnectorChoiceView, ConnectorChoicesView, ConnectorPick, ConnectorProfileView, ConnectorStepView, EngineOptionView } from '../../../shared/types';
import { api } from '../api/client';
import { starterFor } from '../lib/templates';
import { field, primary, secondary } from '../lib/ui';
import { CONNECTOR_PREFILL } from '../state/pages';
import { setSlice } from '../state/store';

export interface ChoicesApi {
  get: (slug: string) => Promise<ConnectorChoicesView>;
  choose: (slug: string, nodeId: string, pick: ConnectorPick) => Promise<ConnectorChoicesView>;
  clear: (slug: string, nodeId: string) => Promise<ConnectorChoicesView>;
  leaveRest: (slug: string) => Promise<ConnectorChoicesView>;
}

const realApi: ChoicesApi = {
  get: (s) => api.connectorChoices(s), choose: (s, n, p) => api.chooseConnector(s, n, p), clear: (s, n) => api.clearConnectorChoice(s, n), leaveRest: (s) => api.leaveRestToAgent(s),
};

const LEAVE = 'agent';
const SKIP = 'skip';
const SOURCE_LABEL = { orkest: 'Orkest library', hub: 'Camunda Hub', builtin: 'Camunda built-in' } as const;
const ORIGIN_NOTE = { local: '', hub: ' (from Camunda Hub)', marketplace: ' (from the Marketplace)' } as const;
const CLASS_WORD = { clean: 'Clean', 'needs-refactor': 'Needs refactoring', 'needs-redesign': 'Needs redesign' } as const;
const CLASS_HELP = {
  clean: 'Reads and writes process variables only, so it converts directly.',
  'needs-refactor': 'Mixes business logic with engine helpers; the logic is moved out first.',
  'needs-redesign': 'Depends on engine internals or a shared transaction; it must be redesigned, not just converted.',
} as const;
const PEGA_MATCH_LABEL = {
  one_to_one: 'Direct 1:1 Pega mapping',
  partial: 'Partial Pega mapping',
  no_ootb: 'No built-in connector (Pega)',
} as const;
const PEGA_MATCH_TONE = {
  one_to_one: 'border-buoy/40 text-buoy',
  partial: 'border-lantern/40 text-lantern',
  no_ootb: 'border-rule text-haze',
} as const;
const errText = (e: unknown) => (e instanceof Error ? e.message : 'Could not save your choice.');

/** The select's value for what is recorded: "orkest:<id>", "hub:<id>", "builtin:<id>", "agent", or "" for nothing yet. */
const ENGINE = 'engine';
/** What a Camunda 8 project is shown: every list, the wording the screen always had. */
const C8_PROFILE: ConnectorProfileView = {
  family: 'camunda8', ownOptions: false, heading: 'Which connector should each of these steps use?', headingDone: 'Your connector choices', scopeNote: '', optionsHeading: '', agentDecideNote: '',
  sources: { orkest: true, hub: true, marketplace: true }, customConnector: true, canSkip: true,
};
const valueOf = (c: ConnectorChoiceView | undefined): string => (!c ? '' : c.decision === 'agent' ? LEAVE : c.decision === 'skip' ? SKIP : c.source === ENGINE ? `${ENGINE}:${c.templateId}` : c.decision === 'worker' || c.decision === 'custom' || c.decision === 'adapter' ? c.decision : `${c.source}:${c.templateId}`);

function pickOf(value: string): ConnectorPick | null {
  if (value === LEAVE) return { decision: 'agent' };
  if (value === SKIP) return { decision: 'skip' };
  if (value === 'worker') return { decision: 'worker' };
  if (value === 'custom') return { decision: 'custom' };
  if (value === 'adapter') return { decision: 'adapter' };
  const at = value.indexOf(':');
  const source = value.slice(0, at);
  if (at < 0 || (source !== ENGINE && source !== 'orkest' && source !== 'hub' && source !== 'builtin' && source !== 'community')) return null;
  return { decision: 'user', source, templateId: value.slice(at + 1) };
}

/** What was chosen, in words: the connector's name and where it comes from. A choice that is no longer on offer for the step still shows its id. */
function chosenText(step: ConnectorStepView, c: ConnectorChoiceView, profile: ConnectorProfileView = C8_PROFILE): string {
  if (c.decision === 'agent') return !profile.ownOptions ? 'Left to the agent (best practices)' : 'Left to the agent (it picks one of the options)';
  if (c.decision === 'skip') return 'Not built, as you chose';
  if (c.decision === 'worker') return 'A job worker with your own logic';
  if (c.decision === 'custom') return 'A custom connector, built for this delegate';
  if (c.decision === 'adapter') return 'Interim: Camunda 7 Adapter (time-boxed, reported as partial)';
  if (c.source === ENGINE) return step.engineOptions?.find((o) => o.id === c.templateId)?.label ?? c.templateId ?? '';
  const source = c.source ?? 'orkest';
  type Named = { templateId: string; name: string; origin?: 'local' | 'hub' | 'marketplace' };
  const found = (step.options[source as 'orkest'] as Named[]).find((x) => x.templateId === c.templateId);
  const origin = source === 'orkest' && found?.origin ? ORIGIN_NOTE[found.origin] : '';
  return `${found?.name ?? c.templateId ?? ''} · ${SOURCE_LABEL[source as 'orkest']}${origin}`;
}

interface ProviderOption { value: string; label: string; disabled?: boolean; group?: string }

/** One provider of connectors for a step: what it has for this requirement, or plainly that it has none. */
function Provider({ name, none, options, current, busy, onPick }: {
  name: string; none: string; options: ProviderOption[]; current: string; busy: boolean; onPick: (value: string) => void;
}) {
  const id = useId();
  const groups = [...new Set(options.map((o) => o.group ?? ''))];
  return (
    <div className="mt-2 grid gap-x-3 gap-y-1 sm:grid-cols-[13rem_minmax(0,1fr)]">
      <p className="m-0 text-label font-semibold">{name}</p>
      <div>
        {options.length === 0 ? (
          <p className="m-0 text-label text-haze">{none}</p>
        ) : (
          <>
            <label htmlFor={id} className="sr-only">{`${name}: choose a connector`}</label>
            <select id={id} value={options.some((o) => o.value === current) ? current : ''} disabled={busy} onChange={(e) => e.target.value !== '' && onPick(e.target.value)} className={field}>
              <option value="" disabled>{`Choose one of ${options.length}…`}</option>
              {groups.map((g) => {
                const items = options.filter((o) => (o.group ?? '') === g).map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>);
                return g === '' ? items : <optgroup key={g} label={g}>{items}</optgroup>;
              })}
            </select>
          </>
        )}
      </div>
    </div>
  );
}

/** The options of a project that does not use Camunda 8 connectors: one list, each option with what it is, what it needs and when it fits. */
function EngineOptions({ step, heading, current, busy, onPick }: { step: ConnectorStepView; heading: string; current: string; busy: boolean; onPick: (value: string) => void }) {
  const options: EngineOptionView[] = step.engineOptions ?? [];
  const id = useId();
  // Nothing recorded yet, or "leave it to the agent" recorded: the default entry is shown.
  const shown = current === '' || current === LEAVE ? LEAVE : current;
  const picked = options.find((o) => `${ENGINE}:${o.id}` === current);
  return (
    <div className="mt-2 min-w-0">
      <label htmlFor={id} className="block text-label font-semibold">Connector required</label>
      <select id={id} value={shown} disabled={busy} onChange={(e) => onPick(e.target.value)} className={`${field} mt-1`}>
        <option value={LEAVE}>Select the connector (the agent chooses)</option>
        {current === SKIP && <option value={SKIP} disabled>Do not build this step</option>}
        {options.map((o) => <option key={o.id} value={`${ENGINE}:${o.id}`} disabled={Boolean(o.unavailable)}>{`${o.label}${o.recommended ? ' (suggested for this step)' : ''}${o.unavailable ? ' (not available)' : ''}`}</option>)}
      </select>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">{heading || 'Options'} for {step.title}. Keep the first entry to leave the choice to the agent; it only picks from this list.</p>
      {picked && (
        <div className="mt-1 max-w-prose text-small text-haze">
          {picked.badge && <span className="mb-0.5 mr-2 inline-block rounded-full border border-rule px-2">{picked.badge}</span>}
          <span>{picked.explanation}</span>
          {picked.requirements.length > 0 && <span className="block">Needs: {picked.requirements.join('; ')}.</span>}
          {picked.details && <details className="mt-0.5"><summary className="cursor-pointer underline underline-offset-4">Technical details</summary><span className="block pt-0.5">{picked.details}</span></details>}
        </div>
      )}
    </div>
  );
}

function Step({ step, profile, chosen, problem, busy, onPick, onClear, onCreate }: {
  step: ConnectorStepView; profile: ConnectorProfileView; chosen: ConnectorChoiceView | undefined; /** Why the recorded choice no longer fits. */ problem?: string; busy: boolean; onPick: (id: string, v: string) => void; onClear: (id: string) => void; onCreate: (s: ConnectorStepView) => void;
}) {
  const { options } = step;
  const current = valueOf(chosen);
  const pick = (value: string) => onPick(step.connectorNodeId, value);
  const status = chosen ? (
    <span className={`inline-flex flex-wrap items-center gap-2 ${problem ? 'text-reef' : 'text-buoy'}`}>
      {problem ? <CircleAlert size={15} aria-hidden="true" /> : <CircleCheck size={15} aria-hidden="true" />} {chosenText(step, chosen, profile)}
      <button type="button" className="text-haze underline underline-offset-4 hover:text-ink" disabled={busy} onClick={() => onClear(step.connectorNodeId)}>Clear</button>
    </span>
  ) : <span className="text-lantern">Not chosen yet</span>;

  const orkest: ProviderOption[] = options.orkest.map((o) => ({ value: `orkest:${o.templateId}`, label: `${o.name} · v${o.version}${ORIGIN_NOTE[o.origin]}` }));
  const hub: ProviderOption[] = options.hub.map((h) => ({ value: `hub:${h.templateId}`, disabled: !h.inOrkest, label: h.inOrkest ? `${h.name} · v${h.orkestVersion}` : `${h.name} · add it to Orkest first (Settings > Connectors)` }));
  const ready = options.community.filter((c) => c.hasTemplate);
  const market: ProviderOption[] = [
    ...options.builtin.map((b) => ({ value: `builtin:${b.templateId}`, label: `${b.name} · v${b.version}`, group: 'Camunda built-in connectors' })),
    ...ready.map((c) => ({ value: `community:${c.templateId}`, label: `${c.name}${c.vendor ? ` · by ${c.vendor}` : ''} · added to Orkest when chosen`, group: 'Listed on marketplace.camunda.com' })),
  ];

  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <p className="m-0 font-semibold">{step.title}</p>
      <p className="m-0 text-small text-haze">{step.subtitle}{step.ootbTemplateHint && !profile.ownOptions ? ` · looks like: ${step.ootbTemplateHint}` : ''}</p>
      {problem && (
        <p role="alert" className="m-0 mt-1 flex max-w-prose items-start gap-1.5 text-label text-reef">
          <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> <span>{problem}</span>
        </p>
      )}
      {step.alternatives && (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">
          Your requirements name {step.members.map((m) => m.label).join(' and ')} for this one decision step. Choose the one connector to integrate; the other is not built.
        </p>
      )}
      {step.delegate?.connectorTask && (
        <div className="mt-2 max-w-prose rounded-[6px] border border-rule px-3 py-2 text-small">
          <p className="m-0">{step.delegate.connectorTask.summary} In Camunda 8 you can:</p>
          <ul className="m-0 mt-1 list-disc pl-5">
            {step.delegate.connectorTask.options.map((o) => <li key={o.id}><span className="font-semibold">{o.label}.</span> <span className="text-haze">{o.explanation}</span></li>)}
          </ul>
          <details className="mt-1 text-haze"><summary className="cursor-pointer underline underline-offset-4">Technical details</summary><span className="block pt-0.5">Camunda 7 connector id: {step.delegate.connectorTask.connectorId}. {step.delegate.recommendedWhy}</span></details>
        </div>
      )}
      {step.delegate && !step.delegate.connectorTask && (
        <div className="mt-2 max-w-prose rounded-[6px] border border-rule px-3 py-2 text-small">
          <p className="m-0"><span className="font-semibold">{CLASS_WORD[step.delegate.class]}.</span> {CLASS_HELP[step.delegate.class]}</p>
          {step.delegate.reasons.length > 0 && step.delegate.class !== 'clean' && (
            <ul className="m-0 mt-1 list-disc pl-5 text-haze">{step.delegate.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
          )}
          <p className="m-0 mt-1"><span className="font-semibold">Recommended: {step.delegate.recommended === 'connector' ? 'a ready-made connector' : 'a job worker'}.</span> {step.delegate.recommendedWhy}</p>
          {step.delegate.elements.length > 0 && <p className="m-0 mt-1 text-haze">Used by: {step.delegate.elements.map((e) => e.replace(/^el:/, '')).join(', ')}</p>}
        </div>
      )}
      {step.pegaMapping && (
        <div className="mt-2 max-w-prose rounded-[6px] border border-rule px-3 py-2 text-small">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-block rounded-full border px-2 py-0.5 font-semibold ${PEGA_MATCH_TONE[step.pegaMapping.match]}`}>
              {step.pegaMapping.autoApplied ? '1:1 Pega mapping (applied)' : PEGA_MATCH_LABEL[step.pegaMapping.match]}
            </span>
            <span className="font-semibold">{step.pegaMapping.targetName}</span>
            {step.pegaMapping.targetId && <span className="text-haze">({step.pegaMapping.targetId})</span>}
          </div>
          <p className="m-0 mt-1 text-haze">
            Pega rule: {step.pegaMapping.pegaName}{step.pegaMapping.pegaClass ? ` · ${step.pegaMapping.pegaClass}` : ''}
          </p>
          {(step.pegaMapping.unresolved.length > 0 || step.pegaMapping.notes.length > 0) && (
            <details className="mt-1 text-haze">
              <summary className="cursor-pointer underline underline-offset-4">
                {step.pegaMapping.unresolved.length > 0
                  ? `Pega mapping details (${step.pegaMapping.unresolved.length} to configure)`
                  : 'Pega mapping notes'}
              </summary>
              {step.pegaMapping.unresolved.length > 0 && (
                <ul className="m-0 mt-1 list-disc pl-5 text-lantern">
                  {step.pegaMapping.unresolved.map((u) => <li key={u}>{u}</li>)}
                </ul>
              )}
              {step.pegaMapping.notes.length > 0 && (
                <ul className="m-0 mt-1 list-disc pl-5">
                  {step.pegaMapping.notes.map((n) => <li key={n}>{n}</li>)}
                </ul>
              )}
            </details>
          )}
        </div>
      )}
      {profile.ownOptions ? (
        <EngineOptions step={step} heading={profile.optionsHeading} current={current} busy={busy} onPick={pick} />
      ) : (
        <>
        <Provider name="Orkest AI Studio" none="No connector for this requirement in Orkest AI Studio." options={orkest} current={current} busy={busy} onPick={pick} />
        <Provider name="Camunda Hub catalog" none="No connector for this requirement in your Camunda Hub catalog." options={hub} current={current} busy={busy} onPick={pick} />
        <Provider name="Camunda Marketplace" none="No connector for this requirement on the Camunda Marketplace." options={market} current={current} busy={busy} onPick={pick} />
        </>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {step.delegate ? (
          <>
            <button type="button" className={step.delegate.recommended === 'worker' ? primary : secondary} disabled={busy} onClick={() => onPick(step.connectorNodeId, 'worker')}>Use a job worker</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => onPick(step.connectorNodeId, 'custom')}>Build a custom connector for me</button>
            {!step.delegate.connectorTask && <button type="button" className={secondary} disabled={busy} onClick={() => onPick(step.connectorNodeId, 'adapter')}>Interim: Camunda 7 Adapter</button>}
          </>
        ) : profile.customConnector ? (
          <button type="button" className={step.noMatch ? primary : secondary} disabled={busy} onClick={() => onCreate(step)}>Create a custom connector</button>
        ) : null}
        {!chosen && <button type="button" className={secondary} disabled={busy} onClick={() => onPick(step.connectorNodeId, LEAVE)}>Let the agent decide</button>}
        {profile.canSkip && !step.delegate && current !== SKIP && <button type="button" className={secondary} disabled={busy} onClick={() => onPick(step.connectorNodeId, SKIP)}>Do not build this step</button>}
        <div className="min-h-5 text-label">{status}</div>
      </div>
      {current === SKIP && <p className="m-0 mt-1 max-w-prose text-small text-haze">The application will not connect to this system. The process passes straight through this step.</p>}
      {step.delegate?.connectorTask ? (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">Pick a connector from a list above to use it instead of code. A custom connector is written by the agent and bound for this task.</p>
      ) : step.delegate ? (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">Pick a connector from a list above to use it instead of code. A custom connector is written by the agent with the Connector SDK and bound for this step. The Camunda 7 Adapter runs the old delegate unchanged behind one generic worker: it is a short bridge for very clean delegates only, it hides redesign work, and it is reported as partial.</p>
      ) : profile.ownOptions ? (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">{profile.agentDecideNote}</p>
      ) : (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">A custom connector opens Settings &gt; Connectors with a new template ready. Save it, come back here, and it is offered for this step.</p>
      )}
    </li>
  );
}

const storeKey = (slug: string) => `orkest.connectorPanel.${slug}`;
function readHidden(slug: string): boolean {
  try { return window.localStorage.getItem(storeKey(slug)) === 'hidden'; } catch { return false; }
}
function writeHidden(slug: string, hidden: boolean): void {
  try { window.localStorage.setItem(storeKey(slug), hidden ? 'hidden' : 'shown'); } catch { /* storage blocked: the choice lasts until reload */ }
}

/** The card's frame: the title row with the Hide / Show button at its top right, and the body that the button folds away. */
export function PanelFrame({ label, title, summary, hidden, onToggle, bodyId, embedded, children }: {
  label: string; title: string; summary: string; hidden: boolean; onToggle: () => void; bodyId: string; embedded?: boolean; children: ReactNode;
}) {
  return (
    <section aria-label={label} className="max-w-3xl rounded-[8px] border border-rule bg-surface px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="m-0 text-small font-semibold text-haze">Studio</p>
          <h3 className="m-0 mt-1 text-body font-semibold">{title}</h3>
          {hidden && <p className="m-0 mt-1 text-small text-haze">{summary}</p>}
        </div>
        {!embedded && (
          <button type="button" aria-expanded={!hidden} aria-controls={bodyId} onClick={onToggle}
            className={`${secondary} shrink-0 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-course/40`}>
            {hidden ? 'Show' : 'Hide'}
          </button>
        )}
      </div>
      <div id={bodyId} hidden={hidden}>{children}</div>
    </section>
  );
}

/**
 * The person's connector choice for each connector step, shown in the chat as a card from Studio. Alternatives for one decision step (two providers of the same
 * assessment) are one card with one choice. Each card offers only the connectors that fit it, each marked with where it comes from; when none fits, it offers
 * to create a custom connector in Settings. Studio records the choice (signed, so the agent cannot), the agent waits for it before it binds the connectors,
 * and the build check compares what the agent bound with it. Shown only once the project has connector steps.
 */
export function ConnectorChoicesPanel({ slug, refreshKey, io = realApi, embedded = false }: { slug: string; refreshKey?: unknown; io?: ChoicesApi; /** Shown inside a drawer of its own: always open, no Hide button, and a line while the catalog loads. */ embedded?: boolean }) {
  const [view, setView] = useState<ConnectorChoicesView | null>(null);
  const [loaded, setLoaded] = useState(false);
  // Counts the person's own changes: an answer to a read that began before the latest change is older than what is on screen and is dropped, so it can never bring an old state back.
  const generation = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Once every step is answered the card folds into a short summary; the person can open it again to change an answer.
  const [reopened, setReopened] = useState(false);
  // Once seen, the notice stays until the person leaves the page: the first new choice makes a fresh signed file and would otherwise erase it.
  const [sawChanged, setSawChanged] = useState(false);
  useEffect(() => { if (view?.tampered) setSawChanged(true); }, [view?.tampered]);
  // Hide / Show: remembered per project. Nothing stored means open, so a card that needs the person is never hidden by default.
  const [hiddenStored, setHidden] = useState(() => readHidden(slug));
  const hidden = embedded ? false : hiddenStored;
  useEffect(() => setHidden(readHidden(slug)), [slug]);
  const bodyId = useId();
  const toggle = () => { const next = !hidden; setHidden(next); writeHidden(slug, next); };

  const load = useCallback(() => {
    let current = true;
    const started = generation.current;
    const fresh = () => current && started === generation.current;
    Promise.resolve().then(() => io.get(slug)).then((v) => { if (fresh()) { setView(v); setLoaded(true); } }, () => { if (fresh()) { setView(null); setLoaded(true); } });
    return () => { current = false; };
  }, [io, slug]);
  useEffect(() => load(), [load, refreshKey]);

  // While Studio is still reading the built-in connectors' template files, the lists grow: ask again every few seconds, for a minute at most.
  const pending = view?.pending === true;
  useEffect(() => {
    if (!pending) return;
    let tries = 0;
    const timer = setInterval(() => {
      if (++tries > 10) clearInterval(timer);
      else void load();
    }, 6000);
    return () => clearInterval(timer);
  }, [pending, load]);

  // Coming back from Settings (where a custom connector was made) shows it at once.
  useEffect(() => {
    const again = () => { void load(); };
    const visible = () => { if (document.visibilityState === 'visible') again(); };
    window.addEventListener('focus', again);
    window.addEventListener('hashchange', again);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('hashchange', again);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [load]);

  async function run(action: () => Promise<ConnectorChoicesView>) {
    setBusy(true);
    setError(null);
    generation.current++;
    try {
      setView(await action());
    } catch (e) {
      setError(errText(e));
    } finally {
      generation.current++;
      setBusy(false);
    }
  }

  /** Opens Settings > Connectors > New template with this step's name and a README already in it. */
  function createCustom(step: ConnectorStepView) {
    setSlice(CONNECTOR_PREFILL, starterFor(step.title, step.protocol, view?.camunda));
    window.location.hash = '#/settings';
  }

  if (embedded && !loaded) return <p role="status" aria-busy="true" className="m-0 text-label text-haze">Loading connectors…</p>;
  if (!view || view.steps.length === 0) return null;
  // A recorded choice that no longer fits still needs the person: it is not counted as settled.
  const problems = view.problems ?? {};
  const unfit = view.steps.filter((s) => problems[s.connectorNodeId]).length;
  const waiting = view.steps.filter((s) => !view.choices[s.connectorNodeId]).length;
  const migrating = view.steps.some((s) => s.delegate);
  const profile = view.profile ?? C8_PROFILE;
  const recorded = view.steps.length - waiting;
  const summary = `${recorded} of ${view.steps.length} recorded${waiting > 0 ? `, ${waiting} still waiting for you` : ''}${unfit > 0 ? `, ${unfit} to choose again` : ''}`;
  const frame = { hidden, onToggle: toggle, bodyId, summary, embedded };

  if (waiting === 0 && unfit === 0 && !reopened && !view.tampered) {
    return (
      <PanelFrame label="Your decisions" title={migrating ? 'Your delegate and connector task decisions are recorded' : !profile.ownOptions ? 'Your connector choices are recorded' : `${profile.headingDone} are recorded`} {...frame}>
        <ul className="m-0 mt-2 list-none p-0">
          {view.steps.map((s) => (
            <li key={s.connectorNodeId} className="flex items-start gap-2 py-0.5 text-small">
              <CircleCheck size={15} className="mt-0.5 shrink-0 text-buoy" aria-hidden="true" />
              <span>
                <span className="font-semibold">{s.title.split(':')[0]}</span>: {chosenText(s, view.choices[s.connectorNodeId], profile)}
                {s.pegaMapping?.autoApplied && <span className="text-haze"> · 1:1 Pega mapping</span>}
              </span>
            </li>
          ))}
        </ul>
        <button type="button" className={`${secondary} mt-2`} onClick={() => setReopened(true)}>Change my choices</button>
      </PanelFrame>
    );
  }

  return (
    <PanelFrame label="Choose connectors" title={migrating ? (waiting > 0 ? 'How should each Java delegate or connector task run on Camunda 8?' : 'Your delegate and connector task decisions') : waiting > 0 ? profile.heading : profile.headingDone} {...frame}>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">
        {waiting > 0
          ? profile.ownOptions ? `${waiting} of ${view.steps.length} still need your choice. ${profile.scopeNote} The agent follows your choice when it builds the step.` : migrating ? `${waiting} of ${view.steps.length} still need your choice. Each delegate can become a job worker, a ready-made Camunda 8 connector or a custom connector. The migration waits for your answer before it writes any code.` : `${waiting} of ${view.steps.length} still need your choice. The agent waits for it before it builds the connectors, and the build fails if it does not use it.`
          : unfit > 0 ? `${unfit} of your choices no longer ${unfit === 1 ? 'fits' : 'fit'} this project. Nothing was changed for you: choose again.` : 'The agent must use these. Change one any time before the steps are built.'}
      </p>
      {!profile.ownOptions && view.camunda !== undefined && (
        <div className="mt-2 max-w-prose text-small text-haze">
          {view.camunda && <p className="m-0">The lists show only connectors that work with Camunda {view.camunda}, the version of this project.</p>}
          {(view.notes ?? []).length > 0 && (
            <ul className="m-0 mt-1 list-disc pl-5">{(view.notes ?? []).map((n) => <li key={n}>{n}</li>)}</ul>
          )}
        </div>
      )}
      {view.pending && !profile.ownOptions && <p aria-live="polite" className="m-0 mt-1 text-small text-haze">Still reading Camunda&apos;s built-in connectors, so the lists below may grow in a few seconds.</p>}
      {(view.tampered || sawChanged) && (
        <p role="alert" className="m-0 mt-2 inline-flex items-start gap-1.5 text-label text-reef">
          <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> The saved connector choices were changed outside Studio, so they were ignored. Please choose again.
        </p>
      )}
      <ul className="m-0 mt-2 list-none p-0">
        {view.steps.map((s) => (
          <Step key={s.connectorNodeId} step={s} profile={profile} chosen={view.choices[s.connectorNodeId]} problem={problems[s.connectorNodeId]} busy={busy}
            onPick={(id, value) => { const pick = pickOf(value); if (pick) void run(() => io.choose(slug, id, pick)); }}
            onClear={(id) => void run(() => io.clear(slug, id))} onCreate={createCustom} />
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className={waiting > 0 ? primary : secondary} disabled={busy || waiting === 0} onClick={() => void run(() => io.leaveRest(slug))}>Leave the rest to the agent</button>
        <div aria-live="polite" className="min-h-5 text-label">{error && <span role="alert" className="text-reef">{error}</span>}</div>
      </div>
    </PanelFrame>
  );
}
