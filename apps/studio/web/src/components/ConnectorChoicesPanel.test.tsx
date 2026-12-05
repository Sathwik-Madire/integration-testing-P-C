// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorChoicesView, ConnectorStepView } from '../../../shared/types';
import { Lexicon } from '../../../test-support/pseudo';
import { ConnectorChoicesPanel, type ChoicesApi } from './ConnectorChoicesPanel';

// Every name here is generated: the card shows whatever Studio sends, so no real connector is needed.
const lex = new Lexicon('panel');
const empty = { orkest: [], hub: [], builtin: [], community: [] };
const stepWith = (options: Partial<ConnectorStepView['options']>, over: Partial<ConnectorStepView> = {}): ConnectorStepView => ({
  connectorNodeId: 'C1', title: lex.name(1), subtitle: 'Sends data out · other protocol', protocol: 'other', direction: 'outbound', targetSystem: lex.name(1), ootbTemplateHint: '',
  options: { ...empty, ...options }, members: [{ connectorNodeId: 'C1', label: lex.name(1) }], alternatives: false, noMatch: false, ...over,
});
const view = (steps: ConnectorStepView[], choices: ConnectorChoicesView['choices'] = {}): ConnectorChoicesView => ({ steps, choices, tampered: false, pending: false });
const io = (v: ConnectorChoicesView, over: Partial<ChoicesApi> = {}): ChoicesApi => ({
  get: vi.fn().mockResolvedValue(v), choose: vi.fn().mockResolvedValue(v), clear: vi.fn().mockResolvedValue(v), leaveRest: vi.fn().mockResolvedValue(v), ...over,
});

