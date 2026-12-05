import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentReport } from '../../shared/types.js';
import { HttpError } from '../src/errors.js';
import { OrganizationStore, parseItem } from '../src/org-library.js';

const limits = { maxFiles: 6, maxFileBytes: 1024 };
const ok = (name: string): DocumentReport => ({ name, verdict: 'ok', findings: [], looksLikeBrd: null });
const file = (relativePath: string, text = 'hello') => ({ relativePath, buffer: Buffer.from(text) });

let dir: string;
let store: OrganizationStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-org-'));
  store = new OrganizationStore(path.join(dir, 'organization'), limits);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const add = (group: string, files: ReturnType<typeof file>[], reports?: DocumentReport[]) => {
  const prepared = store.prepare(group, files);
  return store.add(group as never, prepared, reports ?? prepared.map((p) => ok(p.relativePath)));
};
const refused = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return (e as HttpError).message;
  }
  throw new Error('expected a refusal');
};
const names = (group: string) => store.list().groups.find((g) => g.id === group)!.files.map((f) => f.name);

describe('the organization library', () => {
  it('starts with the three groups, empty, with plain-language purposes', () => {
    const library = store.list();
    expect(library.groups.map((g) => g.id)).toEqual(['backend-skills', 'frontend', 'rules']);
    expect(library.groups.every((g) => g.files.length === 0 && g.purpose.length > 20)).toBe(true);
  });

  it('stores a file per group and lists it with size, date and check result, also after a restart', () => {
    add('rules', [file('naming.md', 'use kebab-case')], [{ ...ok('naming.md'), verdict: 'warn', findings: [{ id: 'pii-email', severity: 'warn', message: 'x' }] }]);
    add('frontend', [file('brand.css', 'a{}')]);
    const again = new OrganizationStore(path.join(dir, 'organization'), limits).list();
    const rules = again.groups.find((g) => g.id === 'rules')!;
    expect(rules.files).toEqual([expect.objectContaining({ name: 'naming.md', kind: 'file', size: 14, check: { verdict: 'warn', findingIds: ['pii-email'] } })]);
    expect(Date.parse(rules.files[0].addedAt)).not.toBeNaN();
    expect(again.groups.find((g) => g.id === 'frontend')!.files.map((f) => f.name)).toEqual(['brand.css']);
  });

  it('stores a skill folder as one entry and lists its file count', () => {
    add('backend-skills', [file('my-skill/SKILL.md'), file('my-skill/references/api.md')]);
    expect(store.list().groups[0].files[0]).toMatchObject({ name: 'my-skill', kind: 'folder', fileCount: 2 });
  });

  it('replaces an entry with the same name instead of keeping a copy', () => {
    add('rules', [file('a.md', 'one')]);
    add('rules', [file('a.md', 'second')]);
    const files = store.list().groups[2].files;
    expect(files).toHaveLength(1);
    expect(files[0].size).toBe(6);
  });

  it('removes one entry and leaves the others', () => {
    add('rules', [file('a.md'), file('b.md')]);
    store.remove('rules', 'a.md');
    expect(names('rules')).toEqual(['b.md']);
    expect(fs.existsSync(path.join(dir, 'organization', 'rules', 'a.md'))).toBe(false);
    expect(refused(() => store.remove('rules', 'a.md'))).toMatch(/not in the library/i);
  });

  it('refuses script files, and a whole skill folder that contains one, leaving the library untouched', () => {
    add('rules', [file('keep.md')]);
    for (const bad of ['run.py', 'x.js', 'x.sh', 'x.bat', 'x.ps1']) {
      expect(refused(() => store.prepare('rules', [file(bad)]))).toMatch(/script/i);
    }
    expect(refused(() => store.prepare('backend-skills', [file('s/SKILL.md'), file('s/scripts/build.sh')]))).toMatch(/script/i);
    expect(store.list().groups.flatMap((g) => g.files.map((f) => f.name))).toEqual(['keep.md']);
  });

  // The working material of each group is data: read as text, never run.
  const WORKING_MATERIAL: Record<string, string[]> = {
    rules: ['policy.md', 'standard.pdf', 'standard.docx', 'limits.json', 'naming.yaml', 'naming.yml', 'codes.csv', 'schema.xml', 'policy.html', 'policy.htm'],
    'backend-skills': ['patterns.md', 'application.yml', 'pom.xml', 'app.properties', 'V1__init.sql', 'Service.java', 'Util.kt', 'Dsl.groovy', 'build.gradle', 'helper.js', 'helper.ts', 'tool.py'],
    frontend: ['brand.md', 'tokens.json', 'theme.css', 'theme.scss', 'index.html', 'App.tsx', 'App.jsx', 'main.ts', 'main.js', 'vite.config.mjs', 'App.vue', 'Card.svelte', 'mixins.less', 'a.sass', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'logo.svg', 'brand.woff2', 'brand.ttf', 'brand.otf', 'brand.woff', 'favicon.ico', 'spinner.gif'],
  };
  // Never accepted in any group: programs, shell and batch scripts, macro files and archives.
  const NEVER = ['x.sh', 'x.bash', 'x.bat', 'x.cmd', 'x.ps1', 'x.vbs', 'x.exe', 'x.dll', 'x.msi', 'x.jar', 'x.cjs', 'x.php', 'x.rb', 'x.docm', 'x.xlsm', 'x.zip', 'x.7z', 'x.tar', 'x.gz'];

  it.each(Object.entries(WORKING_MATERIAL))('takes the working material of %s as files to read', (group, names) => {
    for (const name of names) expect(() => store.prepare(group, [file(name)]), name).not.toThrow();
  });

  it('takes the working material of one group only in that group', () => {
    expect(refused(() => store.prepare('rules', [file('Service.java')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('rules', [file('App.tsx')]))).toMatch(/not a supported type|script/i);
    expect(refused(() => store.prepare('backend-skills', [file('App.tsx')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('backend-skills', [file('index.html')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('frontend', [file('Service.java')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('frontend', [file('V1__init.sql')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('frontend', [file('tool.py')]))).toMatch(/script/i);
  });

  it.each(['rules', 'backend-skills', 'frontend'])('never takes a program, a shell or batch script, a macro file or an archive in %s', (group) => {
    for (const name of NEVER) expect(() => store.prepare(group, [file(name)]), name).toThrow(HttpError);
    // One bad file refuses the whole upload, also inside a folder.
    const folder = group === 'backend-skills' ? 's/' : 'f/';
    const base = group === 'backend-skills' ? [file('s/SKILL.md')] : [file('f/a.md')];
    expect(refused(() => store.prepare(group, [...base, file(`${folder}run.sh`)]))).toMatch(/script/i);
  });

  it('leaves out the files of dependency and build folders, in every group, and says which folders', () => {
    for (const group of ['rules', 'backend-skills', 'frontend']) {
      const { kept, leftOut } = store.leaveOut(group, [
        file('tpl/src/App.tsx'), file('tpl/node_modules/react/index.js'), file('tpl/node_modules/react/package.json'), file('tpl/dist/app.js'),
        file('tpl/.git/config'), file('tpl/build/out.js'), file('tpl/package-lock.json'),
      ]);
      expect(kept.map((k) => k.relativePath)).toEqual(['tpl/src/App.tsx', 'tpl/package-lock.json']);
      expect(leftOut.count).toBe(5);
      expect([...leftOut.folders].sort()).toEqual(['.git', 'build', 'dist', 'node_modules']);
    }
    expect(store.leaveOut('frontend', [file('a.css')]).leftOut).toEqual({ count: 0, folders: [] });
    // A file whose own name is a left-out word is not a folder.
    expect(store.leaveOut('frontend', [file('dist')]).kept).toHaveLength(1);
  });

  it('stores a template folder as one entry with its structure, and a skill folder of code with its SKILL.md', () => {
    add('frontend', [file('acme/index.html'), file('acme/src/App.tsx'), file('acme/src/styles/theme.scss'), file('acme/public/brand.woff2')]);
    expect(store.list().groups.find((g) => g.id === 'frontend')!.files[0]).toMatchObject({ name: 'acme', kind: 'folder', fileCount: 4 });
    expect(fs.readFileSync(path.join(dir, 'organization', 'frontend', 'acme', 'src', 'App.tsx'), 'utf-8')).toBe('hello');
    add('backend-skills', [file('java-style/SKILL.md'), file('java-style/references/Service.java'), file('java-style/references/V1__init.sql')]);
    expect(names('backend-skills')).toEqual(['java-style']);
  });

  it('refuses an unsupported type, an empty file and a file over the size limit', () => {
    expect(refused(() => store.prepare('rules', [file('x.zip')]))).toMatch(/not a supported type/i);
    expect(refused(() => store.prepare('rules', [file('x.md', '')]))).toMatch(/empty/i);
    expect(refused(() => store.prepare('rules', [file('x.md', 'a'.repeat(2000))]))).toMatch(/larger than/i);
    expect(refused(() => store.prepare('rules', []))).toMatch(/choose at least one/i);
  });

  it('needs SKILL.md at the top of a backend skill folder, but not for a single note', () => {
    expect(refused(() => store.prepare('backend-skills', [file('s/readme.md')]))).toMatch(/SKILL\.md/);
    expect(() => store.prepare('backend-skills', [file('one-note.md')])).not.toThrow();
  });

  it('caps the files in one upload and in one group', () => {
    const many = Array.from({ length: 7 }, (_, i) => file(`r${i}.md`));
    expect(refused(() => store.prepare('rules', many))).toMatch(/up to 6/i);
    add('rules', many.slice(0, 5));
    expect(refused(() => add('rules', [file('x1.md'), file('x2.md')]))).toMatch(/up to 6/i);
  });

  it('never writes outside the group folder, and knows only its three groups', () => {
    for (const bad of ['../evil.md', '..\\evil.md', 'a/../../evil.md', '/etc/evil.md', 'C:\\x\\evil.md']) {
      try {
        add('rules', [file(bad)]);
      } catch (e) {
        expect(e).toBeInstanceOf(HttpError);
      }
    }
    expect(fs.existsSync(path.join(dir, 'evil.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'organization', 'evil.md'))).toBe(false);
    expect(refused(() => store.remove('rules', '../organization'))).toMatch(/not in the library|usable/i);
    expect(refused(() => store.prepare('nope', [file('a.md')]))).toMatch(/group/i);
  });

  describe('syncInto', () => {
    const destination = () => path.join(dir, 'BRD', 'p', 'organization');

    it('copies the library, reports what was added, then nothing when unchanged', () => {
      add('rules', [file('a.md')]);
      add('backend-skills', [file('s/SKILL.md')]);
      expect(store.syncInto(destination())).toMatchObject({ added: ['backend-skills/s', 'rules/a.md'], removed: [], changed: [] });
      expect(fs.readFileSync(path.join(destination(), 'rules', 'a.md'), 'utf-8')).toBe('hello');
      expect(fs.existsSync(path.join(destination(), 'backend-skills', 's', 'SKILL.md'))).toBe(true);
      expect(store.syncInto(destination())).toMatchObject({ added: [], removed: [], changed: [] });
    });

    it('removes stale entries and reports changed content', () => {
      add('rules', [file('a.md', 'one'), file('b.md')]);
      store.syncInto(destination());
      store.remove('rules', 'b.md');
      add('rules', [file('a.md', 'two')]);
      expect(store.syncInto(destination())).toMatchObject({ added: [], removed: ['rules/b.md'], changed: ['rules/a.md'] });
      expect(fs.existsSync(path.join(destination(), 'rules', 'b.md'))).toBe(false);
      expect(fs.readFileSync(path.join(destination(), 'rules', 'a.md'), 'utf-8')).toBe('two');
    });

    it('leaves no empty group folder when the library has nothing left in it', () => {
      add('rules', [file('a.md')]);
      store.syncInto(destination());
      store.remove('rules', 'a.md');
      expect(store.syncInto(destination()).removed).toEqual(['rules/a.md']);
      expect(fs.existsSync(path.join(destination(), 'rules'))).toBe(false);
    });

    it('leaves files in the destination that are not in a group folder alone', () => {
      fs.mkdirSync(destination(), { recursive: true });
      fs.writeFileSync(path.join(destination(), 'older-upload.md'), 'x');
      store.syncInto(destination());
      expect(fs.existsSync(path.join(destination(), 'older-upload.md'))).toBe(true);
    });

    it('gives each entry a fingerprint that changes with its content', () => {
      add('rules', [file('a.md', 'one')]);
      const before = store.fingerprints();
      add('rules', [file('a.md', 'two')]);
      expect(store.fingerprints()).not.toEqual(before);
      expect(store.fingerprints()[0]).toMatch(/^rules\/a\.md@[0-9a-f]{12}$/);
    });

    it('copies only the items named, and makes no folder for a group with none', () => {
      add('rules', [file('a.md'), file('b.md')]);
      add('frontend', [file('brand.css')]);
      const result = store.syncInto(destination(), ['rules/b.md']);
      expect(result.added).toEqual(['rules/b.md']);
      expect(result.fingerprints).toEqual([expect.stringMatching(/^rules\/b\.md@[0-9a-f]{12}$/)]);
      expect(fs.readdirSync(path.join(destination(), 'rules'))).toEqual(['b.md']);
      expect(fs.existsSync(path.join(destination(), 'frontend'))).toBe(false);
      expect(store.fingerprints(['rules/b.md'])).toEqual(result.fingerprints);
    });

    it('takes an item out of the copy when it is no longer named, and skips a name the library does not hold', () => {
      add('rules', [file('a.md'), file('b.md')]);
      store.syncInto(destination(), ['rules/a.md', 'rules/b.md']);
      const result = store.syncInto(destination(), ['rules/b.md', 'rules/gone.md']);
      expect(result.removed).toEqual(['rules/a.md']);
      expect(result.fingerprints).toHaveLength(1);
      expect(fs.readdirSync(path.join(destination(), 'rules'))).toEqual(['b.md']);
      store.syncInto(destination(), []);
      expect(fs.existsSync(path.join(destination(), 'rules'))).toBe(false);
    });
  });

  describe('item names', () => {
    it('accepts group/name and refuses anything that could leave the group', () => {
      expect(parseItem('rules/naming.md')).toEqual({ group: 'rules', name: 'naming.md' });
      for (const bad of ['rules', 'rules/', 'secrets/a.md', 'rules/../x', 'rules/a/b', `rules/a${String.fromCharCode(92)}b`, '../rules/a.md', 'rules/.library.json', 42, null]) {
        expect(parseItem(bad)).toBeNull();
      }
    });

    it('lists what is stored as group/name and says whether one item is there', () => {
      add('rules', [file('a.md')]);
      expect(store.itemKeys()).toEqual(['rules/a.md']);
      expect(store.has('rules/a.md')).toBe(true);
      expect(store.has('rules/b.md')).toBe(false);
      expect(store.has('rules/../a.md')).toBe(false);
    });
  });
});
