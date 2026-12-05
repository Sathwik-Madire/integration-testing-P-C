import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundleEntryKey, loadBundleLimits, type ExtractedBundle } from '../src/bundle.js';
import { HttpError } from '../src/errors.js';
import { saveBundle, validateUploads } from '../src/uploads.js';
import { REPO_ROOT } from './helpers.js';

const rules = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'guard_rules.json'), 'utf-8')).bundle;
const MB = 1024 * 1024;

describe('the bundle limits', () => {
  it('default to the numbers in guard_rules.json, the one place they are written', () => {
    expect(loadBundleLimits(REPO_ROOT, {})).toEqual({
      maxZipBytes: rules.maxZipBytes, maxEntries: rules.maxEntries, maxTotalBytes: rules.maxTotalBytes,
      maxEntryBytes: rules.maxEntryBytes, maxRatio: rules.maxRatio, maxDepth: rules.maxDepth,
    });
  });

  it('can each be changed from the environment', () => {
    expect(loadBundleLimits(REPO_ROOT, {
      STUDIO_BUNDLE_MAX_MB: '7', STUDIO_BUNDLE_MAX_ENTRIES: '12', STUDIO_BUNDLE_MAX_TOTAL_MB: '30',
      STUDIO_BUNDLE_MAX_ENTRY_MB: '3', STUDIO_BUNDLE_MAX_RATIO: '20', STUDIO_BUNDLE_MAX_DEPTH: '2',
    })).toEqual({ maxZipBytes: 7 * MB, maxEntries: 12, maxTotalBytes: 30 * MB, maxEntryBytes: 3 * MB, maxRatio: 20, maxDepth: 2 });
  });

  it.each(['0', '-1', 'abc', '1.5'])('refuses %s in plain words', (value) => {
    expect(() => loadBundleLimits(REPO_ROOT, { STUDIO_BUNDLE_MAX_ENTRIES: value })).toThrow(/STUDIO_BUNDLE_MAX_ENTRIES must be a whole number above 0/);
  });
});

describe('validateUploads with a zip', () => {
  const zip = (name = 'brd.zip', size = 5) => ({ originalname: name, buffer: Buffer.alloc(size, 1) });
  const limits = { maxFiles: 5, maxFileBytes: 10, maxBundleBytes: 100 };

  it('takes one zip beside loose files, and a zip larger than a loose file may be', () => {
    expect(() => validateUploads([zip('brd.zip', 50), { originalname: 'a.md', buffer: Buffer.from('x') }], limits)).not.toThrow();
  });

  it('refuses two zips at once', () => {
    expect(() => validateUploads([zip('a.zip'), zip('b.zip')], limits)).toThrow(/one zip at a time/i);
  });

  it('refuses a zip over its own size limit and an empty one', () => {
    expect(() => validateUploads([zip('a.zip', 101)], limits)).toThrow(/larger than/);
    expect(() => validateUploads([zip('a.zip', 0)], limits)).toThrow(/is empty/);
  });

  it('still holds loose files to the single-file limit', () => {
    expect(() => validateUploads([{ originalname: 'a.md', buffer: Buffer.alloc(11) }], limits)).toThrow(/larger than/);
  });

  it('refuses a zip for every other kind of upload: organization files and Camunda 7 files', () => {
    for (const kind of [{ allowed: ['.png', '.zip'], noun: 'organization' }, { allowed: ['.bpmn'], noun: 'Camunda 7' }]) {
      expect(() => validateUploads([zip()], limits, kind)).toThrow(HttpError);
    }
  });
});

describe('saveBundle', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const temp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-test-'));
    dirs.push(d);
    return d;
  };
  function extracted(files: Record<string, string>, topFolder: string | null): ExtractedBundle {
    const dir = temp();
    for (const [rel, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), data);
    }
    return { dir, paths: Object.keys(files), topFolder, cleanup: () => undefined };
  }

  it('keeps the folder structure under the bundle folder, in order', () => {
    const brd = temp();
    const saved = saveBundle(brd, extracted({ 'Loan BRD/brd.md': '# t', 'Loan BRD/screens/page-1.png': 'png' }, 'Loan BRD'));
    expect(saved.map((f) => f.name)).toEqual(['Loan BRD/brd.md', 'Loan BRD/screens/page-1.png']);
    expect(fs.readFileSync(path.join(brd, 'Loan BRD', 'screens', 'page-1.png'), 'utf-8')).toBe('png');
  });

  it('puts entries that have no single top folder under "requirements"', () => {
    const brd = temp();
    const saved = saveBundle(brd, extracted({ 'a.md': '1', 'screens/p.png': '2' }, null));
    expect(saved.map((f) => f.name)).toEqual(['requirements/a.md', 'requirements/screens/p.png']);
  });

  it('never overwrites: a second bundle with the same folder gets its own', () => {
    const brd = temp();
    saveBundle(brd, extracted({ 'BRD/a.md': '1' }, 'BRD'));
    const second = saveBundle(brd, extracted({ 'BRD/a.md': '2' }, 'BRD'));
    expect(second.map((f) => f.name)).toEqual(['BRD (2)/a.md']);
    expect(fs.readFileSync(path.join(brd, 'BRD', 'a.md'), 'utf-8')).toBe('1');
  });

  it('does not use the folder names Studio keeps for itself', () => {
    const brd = temp();
    const saved = saveBundle(brd, extracted({ 'Organization/a.md': '1' }, 'Organization'));
    expect(saved[0].name.startsWith('Organization/')).toBe(false);
    expect(fs.existsSync(path.join(brd, 'organization'))).toBe(false);
  });

  it('refuses a path that is not a clean relative one, and leaves nothing behind', () => {
    for (const bad of ['../x.md', 'a/../../x.md', '/abs.md', 'C:/x.md', 'a\\b.md', 'a/./b.md']) {
      const brd = temp();
      // Nothing is written for the hostile name: the paths are only claimed, which is all a hostile checker could do.
      expect(() => saveBundle(brd, { dir: temp(), paths: [bad], topFolder: null, cleanup: () => undefined }), bad).toThrow(HttpError);
      expect(fs.readdirSync(brd)).toEqual([]);
    }
  });

  it('refuses a file that is not inside the extracted folder', () => {
    const brd = temp();
    const bundle = extracted({ 'a.md': '1' }, null);
    fs.rmSync(path.join(bundle.dir, 'a.md'));
    expect(() => saveBundle(brd, bundle)).toThrow(HttpError);
    expect(fs.readdirSync(brd)).toEqual([]);
  });
});

describe('bundleEntryKey', () => {
  it('names an entry by its zip and its path, which is how a warning is acknowledged', () => {
    expect(bundleEntryKey('brd.zip', 'screens/page-1.png')).toBe('brd.zip!screens/page-1.png');
  });
});