describe('Hide / Show of the card', () => {
  beforeEach(() => { try { window.localStorage.clear(); } catch { /* ignore */ } });
  afterEach(() => { vi.restoreAllMocks(); });
  const waitingView = () => view([stepWith({}, { noMatch: true })]);
  const doneView = () => view([stepWith({}, { noMatch: true })], { C1: { decision: 'agent', chosenAt: 'now' } });

  it('is open by default while a choice still waits, with a Hide button that folds the body', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(waitingView())} />);
    const hide = await screen.findByRole('button', { name: 'Hide' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    const body = document.getElementById(hide.getAttribute('aria-controls') ?? '');
    expect(body).not.toBeNull();
    expect(body).toBeVisible();
    await userEvent.click(hide);
    const show = screen.getByRole('button', { name: 'Show' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    expect(body).not.toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create a custom connector' })).toBeNull();
    expect(screen.getByText('0 of 1 recorded, 1 still waiting for you')).toBeInTheDocument();
    expect(window.localStorage.getItem('orkest.connectorPanel.demo')).toBe('hidden');
    await userEvent.click(show);
    expect(screen.getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('button', { name: 'Create a custom connector' })).toBeInTheDocument();
    expect(window.localStorage.getItem('orkest.connectorPanel.demo')).toBe('shown');
  });

  it('stays hidden after a reload, even while a choice waits, and per project', async () => {
    const first = render(<ConnectorChoicesPanel slug="demo" io={io(waitingView())} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    first.unmount();
    render(<ConnectorChoicesPanel slug="demo" io={io(waitingView())} />);
    expect(await screen.findByRole('button', { name: 'Show' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create a custom connector' })).toBeNull();
    render(<ConnectorChoicesPanel slug="other" io={io(waitingView())} />);
    expect(await screen.findByRole('button', { name: 'Hide' })).toBeInTheDocument();
  });

  it('also folds the recorded summary', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(doneView())} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    expect(screen.getByText('1 of 1 recorded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change my choices' })).toBeNull();
  });

  it('works with storage blocked: opens by default and still toggles', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<ConnectorChoicesPanel slug="demo" io={io(waitingView())} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    expect(screen.getByRole('button', { name: 'Show' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument();
  });
});

describe('the connector card of a step', () => {
  it('always shows the three providers, and says plainly which have no connector for the requirement', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(view([stepWith({}, { noMatch: true })]))} />);
    expect(await screen.findByText('No connector for this requirement in Orkest AI Studio.')).toBeInTheDocument();
    expect(screen.getByText('No connector for this requirement in your Camunda Hub catalog.')).toBeInTheDocument();
    expect(screen.getByText('No connector for this requirement on the Camunda Marketplace.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create a custom connector' })).toBeInTheDocument();
  });

  it('lists what each provider has, and offers a custom connector even then', async () => {
    const o = stepWith({
      orkest: [{ templateId: 'a.1', name: lex.name(2), version: 2, origin: 'local' }],
      hub: [{ templateId: 'b.1', name: lex.name(3), latestVersion: 1, inOrkest: false, orkestVersion: null }],
      builtin: [{ templateId: 'c.1', name: lex.name(4), version: 5, versions: [5] }],
      community: [{ templateId: 'd.1', name: lex.name(5), vendor: lex.name(6), url: 'https://marketplace.camunda.com/x', version: 1, hasTemplate: true }],
    });
    render(<ConnectorChoicesPanel slug="demo" io={io(view([o]))} />);
    const orkest = await screen.findByRole('combobox', { name: 'Orkest AI Studio: choose a connector' });
    expect(within(orkest).getByText(`${lex.name(2)} · v2`)).toBeInTheDocument();
    const hub = screen.getByRole('combobox', { name: 'Camunda Hub catalog: choose a connector' });
    expect(within(hub).getByRole('option', { name: /add it to Orkest first/ })).toBeDisabled();
    const market = screen.getByRole('combobox', { name: 'Camunda Marketplace: choose a connector' });
    expect(within(market).getAllByRole('option')).toHaveLength(3);
    expect(screen.queryByText(/No connector for this requirement/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Create a custom connector' })).toBeInTheDocument();
  });

  it('says which Camunda version the lists are for, and in plain words what is left out', async () => {
    const note = `Not offered, because they do not say which Camunda version they work with: ${lex.name(8)} (your Orkest library).`;
    render(<ConnectorChoicesPanel slug="demo" io={io({ ...view([stepWith({}, { noMatch: true })]), camunda: '8.9', notes: [note] })} />);
    expect(await screen.findByText('The lists show only connectors that work with Camunda 8.9, the version of this project.')).toBeInTheDocument();
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it('keeps a recorded choice that no longer fits open, says why, and changes nothing by itself', async () => {
    const problem = `${lex.name(2)} does not work with Camunda 8.9. Choose again.`;
    const api = io({ ...view([stepWith({})], { C1: { decision: 'user', source: 'orkest', templateId: 'a.1', templateVersion: 2, chosenAt: 'now' } }), camunda: '8.9', problems: { C1: problem } });
    render(<ConnectorChoicesPanel slug="demo" io={api} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(problem);
    expect(screen.getByText('1 of your choices no longer fits this project. Nothing was changed for you: choose again.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change my choices' })).toBeNull();
    expect(api.choose).not.toHaveBeenCalled();
    expect(api.clear).not.toHaveBeenCalled();
  });

  describe('for a Camunda 7 delegate (a migration)', () => {
    const delegate = (over: Partial<NonNullable<ConnectorStepView['delegate']>> = {}): ConnectorStepView['delegate'] => ({
      c7Class: 'a.Pay', class: 'needs-redesign', reasons: ['reads history from inside the delegate'], recommended: 'worker', recommendedWhy: 'the logic needs a redesign first', elements: ['el:p/Charge'], ...over,
    });

    it('shows what the delegate is and what is recommended, and asks in migration words', async () => {
      render(<ConnectorChoicesPanel slug="demo" io={io(view([stepWith({}, { delegate: delegate() })]))} />);
      expect(await screen.findByText('How should each Java delegate or connector task run on Camunda 8?')).toBeInTheDocument();
      expect(screen.getByText(/Needs redesign\./)).toBeInTheDocument();
      expect(screen.getByText('reads history from inside the delegate')).toBeInTheDocument();
      expect(screen.getByText(/Recommended: a job worker\./)).toBeInTheDocument();
      expect(screen.getByText(/Used by: p\/Charge/)).toBeInTheDocument();
    });

    it('records a job worker, a custom connector or the interim adapter without any template', async () => {
      const api = io(view([stepWith({}, { delegate: delegate({ class: 'clean' }) })]));
      render(<ConnectorChoicesPanel slug="demo" io={api} />);
      await userEvent.click(await screen.findByRole('button', { name: 'Use a job worker' }));
      await waitFor(() => expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'worker' }));
      await userEvent.click(screen.getByRole('button', { name: 'Build a custom connector for me' }));
      await waitFor(() => expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'custom' }));
      await userEvent.click(screen.getByRole('button', { name: 'Interim: Camunda 7 Adapter' }));
      await waitFor(() => expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'adapter' }));
      expect(screen.queryByRole('button', { name: 'Create a custom connector' })).toBeNull();
    });

    it('asks about a Camunda 7 connector task in plain words, recommended option first, without the adapter', async () => {
      const task = delegate({
        c7Class: 'el:P/Soap', class: 'clean', reasons: [], recommended: 'worker', recommendedWhy: 'has no ready-made SOAP connector', elements: ['P/Soap'],
        connectorTask: {
          connectorId: 'soap-http-connector', summary: "Task 'Look up address' calls a SOAP web service through Camunda 7's built-in connector.", recommended: 'worker',
          options: [{ id: 'worker', label: 'Write a job worker (recommended)', explanation: 'A small program you own makes the call.' }, { id: 'custom', label: 'Build a custom connector', explanation: 'Stays configuration.' }],
        },
      });
      const api = io(view([stepWith({}, { delegate: task })]));
      render(<ConnectorChoicesPanel slug="demo" io={api} />);
      expect(await screen.findByText(/Task 'Look up address' calls a SOAP web service/)).toBeInTheDocument();
      const worker = screen.getByText('Write a job worker (recommended).');
      const custom = screen.getByText('Build a custom connector.');
      expect(worker.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByText('Technical details')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Interim: Camunda 7 Adapter' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Use a job worker' }));
      await waitFor(() => expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'worker' }));
    });

    it('folds into a short summary once every delegate is decided, and opens again to change one', async () => {
      const chosen = view([stepWith({}, { delegate: delegate({ class: 'clean' }) })], { C1: { decision: 'worker', chosenAt: 'now' } });
      render(<ConnectorChoicesPanel slug="demo" io={io(chosen)} />);
      expect(await screen.findByText('Your delegate and connector task decisions are recorded')).toBeInTheDocument();
      expect(screen.getByText(/A job worker with your own logic/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Use a job worker' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Change my choices' }));
      expect(await screen.findByRole('button', { name: 'Use a job worker' })).toBeInTheDocument();
    });

    it('stays open while any delegate still needs an answer', async () => {
      const two = [stepWith({}, { delegate: delegate({ class: 'clean' }) }), stepWith({}, { connectorNodeId: 'C2', delegate: delegate({ class: 'clean' }) })];
      render(<ConnectorChoicesPanel slug="demo" io={io(view(two, { C1: { decision: 'worker', chosenAt: 'now' } }))} />);
      expect(await screen.findByText('How should each Java delegate or connector task run on Camunda 8?')).toBeInTheDocument();
      expect(screen.queryByText('Your delegate and connector task decisions are recorded')).toBeNull();
    });

    it('says in words what was chosen', async () => {
      const chosen = view([stepWith({}, { delegate: delegate({ class: 'clean' }) })], { C1: { decision: 'adapter', chosenAt: 'now' } });
      render(<ConnectorChoicesPanel slug="demo" io={io(chosen)} />);
      expect(await screen.findByText(/Interim: Camunda 7 Adapter \(time-boxed, reported as partial\)/)).toBeInTheDocument();
      expect(screen.getByText('Your delegate and connector task decisions are recorded')).toBeInTheDocument();
    });
  });

  it('records the pick with the provider it came from', async () => {
    const o = stepWith({ community: [{ templateId: 'd.1', name: lex.name(5), vendor: null, url: 'https://marketplace.camunda.com/x', version: 1, hasTemplate: true }] });
    const api = io(view([o]));
    render(<ConnectorChoicesPanel slug="demo" io={api} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Camunda Marketplace: choose a connector' }), 'community:d.1');
    await waitFor(() => expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'user', source: 'community', templateId: 'd.1' }));
  });
});

