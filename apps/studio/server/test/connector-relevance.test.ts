import { describe, expect, it } from 'vitest';
import { Lexicon } from '../../test-support/pseudo.js';
import { loadReferences } from '../../test-support/references.js';
import { Corpus, groupView, stepView, type Doc } from '../src/connector-relevance.js';
import type { Candidates } from '../src/template-library.js';
import { templateText } from '../src/template-text.js';

// Every name below is made up by a generator; the real connectors come from the references (see the second half of this file).
const lex = new Lexicon('relevance');
const [proto, system, other, otherSystem, common] = lex.words(0, 5);

const tpl = (id: string, name: string, description: string, kind: 'task' | 'wait' = 'task', labels: string[] = []) => ({
  id, template: { name, id, description, appliesTo: kind === 'task' ? ['bpmn:Task'] : ['bpmn:BoundaryEvent'], elementType: { value: kind === 'task' ? 'bpmn:ServiceTask' : 'bpmn:BoundaryEvent' }, properties: labels.map((label) => ({ label })) },
});
type T = ReturnType<typeof tpl>;
const doc = (t: T): Doc => ({ source: 'builtin', templateId: t.id, ...templateText(t.template) });
const filler = (n: number): T[] => Array.from({ length: n }, (_, i) => tpl(`f.${i}`, `${lex.word(100 + i)} ${common}`, `${common} ${lex.word(300 + i)}`));
const step = (protocol: string, targetSystem: string, direction = 'outbound', id = 'C1') => ({ connectorNodeId: id, protocol, direction, targetSystem, ootbTemplateHint: '' });

function world(templates: T[]) {
  const all: Candidates = {
    note: '', snapshotAt: null, builtinAt: null, orkest: [], hub: [], community: [],
    builtin: templates.map((t) => ({ templateId: t.id, name: String(t.template.name), version: 1, versions: [1] })),
  };
  return { all, corpus: new Corpus(templates.map(doc)) };
}

describe('which connectors fit a step (made-up vocabulary)', () => {
  const sends = tpl('s.1', `${lex.name(10, 1)} ${system}`, `${lex.word(11)} ${system}`, 'task', [`${proto} action`]);
  const waits = tpl('w.1', `${lex.name(12, 1)} ${system}`, `${system} ${lex.word(13)}`, 'wait', [`${proto} host`]);
  const unrelated = tpl('u.1', lex.name(20, 2), `${other} ${otherSystem}`);
  const w = world([sends, waits, unrelated, ...filler(40)]);

  it('suggests a sending connector that names the system, and not one that waits or one that is unrelated', () => {
    const v = stepView(step(proto, system), w.all, w.corpus);
    expect(v.options.builtin.map((b) => b.templateId)).toEqual(['s.1']);
    expect(v.noMatch).toBe(false);
  });

  it('suggests a waiting connector to a step that waits', () => {
    const v = stepView(step(proto, system, 'inbound'), w.all, w.corpus);
    expect(v.options.builtin.map((b) => b.templateId)).toEqual(['w.1']);
  });

  it('shows only the connectors that fit, from every source, and an empty list for a source that has none', () => {
    const v = stepView(step(proto, system), w.all, w.corpus);
    expect(v.options.orkest).toEqual([]);
    expect(v.options.hub).toEqual([]);
    expect(v.options.builtin.map((b) => b.templateId)).toEqual(['s.1']);
  });

  it('still finds the connector for a long, wordy step: two different telling words are enough, and keywords under metadata count', () => {
    const [p, q, ...noise] = lex.words(600, 12);
    const own = tpl('m.1', lex.name(40, 2), `${lex.word(41)}`);
    (own.template as Record<string, unknown>).metadata = { keywords: [p, q] };
    const ww = world([own, ...filler(40)]);
    const v = stepView(step('other', `${p} ${q} ${noise.join(' ')}`), ww.all, ww.corpus);
    expect(v.options.builtin.map((b) => b.templateId)).toEqual(['m.1']);
  });

  it('is not fooled by a word nearly every connector uses', () => {
    const v = stepView(step('other', `${lex.word(500)} ${common}`), w.all, w.corpus);
    expect(v.noMatch).toBe(true);
    expect(v.options.builtin).toEqual([]);
  });

  it('works in other alphabets', () => {
    for (const script of ['cyrillic', 'han', 'accented'] as const) {
      const l = new Lexicon('scripts', script);
      const [name, rare] = l.words(0, 2);
      const t = tpl('x.1', `${name} ${rare}`, `${rare}`);
      const f = Array.from({ length: 40 }, (_, i) => tpl(`g.${i}`, l.word(50 + i), l.word(90 + i)));
      const ww = world([t, ...f]);
      expect(stepView(step('other', `${name} ${rare}`), ww.all, ww.corpus).options.builtin.map((b) => b.templateId)).toEqual(['x.1']);
    }
  });

  it('shows steps that are alternatives for one decision step as one card with a shared title', () => {
    const [a, b, tail] = lex.words(30, 3);
    const v = groupView([step(proto, `${a} ${tail}`, 'outbound', 'C2'), step(proto, `${b} ${tail}`, 'outbound', 'C3')], w.all, w.corpus);
    expect(v.alternatives).toBe(true);
    expect(v.members.map((m) => m.connectorNodeId)).toEqual(['C2', 'C3']);
    expect(v.title.toLowerCase()).toBe(tail);
  });
});

describe('the real connectors, read from the references', () => {
  it('each is found by its own name, offered only to steps that go the same way, and nothing is offered for words no connector uses', async () => {
    const refs = await loadReferences();
    if (!refs) return; // offline with no cached copy: nothing to check against, and nothing is faked
    const docs = refs.templates.map((r): Doc => ({ source: 'builtin', templateId: r.templateId, ...templateText(r.template) }));
    const corpus = new Corpus(docs);
    const all: Candidates = {
      note: '', snapshotAt: null, builtinAt: null, orkest: [], hub: [], community: [],
      builtin: refs.templates.map((r) => ({ templateId: r.templateId, name: String(r.template.name ?? r.templateId), version: r.version, versions: [r.version] })),
    };
    expect(refs.templates.length).toBeGreaterThan(10);

    let found = 0;
    let checked = 0;
    for (const r of refs.templates) {
      const name = String(r.template.name ?? '');
      if (name.length < 3) continue;
      const direction = corpus.direction(`builtin:${r.templateId}`) === 'inbound' ? 'inbound' : 'outbound';
      const v = stepView(step('other', name, direction), all, corpus);
      checked++;
      if (v.options.builtin.some((b) => b.templateId === r.templateId)) found++;
      // never offered to a step that goes the other way
      const opposite = direction === 'inbound' ? 'outbound' : 'inbound';
      for (const b of v.options.builtin) expect(corpus.direction(`builtin:${b.templateId}`), `${b.templateId} offered to a ${direction} step`).not.toBe(opposite);
    }
    // a connector's own name should lead to it for nearly all of them (a few names are only generic words)
    expect(found / checked).toBeGreaterThan(0.85);

    const nonsense = stepView(step('other', lex.name(900, 3)), all, corpus);
    expect(nonsense.noMatch).toBe(true);
    expect(nonsense.options).toEqual({ orkest: [], hub: [], builtin: [], community: [] });
  }, 120_000);
});
