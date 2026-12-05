import path from 'node:path';
import type { Router } from 'express';
import type { ConnectorChoiceView, ConnectorChoicesView, ConnectorFamily, ConnectorStepView } from '../../shared/types.js';
import type { ConnectorChoices, ConnectorStep, StoredChoice } from './connector-choices.js';
import { belongs, engineOptionsFor, nodeTypesFor, profileFor, resolveEnginePick } from './connector-profile.js';
import { bestMember, Corpus, groupView, type Doc } from './connector-relevance.js';
import { leftOutNotes, type Candidates } from './template-library.js';
import { CAMUNDA8_PROFILE, isCamunda8Profile } from './engines.js';
import { HttpError } from './errors.js';
import {
  ensureMappedOption,
  loadPegaConnectorMappings,
  matchPegaMapping,
  promoteMappedEngineOption,
  seedPegaConnectorChoices,
  toPegaMappingView,
} from './pega-connector-mapping.js';

export interface ChoiceRouteDeps {
  choices: ConnectorChoices;
  projectsDir: string;
  exists: (slug: string) => boolean;
  /** What the person may choose from for this project (the Camunda version is the project's own). */
  options: (slug: string) => Candidates;
  /** Every connector on offer as the text it says about itself, from which the ones that fit a step are worked out. */
  docs: (slug: string) => Doc[];
  /** Which set of options this project's choices offer (from its engine); Camunda 8 when absent. */
  family?: (slug: string) => ConnectorFamily;
  /** The version chosen for the project, so an option that needs a newer one can say so; null when none is chosen. */
  version?: (slug: string) => string | null;
  /** Whether the built-in connectors' template files are still being read. */
  pending?: (slug: string) => boolean;
  /** Why a connector asked for directly does not fit the project's Camunda version, in plain words; null when that is not the reason. */
  refusal?: (slug: string, source: unknown, templateId: unknown) => string | null;
  /** Why a recorded pick no longer fits the project, in plain words; null while it does. */
  problem?: (slug: string, choice: StoredChoice) => string | null;
  /** Keeps a Camunda Marketplace listing's template in Orkest's library (so it can be used) and says which version is there. */
  importCommunity?: (templateId: string) => { version: number };
  /** Brings the Marketplace and Hub lists up to date when they are missing or old, so the person is offered what exists. Never throws; absent in tests. */
  refresh?: (slug: string) => Promise<void>;
}

/** The pick the person made, checked against what can really be used, with the version taken from Studio's own data and never from the request. */
function resolvePick(body: Record<string, unknown>, options: Candidates, why: (source: unknown, templateId: unknown) => string | null): Omit<StoredChoice, 'chosenAt'> {
  if (body.decision === 'agent') return { decision: 'agent' };
  // A migration's delegate may stay a job worker, or get a custom connector built for it: neither needs a template.
  if (body.decision === 'worker') return { decision: 'worker' };
  if (body.decision === 'custom') return { decision: 'custom' };
  // Interim bridge only: the Camunda 7 Adapter runs the old delegate behind one generic worker. Recorded as Partial in the report.
  if (body.decision === 'adapter') return { decision: 'adapter' };
  if (body.decision !== 'user') throw new HttpError('Choose a connector, a job worker, or leave it to the agent.', 400);
  if (body.source === 'engine') throw new HttpError('That option does not belong to this project: it is not a Camunda 8 connector.', 409);
  const { templateId, source } = body;
  if (typeof templateId !== 'string') throw new HttpError('Say which connector to use.', 400);
  if (source === 'orkest') {
    const held = options.orkest.find((o) => o.templateId === templateId);
    if (!held) throw new HttpError(why(source, templateId) ?? 'Orkest does not hold that template.', 409);
    return { decision: 'user', templateId, templateVersion: held.version, source };
  }
  if (source === 'hub') {
    const asset = options.hub.find((h) => h.templateId === templateId);
    if (!asset) throw new HttpError(why(source, templateId) ?? 'Your Camunda Hub catalog (as last read) does not list that template.', 409);
    if (!asset.inOrkest || asset.orkestVersion === null) throw new HttpError('Add this template to Orkest first (Settings > Connectors), then choose it.', 409);
    return { decision: 'user', templateId, templateVersion: asset.orkestVersion, source };
  }
  if (source === 'builtin') {
    const built = options.builtin.find((b) => b.templateId === templateId);
    if (!built) throw new HttpError('That is not one of the built-in connectors that work with this project\'s Camunda version.', 409);
    const asked = body.templateVersion;
    if (asked !== undefined && !(typeof asked === 'number' && built.versions.includes(asked))) throw new HttpError('That version of the connector does not work with this project\'s Camunda version.', 409);
    const version = typeof asked === 'number' ? asked : built.version;
    return { decision: 'user', templateId, templateVersion: version, source };
  }
  throw new HttpError('Say where the connector comes from.', 400);
}

