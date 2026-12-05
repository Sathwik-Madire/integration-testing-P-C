import { implementationBadgeVocabulary } from './connector-profile.js';
import type { Router } from 'express';
import type { CatalogAsset, CatalogResult, MarketplaceIndex, MarketplaceList, PublishPlan, TemplateDetail, TemplateSummary } from '../../shared/types.js';
import { buildCatalogExport, type CatalogExport, type ExportItem } from './catalog-export.js';
import type { PublishFile } from './camunda-hub.js';
import { HttpError } from './errors.js';
import { CAMUNDA_ENGINE } from './settings.js';
import { agentGrantOf } from './auth/rules.js';
import { versionsFor } from './engines.js';
import { declaredRange, fitOf, nameFromId, newestFor } from './marketplace.js';
import { misfit, validateTemplate, type TemplateLibrary } from './template-library.js';

/** What the routes need from Camunda Hub; the real calls unless a test supplies its own. */
export interface HubActions {
  pull(assetKey: string): Promise<{ template: unknown; asset: CatalogAsset }>;
  publish(files: PublishFile[]): Promise<void>;
}

/** What the routes need from Camunda's Marketplace; the real calls unless a test supplies its own. */
export interface MarketplaceActions {
  index(): Promise<MarketplaceIndex>;
  file(ref: string): Promise<unknown>;
}

/** The Camunda 8 version a request names, or null when it names none; a version the table does not list is refused. */
const askedCamunda = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  const known = versionsFor(CAMUNDA_ENGINE);
  if (typeof value !== 'string' || !known.includes(value)) throw new HttpError(`Choose one of the Camunda versions in the list: ${known.join(', ')}.`, 400);
  return value;
};

/** Refuses a template that declares it is for other versions than the one asked for. One that declares nothing passes only where `unknown` is allowed. */
const requireFit = (template: unknown, camunda: string | null, unknown: 'allow' | 'refuse' = 'refuse'): void => {
  if (camunda === null) return;
  const fit = fitOf(declaredRange(template), camunda);
  if (fit === 'fits' || (fit === 'unknown' && unknown === 'allow')) return;
  const name = (template as { name?: unknown } | null)?.name;
  throw new HttpError(misfit(typeof name === 'string' ? name : 'This template', fit, camunda), 409);
};

const text = (v: unknown, what: string, max: number): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new HttpError(`${what} must be text of at most ${max} characters.`, 400);
  return v;
};

function bodyOf(raw: unknown): { template: unknown; readme?: string; category?: string | null; tags?: string[] } {
  if (!raw || typeof raw !== 'object') throw new HttpError('Send the template as JSON.', 400);
  const b = raw as Record<string, unknown>;
  const tags = b.tags;
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || tags.some((t) => typeof t !== 'string' || t.length > 60))) {
    throw new HttpError('Tags must be a list of at most 20 short texts.', 400);
  }
  return {
    template: b.template, readme: text(b.readme, 'The README', 100 * 1024),
    category: b.category === null ? null : text(b.category, 'The category', 80), tags: tags as string[] | undefined,
  };
}

/**
 * Studio's own connector templates: list, read, create, change, restore an earlier state, remove, pull a newer version from Camunda Hub
 * and publish one to it. Nothing reaches Hub except pull and publish, and publish only with `confirm: true` in the request.
 */
interface ConnectorRouteDeps {
  library: TemplateLibrary;
  hub: HubActions;
  marketplace: MarketplaceActions;
  /** The Camunda version the person chose in Settings, used when a request names none; null while none is chosen (nothing is assumed). */
  camunda: () => string | null;
  /** Reads the Hub catalog; used by the agent's read-only catalog route. */
  loadCatalog: () => Promise<CatalogResult>;
  /** The Camunda 8 version of a project, which the agent's two Hub calls are held to; null when it has none. */
  projectCamunda?: (slug: string) => string | null;
  /** Brings a project's copy of the templates up to date; absent in tests that do not need it. */
  syncProject?: (slug: string) => void;
  projectExists?: (slug: string) => boolean;
  now?: () => number;
}

