import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { factArguments, FACT_CHOICES, factsGraphPath, isoWords, readFacts, serviceLevels, stepRows, validateFactInput } from '../src/pega-facts.js';
import { findPython } from '../src/python.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, REPO_ROOT, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const good = { choice: 'deadline', provenance: 'document', source: 'policy.pdf, page 4', quote: 'Cases must be closed within 2 days', value: '2 days', workflow: 'Request', step: 'Review' };
const graphJson = {
  graph_type: 'pega_application_graph',
  workflows: [{ id: 'w1', flow_name: 'Request', nodes: [
    { id: 'a', type: 'assignment', name: 'Review', sla: { status: 'not_in_export' } },
    { id: 'b', type: 'assignment', name: 'Approve', sla: { status: 'configured', goal: '2 hours', deadline: '1 day' } },
    { id: 'c', type: 'assignment', name: 'Check', sla: { status: 'none_configured' } },
    { id: 'd', type: 'assignment', name: 'Old' },
    { id: 'e', type: 'start', name: 'Begin' },
  ], edges: [] }],
};

describe('what the person may enter', () => {
  it('accepts a complete fact and cleans its text', () => {
    expect(validateFactInput({ ...good, quote: '  Cases\nmust be closed ' })).toMatchObject({ choice: 'deadline', quote: 'Cases must be closed', step: 'Review' });
  });

  it.each([
    [{ ...good, choice: 'colour' }, /kind of fact/],
    [{ ...good, choice: undefined }, /kind of fact/],
    [{ ...good, provenance: 'rumour' }, /document, a screenshot or you/],
    [{ ...good, value: '' }, /Fill in the value/],
    [{ ...good, source: 'x' }, /at least a few letters/],
    [{ ...good, quote: 'x'.repeat(501) }, /too long/],
    [{ ...good, value: 'x'.repeat(201) }, /too long/],
    [{ ...good, workflow: 'x'.repeat(201) }, /too long/],
    [null, /kind of fact/],
  ])('refuses %j', (body, message) => {
    expect(() => validateFactInput(body)).toThrow(message);
  });

  it('keeps every choice mapped to one of the tool\'s kinds', () => {
    expect(Object.values(FACT_CHOICES).map((c) => c.kind).sort()).toEqual(['escalation', 'routing', 'sla', 'sla', 'timer', 'urgency']);
  });
});

describe('the command line the tool receives', () => {
  it('gives each piece of text as its own --name=value argument, so a leading dash or a shell word stays text', () => {
    const attack = '--delete F1; rm -rf / $(whoami) `id` "quoted" && echo hi';
    const input = validateFactInput({ ...good, quote: attack, source: '--graph=elsewhere.json', value: '-5 days' });
    const args = factArguments('pega_graph.py', 'C:/work/graph.json', input);
    expect(args).toContain(`--quote=${attack}`);
    expect(args).toContain('--source=--graph=elsewhere.json');
    expect(args).toContain('--value=deadline=-5 days');
    expect(args.slice(0, 3)).toEqual(['pega_graph.py', '--graph', 'C:/work/graph.json']);
    // Nothing the person typed is ever an argument of its own.
    expect(args.filter((a) => !a.startsWith('--') && a !== 'pega_graph.py' && a !== 'C:/work/graph.json')).toEqual([]);
    expect(args.filter((a) => a === '--graph')).toHaveLength(1);
  });
});

describe('what the export states', () => {
  it('says in plain words what each step has, and invents nothing', () => {
    env = makeEnv();
    const graph = path.join(env.root, 'graph.json');
    fs.writeFileSync(graph, JSON.stringify(graphJson));
    const rows = stepRows(graph);
    expect(rows.map((r) => [r.step, r.says])).toEqual([
      ['Review', 'The Pega export does not state a deadline for this step.'],
      ['Approve', 'Goal: 2 hours · Deadline: 1 day'],
      ['Check', 'The Pega export says this step has no deadline.'],
      ['Old', 'This graph carries no deadline information for this step. Build the graph again to read it.'],
    ]);
    expect(rows[1].known).toBe(true);
    expect(rows[0].known).toBe(false);
  });
});