describe('inside the connectors drawer (embedded)', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const waiting = () => view([stepWith({}, { noMatch: true })]);

  it('says it is loading until the catalog arrives, then shows the card with no Hide button', async () => {
    let arrive: (v: ConnectorChoicesView) => void = () => undefined;
    const slow = io(waiting(), { get: vi.fn().mockReturnValue(new Promise<ConnectorChoicesView>((r) => { arrive = r; })) });
    render(<ConnectorChoicesPanel slug="demo" io={slow} embedded />);
    const loading = await screen.findByRole('status');
    expect(loading).toHaveTextContent('Loading connectors…');
    expect(loading).toHaveAttribute('aria-busy', 'true');
    arrive(waiting());
    expect(await screen.findByRole('button', { name: 'Leave the rest to the agent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading connectors/)).toBeNull();
  });

  it('shows nothing, not a loading line, once it is known there are no connector steps', async () => {
    const { container } = render(<ConnectorChoicesPanel slug="demo" io={io(view([]))} embedded />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('keeps the person\'s choice when a read that began earlier answers late', async () => {
    let late: (v: ConnectorChoicesView) => void = () => undefined;
    const before = waiting();
    const after = view([stepWith({}, { noMatch: true })], { C1: { decision: 'agent', chosenAt: 'now' } });
    const get = vi.fn().mockResolvedValueOnce(before).mockReturnValueOnce(new Promise<ConnectorChoicesView>((r) => { late = r; }));
    const panel = io(before, { get, leaveRest: vi.fn().mockResolvedValue(after) });
    const { rerender } = render(<ConnectorChoicesPanel slug="demo" io={panel} embedded refreshKey={1} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Leave the rest to the agent' }));
    rerender(<ConnectorChoicesPanel slug="demo" io={panel} embedded refreshKey={2} />);
    await waitFor(() => expect(panel.leaveRest).toHaveBeenCalledTimes(1));
    await screen.findByText(/Your connector choices are recorded|recorded/);
    late(before); // the read that started before the click answers with the old state
    await Promise.resolve();
    expect(screen.queryByRole('button', { name: 'Leave the rest to the agent' })).not.toBeInTheDocument();
  });
});

describe('a project that does not use Camunda 8 connectors', () => {
  const profile = {
    family: 'camunda7', ownOptions: true, heading: 'Which connector or code should each of these steps use?', headingDone: 'Your connector and code choices',
    scopeNote: 'These are the Camunda 7 options only.', optionsHeading: 'Camunda 7 options', agentDecideNote: 'The agent picks the best of the Camunda 7 options above for this step.',
    sources: { orkest: false, hub: false, marketplace: false }, customConnector: false,
  };
  const engineOptions = [
    { id: 'delegate', label: 'JavaDelegate (Spring bean)', explanation: 'Runs inside the engine.', requirements: [], badge: 'Code, runs inside the engine', recommended: false },
    { id: 'c7-mail', label: 'Mail connector (community extension)', explanation: 'Sends mail.', requirements: ['Camunda 7.20 or later', 'Java 17 or later'], badge: 'Community extension · Java 17+', recommended: true },
  ];
  const c7 = (choices: ConnectorChoicesView['choices'] = {}): ConnectorChoicesView => ({ ...view([stepWith({}, { engineOptions, ootbTemplateHint: '' })], choices), profile });

  it('shows one dropdown "Connector required" whose first entry leaves the choice to the agent, and none of the Camunda 8 lists', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(c7())} />);
    expect(await screen.findByRole('heading', { name: 'Which connector or code should each of these steps use?' })).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Connector required' });
    expect(screen.queryByRole('radio')).toBeNull();
    const labels = within(select).getAllByRole('option').map((o) => o.textContent);
    expect(labels[0]).toBe('Select the connector (the agent chooses)');
    expect(labels).toContain('JavaDelegate (Spring bean)');
    expect(labels).toContain('Mail connector (community extension) (suggested for this step)');
    expect(select).toHaveValue('agent');
    for (const gone of [/Camunda Hub catalog/, /Camunda Marketplace/, /Orkest AI Studio/, /Create a custom connector/, /looks like/, /Camunda 7 had no connectors/]) expect(screen.queryByText(gone)).toBeNull();
    expect(screen.getByText('The agent picks the best of the Camunda 7 options above for this step.')).toBeInTheDocument();
  });

  it('shows what the chosen option is and needs under the dropdown', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(c7({ C1: { decision: 'user', source: 'engine', templateId: 'c7-mail', chosenAt: 'now' } }))} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change my choices' }));
    expect(screen.getByRole('combobox', { name: 'Connector required' })).toHaveValue('engine:c7-mail');
    expect(screen.getByText(/Community extension/)).toBeInTheDocument();
    expect(screen.getByText('Needs: Camunda 7.20 or later; Java 17 or later.')).toBeInTheDocument();
  });

  it('records a picked option as an engine pick, and "Let the agent decide" as an agent pick', async () => {
    const api = io(c7());
    render(<ConnectorChoicesPanel slug="demo" io={api} />);
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Connector required' }), 'engine:delegate');
    expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'user', source: 'engine', templateId: 'delegate' });
    await userEvent.click(screen.getByRole('button', { name: 'Let the agent decide' }));
    expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'agent' });
  });

  it('says in words what was chosen', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(c7({ C1: { decision: 'user', source: 'engine', templateId: 'delegate', chosenAt: 'now' } }))} embedded />);
    expect(await screen.findByText('Your connector and code choices are recorded')).toBeInTheDocument();
    expect(screen.getByText(/JavaDelegate \(Spring bean\)/)).toBeInTheDocument();
  });
});