export function registerConnectorRoutes(api: Router, deps: ConnectorRouteDeps): void {
  const { library, hub, marketplace } = deps;
  const now = deps.now ?? Date.now;

  /**
   * Reads a catalog asset's newest version from Hub and keeps it as Studio's copy; a copy already held is backed up first. With a Camunda version, a
   * template that is for other versions is not kept (and, for a project, neither is one that does not say).
   */
  async function pullIntoLibrary(assetKey: string, camunda: string | null = null, unknown: 'allow' | 'refuse' = 'allow') {
    const { template, asset } = await hub.pull(assetKey);
    requireFit(template, camunda, unknown);
    const id = (template as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id !== asset.resourceId) throw new HttpError('The file Hub holds is not this asset\'s template, so Studio did not keep it.', 409);
    const input = { template, category: asset.category, tags: asset.tags, source: 'hub' as const, assetKey: asset.assetKey };
    const held = typeof id === 'string' ? library.versionOf(id) : null;
    return library.save(input, held === null ? 'create' : 'pull');
  }

  api.get('/connectors/templates', (req, res) => void res.json(library.list(askedCamunda(req.query.camunda)) satisfies TemplateSummary[]));

  const sendZip = (res: import('express').Response, made: CatalogExport) => {
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${made.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(made.zip);
  };

  // The export for GitHub, one template per ZIP: the template, its README, the two workflow files and a guide. Of a template Studio holds ...
  api.get('/connectors/templates/:id/export.zip', async (req, res) => {
    const t = library.get(req.params.id);
    requireFit(t.template, askedCamunda(req.query.camunda));
    sendZip(res, await buildCatalogExport({ id: t.id, template: t.template, readme: t.readme, category: t.category, tags: t.tags }));
  });

  // ... or of what is in the editor now, saved or not. Nothing is stored; the template is checked like any other before a file is made from it.
  api.post('/connectors/templates/export.zip', async (req, res) => {
    const b = bodyOf(req.body);
    const valid = validateTemplate(b.template);
    if (!valid.ok) throw new HttpError(valid.errors.join(' '), 400);
    requireFit(valid.template, askedCamunda(req.query.camunda));
    const item: ExportItem = {
      id: valid.template.id, template: valid.template, category: b.category ?? null, tags: b.tags ?? [],
      readme: b.readme ?? `# ${valid.template.name}\n\n${typeof valid.template.description === 'string' ? valid.template.description : ''}\n`,
    };
    sendZip(res, await buildCatalogExport(item));
  });

  api.get('/connectors/templates/:id', (req, res) => void res.json(library.get(req.params.id) satisfies TemplateDetail));

  api.post('/connectors/templates', (req, res) => {
    const b = bodyOf(req.body);
    res.json(library.save({ ...b, source: 'local' }, 'create'));
  });

  api.put('/connectors/templates/:id', (req, res) => {
    const b = bodyOf(req.body);
    const id = (b.template as { id?: unknown } | null)?.id;
    if (id !== req.params.id) throw new HttpError('The id of a template cannot be changed. Create a new template to use another id.', 400);
    res.json(library.save({ ...b, source: 'local' }, 'modify'));
  });

  api.post('/connectors/templates/:id/restore', (req, res) => {
    if (typeof req.body?.file !== 'string') throw new HttpError('Say which backup to restore.', 400);
    res.json(library.restore(req.params.id, req.body.file));
  });

  api.delete('/connectors/templates/:id', (req, res) => {
    library.remove(req.params.id);
    res.json({ removed: req.params.id });
  });

  // Pull: reads the newest version from Hub and keeps it as Studio's copy. A copy Studio already has is backed up first.
  api.post('/connectors/templates/pull', async (req, res) => {
    const assetKey = req.body?.assetKey;
    if (typeof assetKey !== 'string') throw new HttpError('Say which catalog asset to pull.', 400);
    res.json(await pullIntoLibrary(assetKey, askedCamunda(req.body?.camunda)));
  });

  // ---- Camunda's Marketplace: the index of its built-in connectors, and adding one of them to Studio's library
  const listFor = (index: MarketplaceIndex, camunda: string | null): MarketplaceList => {
    // Only connectors with a version that works with it are listed; with no version chosen none is, so versions are never shown mixed.
    const items = camunda === null ? [] : index.connectors.flatMap((c) => {
      const v = newestFor(c, camunda);
      return v ? [{ templateId: c.templateId, name: nameFromId(c.templateId), version: v.version, engine: v.engine }] : [];
    });
    return { fetchedAt: index.fetchedAt, camunda, items, hidden: camunda === null ? 0 : index.connectors.length - items.length };
  };

  // The wording and placement of the implementation badges under Camunda 7 steps in the diagram view.
  api.get('/connectors/implementation-badges', (_req, res) => { res.json(implementationBadgeVocabulary()); });

  // What Studio last read; no network.
  api.get('/connectors/marketplace', (req, res) => {
    const camunda = askedCamunda(req.query.camunda) ?? deps.camunda();
    const index = library.marketplaceIndex();
    res.json(index ? listFor(index, camunda) : null);
  });

  // Reads the index from Camunda's Marketplace (public, no credential) and keeps it. Only on a click.
  api.post('/connectors/marketplace/refresh', async (req, res) => {
    const camunda = askedCamunda(req.body?.camunda) ?? deps.camunda();
    const index = await marketplace.index();
    library.saveMarketplace(index);
    res.json(listFor(index, camunda));
  });

  // Adds the newest version that works with the Camunda version to Studio's library (a copy already held is backed up first).
  api.post('/connectors/marketplace/add', async (req, res) => {
    const templateId = req.body?.templateId;
    if (typeof templateId !== 'string') throw new HttpError('Say which connector to add.', 400);
    const index = library.marketplaceIndex();
    if (!index) throw new HttpError('Read the Marketplace first (Refresh).', 409);
    const connector = index.connectors.find((c) => c.templateId === templateId);
    if (!connector) throw new HttpError('The Marketplace does not list that connector.', 404);
    const camunda = askedCamunda(req.body?.camunda) ?? deps.camunda();
    if (camunda === null) throw new HttpError('Choose a Camunda version in Settings first, so Studio knows which version of the connector to add.', 409);
    const version = newestFor(connector, camunda);
    if (!version) throw new HttpError(`No version of this connector works with Camunda ${camunda}.`, 409);
    const template = await marketplace.file(version.ref);
    const valid = validateTemplate(template);
    if (!valid.ok) throw new HttpError(`The Marketplace's template file is not a template Studio can keep: ${valid.errors.join(' ')}`, 502);
    if (valid.template.id !== templateId) throw new HttpError('The file the Marketplace points to is not this connector\'s template, so Studio did not keep it.', 409);
    requireFit(valid.template, camunda, 'allow');
    const held = library.versionOf(templateId);
    if (held !== null && held >= valid.template.version) {
      const other = fitOf(declaredRange(library.get(templateId).template), camunda) === 'fits' ? '' : ` The version Studio holds is not for Camunda ${camunda}; a project on Camunda ${camunda} is offered the built-in connector itself, so nothing needs adding.`;
      throw new HttpError(`Studio already holds version ${held}. The Marketplace's newest version for Camunda ${camunda} is ${valid.template.version}.${other}`, 409);
    }
    res.json(library.save({ template: valid.template, source: 'marketplace' }, held === null ? 'create' : 'pull'));
  });

  // ---- For the coding agent in a build: the two things it may ask of Camunda Hub, and nothing else. Studio makes the calls with the saved
  // credentials; the agent never sees them. Both are limited to a few requests a minute.
  const recent: number[] = [];
  const allowHub = () => {
    const t = now();
    while (recent.length > 0 && t - recent[0] > 60_000) recent.shift();
    if (recent.length >= 20) throw new HttpError('Too many requests to Camunda Hub. Wait a minute and ask again.', 429);
    recent.push(t);
  };
  let cached: { at: number; result: CatalogResult } | null = null;

  /** The project an agent call is for, with its Camunda version: both calls are held to that version. */
  const projectOf = (slug: unknown): { slug: string; camunda: string } => {
    if (typeof slug !== 'string' || !deps.projectExists?.(slug)) throw new HttpError('Say which project this is for, by its folder name.', 400);
    const camunda = deps.projectCamunda?.(slug) ?? null;
    if (camunda === null) throw new HttpError('This project has no Camunda 8 version, so no connector can be chosen for it.', 409);
    return { slug, camunda };
  };

  // The catalog, trimmed to what a choice needs (kept for 60 seconds; the snapshot is saved for the next run too).
  api.get('/agent/hub/catalog', async (req, res) => {
    const { camunda } = projectOf(req.query.project);
    if (!cached || now() - cached.at > 60_000) {
      allowHub();
      const result = await deps.loadCatalog();
      try {
        library.saveSnapshot(result);
      } catch {
        /* the answer is still given */
      }
      cached = { at: now(), result };
    }
    res.json({ fetchedAt: cached.result.fetchedAt, camunda, templates: library.hubFor(camunda) });
  });

  // Adds one Hub template to Studio's library (the same as Add to Orkest in Settings) and brings the project's copy up to date.
  // Adds one Hub template to Studio's shared library, which every project and person then uses, with Studio's own Hub credentials. That is an
  // administrator's act (Settings > Connectors), so it is open only to a run that an administrator started; any other run is told so.
  api.post('/agent/hub/add', async (req, res) => {
    if (agentGrantOf(res)?.admin !== true) throw new HttpError('Only a run started by an administrator can add a template from Camunda Hub. Ask an administrator to add it in Settings > Connectors.', 403);
    const { assetKey, project } = (req.body ?? {}) as { assetKey?: unknown; project?: unknown };
    if (typeof assetKey !== 'string') throw new HttpError('Say which catalog asset to add.', 400);
    const target = projectOf(project);
    allowHub();
    // Checked before it is kept: a template for other versions, or one that does not say, is not added and replaces nothing.
    const saved = await pullIntoLibrary(assetKey, target.camunda, 'refuse');
    cached = null;
    deps.syncProject?.(target.slug);
    res.json({ templateId: saved.id, name: saved.name, version: saved.version, copiedToProject: Boolean(deps.syncProject) });
  });

  api.get('/connectors/templates/:id/publish-plan', (req, res) => void res.json(library.publishSet(req.params.id).plan satisfies PublishPlan));

  // Publish: the one call that changes the organization's catalog. It needs the person's explicit yes in the request.
  api.post('/connectors/templates/:id/publish', async (req, res) => {
    if (req.body?.confirm !== true) throw new HttpError('Publishing changes your organization\'s catalog. Confirm it first.', 400);
    const { items } = library.publishSet(req.params.id);
    await hub.publish(items);
    library.markPublished(req.params.id);
    res.json(library.get(req.params.id));
  });
}