// Fixtures for the service-level tests are generated from parameters; the expected words come from the independent helpers below, never from typed sentences.
const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const hours = (n: number) => unit(n, 'hour');
const isoHours = (n: number) => `PT${n}H`;
let seq = 0;
const nextName = (prefix: string) => `${prefix}-${++seq}`;

interface Params { goal: number; deadline: number; late: number; urgency: number; atGoal: number; atDeadline: number; steps: number; days: number }
const PARAM_SETS: Params[] = [
  { goal: 3, deadline: 5, late: 7, urgency: 15, atGoal: 25, atDeadline: 35, steps: 4, days: 6 },
  { goal: 1, deadline: 9, late: 2, urgency: 4, atGoal: 8, atDeadline: 12, steps: 2, days: 1 },
];
const expectedTimes = (p: Params) => `goal ${hours(p.goal)}, deadline ${hours(p.deadline)}`;
const expectedCaseSentence = (p: Params) => `Deadline for the whole case: ${expectedTimes(p)} (late after ${hours(p.late)}; urgency starts at ${p.urgency}, then ${p.atGoal} at the goal and ${p.atDeadline} at the deadline). Set once on the case type, not on stages or steps.`;

const ruleOf = (p: Params, name: string) => ({ name, goal: { iso: isoHours(p.goal) }, deadline: { iso: isoHours(p.deadline) }, passedDeadline: { iso: isoHours(p.late) }, urgency: { initial: p.urgency }, urgencyAfter: { goal: p.atGoal, deadline: p.atDeadline } });
const caseLevelOf = (p: Params, ruleName = nextName('rule')) => ({ level: 'case', ruleName, ruleStatus: 'linked', rule: ruleOf(p, ruleName), candidates: [], stages: [{ name: nextName('stage'), slaType: 'Never' }] });
const unresolvedCase = (ruleStatus: string, extra: object = {}) => ({ level: 'case', ruleName: nextName('rule'), ruleStatus, rule: null, candidates: [], stages: [], ...extra });
const stageLevelOf = (p: Params, label = nextName('stage')) => { const rule = nextName('rule'); return { level: 'stage', name: label, ruleName: rule, ruleStatus: 'linked', rule: { name: rule, deadline: `P${p.days}D` } }; };
const stepsOf = (n: number, status: string) => Array.from({ length: n }, (_, i) => ({ id: `n${i}`, type: 'assignment', name: nextName('step'), sla: { status } }));

describe('durations in words', () => {
  it.each([1, 2, 7, 30, 45])('writes %i of each unit, singular or plural, from the duration itself', (n) => {
    expect(isoWords(`PT${n}H`)).toBe(unit(n, 'hour'));
    expect(isoWords(`PT${n}M`)).toBe(unit(n, 'minute'));
    expect(isoWords(`PT${n}S`)).toBe(unit(n, 'second'));
    expect(isoWords(`P${n}D`)).toBe(unit(n, 'day'));
    expect(isoWords(`P${n}W`)).toBe(unit(n, 'week'));
    expect(isoWords(`P${n}DT${n + 1}H`)).toBe(`${unit(n, 'day')} ${unit(n + 1, 'hour')}`);
  });

  it.each(['', 'P', 'PT', 'PT0S', 'P-1D', 'about a day', 'PT5X'])('shows %j as it is, because it is not a duration it can read', (raw) => {
    expect(isoWords(raw)).toBe(raw);
  });
});

