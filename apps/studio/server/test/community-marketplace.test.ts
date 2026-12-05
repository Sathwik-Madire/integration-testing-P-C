import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Lexicon } from '../../test-support/pseudo.js';
import { directionLabel, findTemplateUrl, importCommunityTemplate, readCommunity, type CommunityActions } from '../src/community-marketplace.js';
import { TemplateLibrary } from '../src/template-library.js';

// Names are generated; the shape of the pages is the Marketplace's own.
const lex = new Lexicon('community');
const FILE = (n: string) => `https://raw.githubusercontent.com/${lex.word(1)}/${lex.word(2)}/main/${n}.json`;
const template = (id: string, version: unknown = 1) => ({ id, name: lex.name(5), version, appliesTo: ['bpmn:Task'], engines: { camunda: '^8.9' }, properties: [] });

let dir: string;
let lib: TemplateLibrary;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkest-comm-')); lib = new TemplateLibrary(dir); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function actions(calls: string[] = []): CommunityActions {
  const products = [1, 2, 3, 4].map((n) => ({ productId: n, name: lex.name(10 + n), vendor: lex.name(30), url: `https://marketplace.camunda.com/en-US/apps/${n}/x`, blurb: lex.word(50 + n), description: lex.word(60 + n) }));
  const files: Record<string, unknown> = { [FILE('ok')]: template('vendor.ok.v1'), [FILE('bad')]: template('vendor:bad:1'), [FILE('nover')]: template('vendor.nover.v1', null) };
  return {
    listing: async () => products,
    detail: async (id) => {
      calls.push(`detail:${id}`);
      return id === 4 ? { templateUrl: null, direction: 'inbound' } : { templateUrl: [FILE('ok'), FILE('bad'), FILE('nover')][id - 1], direction: 'outbound' };
    },
    file: async (u) => { calls.push(`file:${u}`); return files[u]; },
  };
}

describe('reading the connectors listed on Camunda Marketplace', () => {
  it('keeps every listing, and the template only where it is usable; the others stay listings with a link', async () => {
    await readCommunity(lib, actions());
    const items = lib.community()!.items;
    expect(items.map((i) => !!i.template)).toEqual([true, false, false, false]);
    expect(items.map((i) => i.direction)).toEqual(['outbound', 'outbound', 'outbound', 'inbound']);
    // Only a listing whose template says it fits is offered; the three with no template are counted, not shown.
    const offered = lib.candidates('8.10');
    expect(offered.community.map((c) => [c.templateId, c.hasTemplate])).toEqual([['vendor.ok.v1', true]]);
    expect(offered.leftOut).toMatchObject({ marketUnknown: 3, marketOther: 0 });
    expect(lib.candidates('8.8')).toMatchObject({ community: [], leftOut: { marketUnknown: 3, marketOther: 1 } });
  });

  it('does not read a known listing again', async () => {
    await readCommunity(lib, actions());
    const calls: string[] = [];
    await readCommunity(lib, actions(calls));
    expect(calls).toEqual([]);
  });

  it('never throws when the Marketplace cannot be reached, and keeps what it had', async () => {
    await readCommunity(lib, actions());
    await expect(readCommunity(lib, { ...actions(), listing: async () => { throw new Error('offline'); } })).resolves.toBeUndefined();
    expect(lib.community()?.items).toHaveLength(4);
  });

  it('keeps a usable template in Orkest\'s library when asked, as a Marketplace template', async () => {
    await readCommunity(lib, actions());
    expect(importCommunityTemplate(lib, 'vendor.ok.v1')).toEqual({ version: 1 });
    expect(lib.versionOf('vendor.ok.v1')).toBe(1);
    expect(lib.candidates('8.10').community.find((c) => c.templateId === 'vendor.ok.v1')).toBeUndefined();
    expect(() => importCommunityTemplate(lib, 'listing:2')).toThrow();
  });

  it('offers as text to match against only the listings that work with the version', async () => {
    await readCommunity(lib, actions());
    const docs = (version: string) => lib.docs(version).filter((d) => d.source === 'community');
    expect(docs('8.10').map((d) => [d.templateId, d.applies])).toEqual([['vendor.ok.v1', ['bpmn:Task']]]);
    expect(docs('8.8')).toEqual([]);
  });
});

describe('what a listing page says', () => {
  it('a template address is only taken when it is a plain .json file on raw.githubusercontent.com', () => {
    expect(findTemplateUrl({ a: { b: FILE('x') } })).toBe(FILE('x'));
    expect(findTemplateUrl({ a: 'https://example.com/x.json' })).toBeNull();
    expect(findTemplateUrl({ a: 'https://raw.githubusercontent.com/a/b/main/../x.json' })).toBeNull();
    expect(findTemplateUrl(null)).toBeNull();
  });

  it('reads inbound or outbound from the "Connector Type" label, and nothing when it says both or neither', () => {
    const tags = (...v: string[]) => ({ tags: [{ name: 'Connector Type', children: v.map((name) => ({ name })) }] });
    expect(directionLabel(tags('Outbound Connector'))).toBe('outbound');
    expect(directionLabel(tags('Inbound Connector'))).toBe('inbound');
    expect(directionLabel(tags('Inbound Connector', 'Outbound Connector'))).toBe('unknown');
    expect(directionLabel({ tags: [] })).toBe('unknown');
    expect(directionLabel(undefined)).toBe('unknown');
  });
});