describe('option groups of several steps', () => {
  const profile = { family: 'camunda7', ownOptions: true, heading: 'h', headingDone: 'd', scopeNote: '', optionsHeading: 'Camunda 7 options', agentDecideNote: 'n', sources: { orkest: false, hub: false, marketplace: false }, customConnector: false };
  const opt = [{ id: 'delegate', label: 'JavaDelegate (Spring bean)', explanation: 'Your own Java code does the work.', details: 'Runs inside the engine transaction.', requirements: [], badge: 'Code', recommended: false }];

  it('gives each step its own dropdown, and keeps technical words behind a closed Technical details', async () => {
    const steps = [stepWith({}, { connectorNodeId: 'C1', title: 'Credit bureau', engineOptions: opt }), stepWith({}, { connectorNodeId: 'C2', title: 'Ledger', engineOptions: opt })];
    const choices = { C1: { decision: 'user' as const, source: 'engine' as const, templateId: 'delegate', chosenAt: 'now' } };
    render(<ConnectorChoicesPanel slug="demo" io={io({ ...view(steps, choices), profile })} />);
    expect(await screen.findAllByRole('combobox', { name: 'Connector required' })).toHaveLength(2);
    expect(screen.getByText(/Camunda 7 options for Credit bureau/)).toBeInTheDocument();
    expect(screen.getByText(/Camunda 7 options for Ledger/)).toBeInTheDocument();
    const details = screen.getAllByText('Technical details')[0].closest('details');
    expect(details).not.toHaveAttribute('open');
  });
});

