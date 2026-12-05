import fs from 'node:fs';
import path from 'node:path';
import { fetchMarketplaceIndex, fetchTemplateFile, newestFor } from '../server/src/marketplace.js';

/**
 * The real connector templates, taken straight from the references: Camunda's Marketplace index and the template files its `ref` links point to. Tests that
 * need real connectors read them from here, so none is written into a test. The first read goes to the network (public, no credential) and is kept for a day
 * in `.reference-cache/` (git-ignored); with no network and no copy, `loadReferences` gives null and the tests that need them are skipped, never faked.
 * Set ORKEST_TEST_OFFLINE=1 to use only what is already cached.
 */
export interface Reference {
  templateId: string;
  version: number;
  ref: string;
  template: Record<string, unknown>;
}

export interface ReferenceSet {
  fetchedAt: string;
  camunda: string;
  /** Every connector in the index that has a version for this Camunda version, at its newest such version. */
  templates: Reference[];
  /** How many connectors the index lists in all. */
  listed: number;
}

const CACHE = path.resolve(import.meta.dirname, '..', '.reference-cache');
const DAY_MS = 24 * 3600_000;
const CONCURRENCY = 6;

function readCache(file: string): ReferenceSet | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as ReferenceSet;
  } catch {
    return null;
  }
}

export async function loadReferences(camunda = '8.10'): Promise<ReferenceSet | null> {
  const file = path.join(CACHE, `references-${camunda}.json`);
  const cached = readCache(file);
  const fresh = cached !== null && Date.now() - Date.parse(cached.fetchedAt) < DAY_MS;
  if (fresh || process.env.ORKEST_TEST_OFFLINE === '1') return cached;
  try {
    const index = await fetchMarketplaceIndex();
    const wanted = index.connectors.flatMap((c) => {
      const v = newestFor(c, camunda);
      return v ? [{ id: c.templateId, version: v.version, ref: v.ref }] : [];
    });
    const templates: Reference[] = [];
    let next = 0;
    const worker = async () => {
      while (next < wanted.length) {
        const item = wanted[next++];
        try {
          const template = await fetchTemplateFile(item.ref);
          if (template && typeof template === 'object') templates.push({ templateId: item.id, version: item.version, ref: item.ref, template: template as Record<string, unknown> });
        } catch {
          /* left out of this set */
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // a set that lost more than a fifth of what it asked for is a bad network day, not the references
    if (wanted.length === 0 || templates.length < wanted.length * 0.8) return cached;
    const set: ReferenceSet = { fetchedAt: new Date().toISOString(), camunda, templates: templates.sort((a, b) => a.templateId.localeCompare(b.templateId)), listed: index.connectors.length };
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(set));
    return set;
  } catch {
    return cached;
  }
}