/**
 * The person's connector choices, per project. Only these routes write the choices file (see connector-choices.ts), and only on the person's request.
 * Connector steps that are alternatives for one decision step are one choice: the pick is recorded for the alternative it fits and the others are recorded
 * as skipped, so nothing is bound for them.
 */
export function registerChoiceRoutes(api: Router, deps: ChoiceRouteDeps): void {
  const familyOf = (slug: string): ConnectorFamily => deps.family?.(slug) ?? CAMUNDA8_PROFILE;
  const dirOf = (slug: string): string => {
    if (!deps.exists(slug)) throw new HttpError('There is no such project.', 404);
    return path.join(deps.projectsDir, slug);
  };

  /** The cards: each a single connector step, or alternatives for one decision step, in the order of their first step. */
  const unitsOf = (slug: string): ConnectorStep[][] =>
    deps.choices.units(dirOf(slug), slug, nodeTypesFor(familyOf(slug)), isCamunda8Profile(familyOf(slug)));
  const unitOf = (slug: string, nodeId: string): ConnectorStep[] => {
    const unit = unitsOf(slug).find((u) => u.some((m) => m.connectorNodeId === nodeId));
    if (!unit) throw new HttpError('That is not a connector step of this project.', 404);
    return unit;
  };

  /** What the person sees for a card: the pick, "left to the agent" or "do not build" recorded for it; nothing until the whole card is decided. */
  const effective = (unit: ConnectorStep[], recorded: Record<string, StoredChoice>, family: ConnectorFamily): ConnectorChoiceView | undefined => {
    // A choice that does not belong to this kind of project (a Camunda 8 template on a Camunda 7 project) is not shown as chosen: the person chooses again.
    const entries = unit.map((m) => (recorded[m.connectorNodeId] && belongs(recorded[m.connectorNodeId], family) ? recorded[m.connectorNodeId] : undefined));
    // A skip that names an alternative is only what is left of another pick; one that names none is the person's "do not build this step".
    const whole = entries.every((e) => e?.decision === 'agent') || entries.every((e) => e?.decision === 'skip' && !e.alternativeTo);
    return entries.find((e) => e?.decision === 'user' || e?.decision === 'worker' || e?.decision === 'custom' || e?.decision === 'adapter') ?? (whole ? entries[0] : undefined);
  };

  const stripInternal = (step: ConnectorStepView): ConnectorStepView => {
    if (!('sourceFragments' in step)) return step;
    const clean = { ...(step as ConnectorStepView & { sourceFragments?: unknown }) };
    delete clean.sourceFragments;
    return clean;
  };

  const viewOf = (slug: string): ConnectorChoicesView => {
    const dir = dirOf(slug);
    const read = deps.choices.read(dir, slug);
    const family = familyOf(slug);
    const version = deps.version?.(slug) ?? null;
    const units = unitsOf(slug);
    const choices: Record<string, ConnectorChoiceView> = {};
    for (const u of units) {
      const e = effective(u, read?.choices ?? {}, family);
      if (e) choices[u[0].connectorNodeId] = e;
    }
    const tampered = read === null && deps.choices.exists(dir, slug);
    const pegaItems = loadPegaConnectorMappings(dir, family, version);
    if (!isCamunda8Profile(family)) {
      // Another kind of project: only its own options. The Camunda 8 lists are never read, and the graph's Camunda 8 template hint is ignored.
      const steps = units.map(([step]): ConnectorStepView => {
        let engineOptions = engineOptionsFor(family, step, version);
        const matched = pegaItems.length > 0 ? matchPegaMapping(step, pegaItems) : null;
        if (matched) engineOptions = promoteMappedEngineOption(engineOptions, matched);
        return stripInternal({
          ...step, ootbTemplateHint: '', delegate: undefined, title: step.targetSystem.trim() || step.connectorNodeId,
          subtitle: `${step.direction === 'inbound' ? 'Receives data' : 'Sends data out'}${step.protocol.trim() === '' ? '' : ` · ${step.protocol.trim().toLowerCase() === 'other' ? 'other protocol' : step.protocol.length <= 5 ? step.protocol.toUpperCase() : step.protocol}`}`,
          options: { orkest: [], hub: [], builtin: [], community: [] }, members: [{ connectorNodeId: step.connectorNodeId, label: step.targetSystem }], alternatives: false, noMatch: false,
          engineOptions,
          ...(matched ? { pegaMapping: toPegaMappingView(matched, choices[step.connectorNodeId], family) } : {}),
        });
      });
      return { steps, choices, tampered, pending: false, profile: profileFor(family) };
    }
    const all = deps.options(slug);
    const corpus = new Corpus(deps.docs(slug));
    // A recorded pick that no longer fits is reported beside its step; the record stays as the person made it.
    const problems = Object.fromEntries(Object.entries(choices).flatMap(([id, c]) => {
      const said = deps.problem?.(slug, c as StoredChoice);
      return said ? [[id, said]] : [];
    }));
    const steps = units.map((u) => {
      const view = stripInternal(groupView(u, all, corpus));
      if (pegaItems.length > 0) {
        const matched = u.map((m) => matchPegaMapping(m, pegaItems)).find(Boolean) ?? null;
        if (matched) {
          ensureMappedOption(view, matched, all);
          view.pegaMapping = toPegaMappingView(matched, choices[u[0].connectorNodeId], family);
        }
      }
      return view;
    });
    return { steps, choices, tampered, pending: deps.pending?.(slug) ?? false, profile: profileFor(family), camunda: all.camunda, notes: units.length > 0 ? leftOutNotes(all) : [], problems };
  };

  // The lists are brought up to date first (at most a few seconds: a slow or failing source never holds the person back).
  api.get('/projects/:slug/connector-choices', async (req, res) => {
    const slug = req.params.slug;
    const dir = dirOf(slug);
    const family = familyOf(slug);
    // Only a Camunda 8 project reads the Hub and Marketplace lists; any other kind answers at once.
    if (deps.refresh && isCamunda8Profile(family)) await Promise.race([deps.refresh(slug).catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 8000).unref())]);
    seedPegaConnectorChoices({
      choices: deps.choices,
      projectDir: dir,
      slug,
      family,
      version: deps.version?.(slug) ?? null,
      units: unitsOf(slug),
      candidates: isCamunda8Profile(family) ? deps.options(slug) : null,
    });
    res.json(viewOf(slug));
  });

  api.put('/projects/:slug/connector-choices/:nodeId', (req, res) => {
    const { slug, nodeId } = req.params;
    const unit = unitOf(slug, nodeId);
    const family = familyOf(slug);
    if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) throw new HttpError('Send your choice as an object, for example {"decision":"agent"}.', 400);
    let body = req.body as Record<string, unknown>;
    // "Do not build this step": only this route records it, on the person's click. Nothing the request adds is kept.
    if (body.decision === 'skip') {
      if (!profileFor(family).canSkip) throw new HttpError('This kind of project needs every step to be built. Choose how, or leave it to the agent.', 409);
      if (unit.some((m) => m.delegate)) throw new HttpError('This step runs code your application already has, so it cannot be left out here. Choose how it should run.', 409);
      for (const m of unit) deps.choices.set(dirOf(slug), slug, m.connectorNodeId, { decision: 'skip' });
      res.json(viewOf(slug));
      return;
    }
    if (!isCamunda8Profile(family)) {
      // The set of this project's own options only: a Camunda 8 template, a job worker, a custom connector or the Camunda 7 Adapter is refused.
      const pick = resolveEnginePick(body, family, unit[0], deps.version?.(slug) ?? null);
      deps.choices.set(dirOf(slug), slug, unit[0].connectorNodeId, pick);
      res.json(viewOf(slug));
      return;
    }
    // A connector from Camunda Marketplace is first kept in Orkest's library; from then on it is an Orkest template like any other.
    if (body.decision === 'user' && body.source === 'community') {
      const id = body.templateId;
      const listed = typeof id === 'string' ? deps.options(slug).community.find((c) => c.templateId === id && c.hasTemplate) : undefined;
      if (!listed || !deps.importCommunity) throw new HttpError(deps.refusal?.(slug, 'community', id) ?? 'That Marketplace listing has no ready template to use. Open its page, or create a custom connector.', 409);
      deps.importCommunity(listed.templateId);
      body = { decision: 'user', source: 'orkest', templateId: listed.templateId };
    }
    // The Camunda 7 Adapter runs delegate code; a connector task has none, so it is not an answer for one.
    if (body.decision === 'adapter' && unit.some((m) => m.delegate?.connectorTask)) throw new HttpError('The Camunda 7 Adapter runs Java code. This task uses a connector: choose a Camunda 8 connector, a job worker or a custom connector.', 400);
    const all = deps.options(slug);
    const pick = resolvePick(body, all, (source, templateId) => deps.refusal?.(slug, source, templateId) ?? null);
    const dir = dirOf(slug);
    if (pick.decision === 'agent' || pick.decision === 'worker' || pick.decision === 'custom' || pick.decision === 'adapter') {
      for (const m of unit) deps.choices.set(dir, slug, m.connectorNodeId, pick);
    } else {
      const chosen = bestMember(unit, { templateId: pick.templateId as string }, all, new Corpus(deps.docs(slug)));
      for (const m of unit) {
        if (m === chosen) deps.choices.set(dir, slug, m.connectorNodeId, pick);
        else deps.choices.set(dir, slug, m.connectorNodeId, { decision: 'skip', alternativeTo: chosen.connectorNodeId });
      }
    }
    res.json(viewOf(slug));
  });

  api.delete('/projects/:slug/connector-choices/:nodeId', (req, res) => {
    const { slug, nodeId } = req.params;
    for (const m of unitOf(slug, nodeId)) deps.choices.set(dirOf(slug), slug, m.connectorNodeId, null);
    res.json(viewOf(slug));
  });

  // "Let the agent decide the rest with best practices": every card without a choice is recorded as left to the agent.
  api.post('/projects/:slug/connector-choices/leave-rest-to-agent', (req, res) => {
    const slug = req.params.slug;
    const dir = dirOf(slug);
    const read = deps.choices.read(dir, slug);
    const family = familyOf(slug);
    const agent = isCamunda8Profile(family) ? { decision: 'agent' as const } : null;
    for (const unit of unitsOf(slug)) {
      if (effective(unit, read?.choices ?? {}, family)) continue;
      for (const m of unit) deps.choices.set(dir, slug, m.connectorNodeId, agent ?? resolveEnginePick({ decision: 'agent' }, family, m, null));
    }
    res.json(viewOf(slug));
  });
}