describe('a migration', () => {
  it('does not say Camunda 7 had no connectors', async () => {
    const step = stepWith({}, { delegate: { c7Class: 'a.B', class: 'clean', reasons: [], recommended: 'worker', recommendedWhy: 'x', elements: [] } });
    render(<ConnectorChoicesPanel slug="demo" io={io(view([step]))} />);
    expect(await screen.findByText(/Each delegate can become a job worker, a ready-made Camunda 8 connector or a custom connector/)).toBeInTheDocument();
    expect(screen.queryByText(/had no connectors/)).toBeNull();
  });
});


describe('"Do not build this step"', () => {
  const canSkip = { family: 'camunda8', ownOptions: false, heading: 'h', headingDone: 'd', scopeNote: '', optionsHeading: '', agentDecideNote: '', sources: { orkest: true, hub: true, marketplace: true }, customConnector: true, canSkip: true };
  const open = (choices: ConnectorChoicesView['choices'] = {}) => ({ ...view([stepWith({}, { noMatch: true })], choices), profile: canSkip });

  it("is a button on the step, recorded as the person's own click", async () => {
    const api = io(open());
    render(<ConnectorChoicesPanel slug="demo" io={api} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Do not build this step' }));
    expect(api.choose).toHaveBeenCalledWith('demo', 'C1', { decision: 'skip' });
  });

  it('is said in plain words once chosen, and can be cleared', async () => {
    const api = io(open({ C1: { decision: 'skip', chosenAt: 'now' } }));
    render(<ConnectorChoicesPanel slug="demo" io={api} />);
    expect(await screen.findByText(/Not built, as you chose/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change my choices' }));
    expect(screen.queryByRole('button', { name: 'Do not build this step' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(api.clear).toHaveBeenCalledWith('demo', 'C1');
  });

  it('is not offered where the build needs every step, or for code a migration already has', async () => {
    const first = render(<ConnectorChoicesPanel slug="demo" io={io({ ...open(), profile: { ...canSkip, canSkip: false } })} />);
    await screen.findByRole('button', { name: 'Leave the rest to the agent' });
    expect(screen.queryByRole('button', { name: 'Do not build this step' })).toBeNull();
    first.unmount();
    const delegate = stepWith({}, { delegate: { c7Class: 'a.B', class: 'clean', reasons: [], recommended: 'worker', recommendedWhy: 'x', elements: [] } });
    render(<ConnectorChoicesPanel slug="demo" io={io({ ...view([delegate]), profile: canSkip })} />);
    await screen.findByRole('button', { name: 'Use a job worker' });
    expect(screen.queryByRole('button', { name: 'Do not build this step' })).toBeNull();
  });
});

describe('a choices file that was changed outside Studio', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const changed = () => ({ ...view([stepWith({}, { noMatch: true })]), tampered: true });

  it('says so plainly, and keeps saying so after the first new choice', async () => {
    const fresh = view([stepWith({}, { noMatch: true })]);
    render(<ConnectorChoicesPanel slug="demo" io={io(changed(), { leaveRest: vi.fn().mockResolvedValue(fresh) })} />);
    const notice = 'The saved connector choices were changed outside Studio, so they were ignored. Please choose again.';
    expect((await screen.findByRole('alert')).textContent).toContain(notice);
    await userEvent.click(screen.getByRole('button', { name: 'Leave the rest to the agent' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(notice));
  });

  it('shows no notice when nothing was changed', async () => {
    render(<ConnectorChoicesPanel slug="demo" io={io(view([stepWith({}, { noMatch: true })]))} />);
    await screen.findByRole('button', { name: 'Leave the rest to the agent' });
    expect(screen.queryByText(/changed outside Studio/)).toBeNull();
  });
});

describe('Pega connector mapping display', () => {
  it('shows the 1:1 applied badge in summary and rule/unresolved details when reopened', async () => {
    const step = stepWith(
      { builtin: [{ templateId: 'io.camunda.connectors.HttpJson.v2', name: 'REST Outbound Connector', version: 13, versions: [13] }] },
      {
        pegaMapping: {
          pegaName: 'FETCHEMPLOYEEDETAILS',
          pegaClass: 'RULE-CONNECT-REST',
          match: 'one_to_one',
          targetName: 'REST',
          targetId: 'io.camunda.connectors.HttpJson.v2',
          autoApplied: true,
          unresolved: ['auth profile missing'],
          notes: ['Provide pyLabel before task'],
        },
      },
    );
    render(
      <ConnectorChoicesPanel
        slug="demo"
        io={io(view([step], { C1: { decision: 'user', source: 'builtin', templateId: 'io.camunda.connectors.HttpJson.v2', templateVersion: 13, chosenAt: 'now' } }))}
      />,
    );
    expect(await screen.findByText(/1:1 Pega mapping/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change my choices' }));
    expect(await screen.findByText('1:1 Pega mapping (applied)')).toBeInTheDocument();
    expect(screen.getByText(/FETCHEMPLOYEEDETAILS · RULE-CONNECT-REST/)).toBeInTheDocument();
    expect(screen.getByText('Pega mapping details (1 to configure)')).toBeInTheDocument();
    expect(screen.getByText('auth profile missing')).toBeInTheDocument();
  });
});