describe('service levels of the whole case, stages and processes', () => {
  const build = (ops: object | undefined, nodes: object[] = stepsOf(PARAM_SETS[0].steps, 'not_set_on_step')) => {
    env = makeEnv();
    const graph = path.join(env.root, 'graph.json');
    fs.writeFileSync(graph, JSON.stringify({ workflows: [{ id: nextName('w'), flow_name: nextName('flow'), nodes, edges: [] }], ...(ops ? { operational_facts: ops } : {}) }));
    return graph;
  };

  it.each(PARAM_SETS)('says every step follows the case deadline when only the case carries a service level (%j)', (p) => {
    const graph = build({ case_service_levels: [caseLevelOf(p)] }, stepsOf(p.steps, 'not_set_on_step'));
    const levels = serviceLevels(graph);
    expect(levels.rebuild).toBe(false);
    expect(levels.items).toHaveLength(1);
    expect(levels.items[0]).toMatchObject({ kind: 'case', times: expectedTimes(p), status: 'linked', confirmed: null });
    expect(levels.items[0].plain).toBe(expectedCaseSentence(p));
    const rows = stepRows(graph);
    expect(rows).toHaveLength(p.steps);
    for (const r of rows) expect(r).toMatchObject({ known: true, follows: true, says: `No separate deadline on this step: it follows the case deadline (${expectedTimes(p)}).` });
  });

  it('writes its words only from the graph: two graphs give two different sentences', () => {
    const [a, b] = PARAM_SETS.map((p) => serviceLevels(build({ case_service_levels: [caseLevelOf(p)] })).items[0]);
    expect(a.plain).not.toBe(b.plain);
    expect(a.times).not.toBe(b.times);
  });

  it.each(PARAM_SETS)('lists the stage next to the case, and gives the precedence text only when the graph has one (%j)', (p) => {
    const stage = stageLevelOf(p);
    const precedence = nextName('precedence text');
    const caseLevel = caseLevelOf(p);
    const graph = build({ case_service_levels: [caseLevel], service_levels: { levels: [caseLevel, stage, { level: 'assignment', counts: { not_set_on_step: p.steps } }], levelsFound: ['case', 'stage'], precedence } });
    const levels = serviceLevels(graph);
    expect(levels.items.map((l) => l.kind)).toEqual(['case', 'stage', 'step']);
    expect(levels.items[1].plain).toBe(`Stage “${stage.name}”: deadline ${unit(p.days, 'day')} (service level “${stage.ruleName}”).`);
    expect(levels.items[2].plain).toBe(`Assignment steps: ${p.steps} are set to Never.`);
    expect(levels.precedence).toBe(precedence);
    expect(serviceLevels(build({ case_service_levels: [caseLevel], service_levels: { levels: [caseLevel, stage], levelsFound: ['case', 'stage'], precedence: null } })).precedence).toBe('');
  });

  it('names the candidates of an ambiguous rule and never picks one', () => {
    const [first, second] = [nextName('class'), nextName('ruleset')];
    const level = unresolvedCase('ambiguous', { candidates: [{ class: first }, { ruleset: second }] });
    const [item] = serviceLevels(build({ case_service_levels: [level] })).items;
    expect(item.candidates).toEqual([first, second].sort());
    expect(item.plain).toContain(`more than one rule of that name (${[first, second].sort().join(', ')}); a person must confirm which applies`);
    expect(item.times).toBe('');
  });

  it('says a time taken from a property is known only when a case runs', () => {
    const property = nextName('prop');
    const level = { ...caseLevelOf(PARAM_SETS[0]), rule: { name: nextName('rule'), intervalProperties: { deadline: property } } };
    const [item] = serviceLevels(build({ case_service_levels: [level] })).items;
    expect(item.plain).toContain(`the export states no fixed times; deadline comes from the property ${property} (known only when a case runs)`);
  });

  it('says a rule that is referenced but not in the export is unknown, not none', () => {
    const level = unresolvedCase('referenced_not_in_export');
    const graph = build({ case_service_levels: [level] });
    expect(serviceLevels(graph).items[0].plain).toContain(`A service level named “${level.ruleName}” applies to the whole case`);
    expect(serviceLevels(graph).items[0].plain).toContain('referenced but not in the export: unknown, not none');
    expect(stepRows(graph)[0]).toMatchObject({ follows: true, known: true, says: 'No separate deadline on this step: it follows the case deadline.' });
  });

  it('keeps an explicit Never as no deadline, and the old sentences for the steps', () => {
    const graph = build({ case_service_levels: [unresolvedCase('never', { ruleName: null })] });
    expect(serviceLevels(graph).items[0]).toMatchObject({ kind: 'case', status: 'never', times: '' });
    expect(stepRows(graph).every((r) => !r.follows && !r.known)).toBe(true);
    expect(stepRows(graph)[0].says).toBe('The Pega export does not state a deadline for this step.');
  });

  it.each(PARAM_SETS)("keeps a step's own deadline over the case deadline (%j)", (p) => {
    const own = isoHours(p.late);
    const nodes = [{ id: 'own', type: 'assignment', name: nextName('step'), sla: { status: 'configured', deadline: own } }, ...stepsOf(p.steps, 'not_set_on_step')];
    expect(stepRows(build({ case_service_levels: [caseLevelOf(p)] }, nodes))[0]).toMatchObject({ says: `Deadline: ${own}`, follows: false, known: true });
  });

  it.each(PARAM_SETS)('with only a stage level, does not claim the steps follow it (%j)', (p) => {
    const rows = stepRows(build({ case_service_levels: [], service_levels: { levels: [stageLevelOf(p)], levelsFound: ['stage'], precedence: null } }, stepsOf(p.steps, 'not_set_on_step')));
    expect(rows[0]).toMatchObject({ follows: false, known: false });
    expect(rows[0].says).toContain('does not say which steps it covers');
  });

  it('reads an older graph that has case_service_levels but no service_levels', () => {
    const levels = serviceLevels(build({ case_service_levels: [caseLevelOf(PARAM_SETS[1])] }));
    expect(levels.rebuild).toBe(false);
    expect(levels.items.map((l) => l.kind)).toEqual(['case']);
  });

  it('asks for the graph to be built again when it has neither field, and keeps the old step wording', () => {
    const graph = build(undefined, stepsOf(2, 'not_in_export'));
    expect(serviceLevels(graph)).toEqual({ items: [], precedence: '', rebuild: true });
    expect(stepRows(graph)[0].says).toBe('The Pega export does not state a deadline for this step.');
  });

  it('with new fields but no level found, is not a rebuild and changes no step sentence', () => {
    const graph = build({ case_service_levels: [], service_levels: { levels: [], levelsFound: [], precedence: null } });
    expect(serviceLevels(graph)).toEqual({ items: [], precedence: '', rebuild: false });
    expect(stepRows(graph).every((r) => !r.follows)).toBe(true);
  });

  it.each(PARAM_SETS)('marks the case as confirmed by you only when you gave a fact about the whole case, and says where it differs (%j)', (p) => {
    const graph = build({ case_service_levels: [caseLevelOf(p)] });
    const facts = path.join(path.dirname(graph), 'pega-operational-facts.json');
    const fact = (over: object) => JSON.stringify({ schema: 1, facts: [{ kind: 'sla', provenance: 'person', source: nextName('source'), quote: nextName('quote'), values: { deadline: isoHours(p.deadline) }, ...over }] });
    fs.writeFileSync(facts, fact({ provenance: 'document' }));
    expect(serviceLevels(graph).items[0].confirmed).toBeNull();
    fs.writeFileSync(facts, fact({ workflow: nextName('flow') }));
    expect(serviceLevels(graph).items[0].confirmed).toBeNull();
    const source = nextName('source');
    fs.writeFileSync(facts, fact({ source }));
    expect(serviceLevels(graph).items[0]).toMatchObject({ confirmed: { source, differs: [] }, needsReview: false });
    fs.writeFileSync(facts, fact({ values: { deadline: isoHours(p.deadline + 1) } }));
    expect(serviceLevels(graph).items[0]).toMatchObject({ confirmed: { differs: ['deadline'] }, needsReview: true });
  });
});

describe('which graph the facts are kept beside', () => {
  it('uses the Pega service graph before the hand-over and the BRD copy after it, the copy Stage 1 and the report read', () => {
    env = makeEnv();
    const serviceGraph = path.join(env.root, 'projects', 'loan', 'pega-to-camunda', 'output', 'graph', 'graph_results.json');
    fs.mkdirSync(path.dirname(serviceGraph), { recursive: true });
    fs.writeFileSync(serviceGraph, JSON.stringify(graphJson));
    const brd = path.join(env.root, 'brd', 'loan');
    expect(factsGraphPath(path.join(env.root, 'projects'), brd, 'loan')).toBe(serviceGraph);
    fs.mkdirSync(brd, { recursive: true });
    fs.writeFileSync(path.join(brd, 'pega-graph.json'), JSON.stringify(graphJson));
    expect(factsGraphPath(path.join(env.root, 'projects'), brd, 'loan')).toBe(path.join(brd, 'pega-graph.json'));
  });
});

describe('the routes', () => {
  function build() {
    env = makeEnv();
    env.store.create('loan', 'Loan', {});
    const settings = claudeSettings();
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([{ lines: [ev.result()] }]).impl, () => undefined, () => settings, undefined, () => []);
    const app = createApp({ cfg: { ...env.cfg, repoRoot: REPO_ROOT }, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
    const url = '/api/projects/loan/pega-facts';
    return {
      get: () => request(app).get(url).set('Host', TEST_HOST),
      post: (body: object) => request(app).post(url).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send(body),
      del: (id: string) => request(app).delete(`${url}/${id}`).set('Host', TEST_HOST).set('Origin', TEST_ORIGIN),
      graph: path.join(env.store.brdPath('loan'), 'pega-graph.json'),
    };
  }

  it('says there is nothing to add facts to when the project has no Pega graph', async () => {
    const r = build();
    expect((await r.get()).status).toBe(404);
    expect((await r.post(good)).status).toBe(404);
  });

  it('refuses a bad fact before anything runs', async () => {
    const r = build();
    fs.writeFileSync(r.graph, JSON.stringify(graphJson));
    const res = await r.post({ ...good, choice: 'colour' });
    expect(res.status).toBe(400);
    expect(fs.existsSync(path.join(path.dirname(r.graph), 'pega-operational-facts.json'))).toBe(false);
  });

  it.runIf(findPython(REPO_ROOT).found !== null)('saves a fact through the tool as needing review, lists it, and removes it', async () => {
    const r = build();
    fs.writeFileSync(r.graph, JSON.stringify(graphJson));
    const attack = '--delete F1; rm -rf / $(whoami)';
    const saved = await r.post({ ...good, quote: attack });
    expect(saved.status).toBe(201);
    expect(saved.body.facts).toHaveLength(1);
    expect(saved.body.facts[0]).toMatchObject({ id: 'F1', word: 'Service level', summary: 'Deadline: 2 days', where: 'Request › Review', from: 'A document', quote: attack, needsReview: true, refused: false });
    expect(saved.body.steps).toHaveLength(4);
    expect(JSON.parse(fs.readFileSync(r.graph, 'utf-8'))).toEqual(graphJson);
    expect((await r.get()).body.facts).toHaveLength(1);
    expect((await r.del('F9')).status).toBe(404);
    expect((await r.del('..%2Fx')).status).toBe(404);
    const gone = await r.del('F1');
    expect(gone.status).toBe(200);
    expect(gone.body.facts).toEqual([]);
  });

  it('lists a fact that fails the rules as refused, never as a fact', () => {
    env = makeEnv();
    const graph = path.join(env.root, 'graph.json');
    fs.writeFileSync(graph, '{}');
    fs.writeFileSync(path.join(env.root, 'pega-operational-facts.json'), JSON.stringify({ schema: 1, facts: [{ kind: 'sla', provenance: 'person', source: 'ab', quote: '', values: {} }, 'junk'] }));
    expect(readFacts(graph).map((f) => f.refused)).toEqual([true, true]);
  });
});
