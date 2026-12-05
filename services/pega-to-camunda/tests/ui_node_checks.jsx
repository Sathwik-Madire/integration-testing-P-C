// Runtime checks of the GENERATED React/SurveyJS/Camunda code. Bundled by run_tests.py with esbuild; OUT is replaced.
// Prints one JSON object: { checks: [{name, ok, detail}] }.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { Model } from 'survey-core';
import { registerPegaFunctions, toSurveyData, fromSurveyData, computeScore } from 'OUT/questionnaires/react/surveyRuntime.js';
import { FORMS } from 'OUT/questionnaires/react/forms/index.js';
import QuestionnaireForm from 'OUT/questionnaires/react/QuestionnaireForm.jsx';
import TaskFormPage from 'OUT/questionnaires/react/TaskFormPage.jsx';
import { createCamundaClient } from 'OUT/questionnaires/react/camundaClient.js';
import ReportChart, { shapeData } from 'OUT/reports/react/ReportChart.jsx';
import ReportTable from 'OUT/reports/react/ReportTable.jsx';
import ReportView from 'OUT/reports/react/ReportView.jsx';
import { REPORTS, CASE_STATUSES } from 'OUT/reports/react/reports/index.js';
import { toPositional } from 'OUT/reports/server/reportsRouter.mjs';
import PortalApp from 'OUT/portals/react/PortalApp.jsx';
import { AuthProvider } from 'OUT/portals/react/AuthContext.jsx';
import portalConfig from 'OUT/portals/react/portalConfig.js';
import { EMAILS, subjectFor } from 'OUT/correspondence/emails/index.js';
import MailPreview from 'OUT/correspondence/emails/MailPreview.jsx';
import { renderEmail, resolveRecipient } from 'OUT/correspondence/worker/renderEmail.mjs';
import samples from 'OUT/correspondence/samples.json';

const checks = [];
const check = (name, fn) => {
  try { const d = fn(); checks.push({ name, ok: d !== false, detail: d === false ? 'returned false' : (d === true || d === undefined ? '' : String(d)) }); }
  catch (e) { checks.push({ name, ok: false, detail: String(e && e.stack || e).slice(0, 600) }); }
};
const acheck = async (name, fn) => {
  try { const d = await fn(); checks.push({ name, ok: d !== false, detail: d === true || d === undefined ? '' : String(d) }); }
  catch (e) { checks.push({ name, ok: false, detail: String(e && e.stack || e).slice(0, 600) }); }
};
const assert = (c, msg) => { if (!c) throw new Error(msg); };

registerPegaFunctions();

// ---------------------------------------------------------------- SurveyJS forms
for (const [id, json] of Object.entries(FORMS)) {
  check(`survey loads: ${id}`, () => {
    const m = new Model(json);
    const errs = (m.jsonErrors || []).map((e) => e.message || String(e));
    assert(!errs.length, `jsonErrors: ${errs.join('; ')}`);
    const qs = m.getAllQuestions();
    assert(qs.length > 0, 'no questions');
    for (const q of qs) for (const k of ['visibleIf', 'enableIf', 'requiredIf']) if (q[k]) m.runExpression(q[k]);
    return `${qs.length} questions`;
  });
  check(`survey renders (React SSR): ${id}`, () => {
    try {
      const html = renderToStaticMarkup(<QuestionnaireForm json={json} variables={{}} />);
      assert(html.length > 100, 'empty render');
      return 'rendered';
    } catch (e) {
      // SurveyJS dropdown/tagbox widgets read settings.environment (a browser DOM) while rendering; Node SSR has none.
      if (/settings\.environment/.test(String(e))) return 'BROWSER-ONLY: dropdown widget needs a DOM (model + logic validated above)';
      throw e;
    }
  });
}
if (FORMS.ApplicantDetails) {
  check('fixture: When rule IsAdult drives Consent visibility', () => {
    const m = new Model(FORMS.ApplicantDetails);
    m.data = { Age: 18 }; assert(m.getQuestionByName('Consent').isVisible, 'adult should see Consent');
    m.data = { Age: 10 }; assert(!m.getQuestionByName('Consent').isVisible, 'child must not see Consent');
    m.data = { Country: 'US', Age: 30 }; assert(m.getQuestionByName('Notes').isVisible, 'US 30 sees Notes');
    m.data = { Country: 'IN', Age: 30 }; assert(!m.getQuestionByName('Notes').isVisible, 'IN hides Notes');
    m.data = { Country: 'IN' }; assert(m.getQuestionByName('Amount').isRequired, 'Amount required for IN');
  });
  check('fixture: nested page variables round-trip (Address.Street)', () => {
    const d = toSurveyData(FORMS.ApplicantDetails, { Name: 'A', Address: { Street: 'Main 1', City: 'X' } });
    assert(d['Address.Street'] === 'Main 1', JSON.stringify(d));
    const back = fromSurveyData(d);
    assert(back.Address.City === 'X' && back.Name === 'A', JSON.stringify(back));
  });
}
if (FORMS.LegacyApplicant) {
  check('fixture: legacy When on boolean property', () => {
    const m = new Model(FORMS.LegacyApplicant);
    m.data = { Consent: true }; assert(m.getQuestionByName('Consent').isVisible, 'visible when true');
    m.data = { Consent: false }; assert(!m.getQuestionByName('Consent').isVisible, 'hidden when false');
  });
}
if (FORMS.HealthPage) {
  check('fixture: PegaQ scores', () => {
    assert(computeScore(FORMS.HealthPage, { Smoker: 'Y' }) === 5, 'Y should score 5');
    assert(computeScore(FORMS.HealthPage, { Smoker: 'N' }) === 0, 'N should score 0');
  });
}
check('TaskFormPage renders loading state', () => renderToStaticMarkup(<TaskFormPage camunda={{}} taskId="1" />).includes('Loading'));

// ---------------------------------------------------------------- Camunda client request shapes
const fakeFetch = (log, reply) => async (url, opt) => { log.push({ url, method: opt.method, body: opt.body ? JSON.parse(opt.body) : undefined });
  return { ok: true, status: 200, json: async () => reply(url), text: async () => '' }; };
await acheck('camunda7 client: list/complete/start request shapes', async () => {
  const log = [];
  const c = createCamundaClient({ version: 7, baseUrl: '/engine-rest', fetchImpl: fakeFetch(log, (u) => (u.includes('/task?') ? [{ id: 't1', name: 'Review', formKey: 'surveyjs:MakerReview' }] : {})) });
  const tasks = await c.listTasks({ candidateGroups: ['maker-hsbc', 'checker-hsbc'] });
  assert(tasks[0].formKey === 'surveyjs:MakerReview', 'formKey');
  assert(log[0].url === '/engine-rest/task?candidateGroups=maker-hsbc%2Cchecker-hsbc&includeAssignedTasks=true', log[0].url);
  await c.completeTask('t1', { ValidationOutcome: 'Valid', Amount: 12.5, Count: 3, Ok: true, Page: { a: 1 } });
  const v = log[1].body.variables;
  assert(log[1].url === '/engine-rest/task/t1/complete' && log[1].method === 'POST', log[1].url);
  assert(v.ValidationOutcome.type === 'String' && v.Amount.type === 'Double' && v.Count.type === 'Integer' && v.Ok.type === 'Boolean' && v.Page.type === 'Json', JSON.stringify(v));
  await c.startProcess('PaymentApplication', { a: 'x' }, 'BK1');
  assert(log[2].url === '/engine-rest/process-definition/key/PaymentApplication/start' && log[2].body.businessKey === 'BK1', log[2].url);
});
await acheck('camunda8 client: list/complete/start request shapes', async () => {
  const log = [];
  const c = createCamundaClient({ version: 8, baseUrl: '/camunda', fetchImpl: fakeFetch(log, (u) => (u.endsWith('/search') ? { items: [{ userTaskKey: 42, name: 'Review', externalFormReference: 'surveyjs:MakerReview' }] } : {})) });
  const tasks = await c.listTasks({ candidateGroups: ['maker-hsbc'], assignee: 'u1' });
  assert(tasks.length === 1 && tasks[0].formKey === 'surveyjs:MakerReview' && tasks[0].id === '42', JSON.stringify(tasks));
  assert(log[0].url === '/camunda/v2/user-tasks/search' && log[0].body.filter.assignee === 'u1' && log[1].body.filter.candidateGroup === 'maker-hsbc', JSON.stringify(log));
  await c.completeTask('42', { ValidationOutcome: 'Valid' });
  assert(log[2].url === '/camunda/v2/user-tasks/42/completion' && log[2].body.variables.ValidationOutcome === 'Valid', JSON.stringify(log[2]));
  await c.startProcess('PaymentApplication', { a: 1 });
  assert(log[3].url === '/camunda/v2/process-instances' && log[3].body.processDefinitionId === 'PaymentApplication', JSON.stringify(log[3]));
});

// ---------------------------------------------------------------- Reports
const MARK = { bar: 'recharts-bar-rectangle', combo: 'recharts-bar-rectangle', line: 'recharts-line-curve', spark: 'recharts-line-curve',
  area: 'recharts-area', pie: 'recharts-pie-sector', donut: 'recharts-pie-sector', funnel: 'recharts-funnel-trapezoid', gauge: 'recharts-radial-bar', scatter: 'recharts-scatter' };
function rowsFor(spec) {
  const cats = ['A', 'B', 'C'];
  const series = spec.chart && spec.chart.series_by ? (CASE_STATUSES.length ? CASE_STATUSES.slice(0, 2) : ['S1', 'S2']) : [null];
  const rows = [];
  for (const c of cats) for (const s of series) {
    const r = {};
    (spec.group_by || []).forEach((g, i) => { r[g.key] = i === 0 ? c : s; });
    (spec.aggregates || []).forEach((a, i) => { r[a.key] = 10 * (i + 1) + rows.length; });
    (spec.columns || []).forEach((col) => { r[col.key] = `${col.key}-${rows.length}`; });
    rows.push(r);
  }
  return rows;
}
for (const [id, spec] of Object.entries(REPORTS)) {
  const rows = rowsFor(spec);
  check(`report table renders: ${id}`, () => {
    const html = renderToStaticMarkup(<ReportTable spec={spec} rows={rows} />);
    const first = (spec.kind === 'summary' ? [...spec.group_by, ...spec.aggregates] : spec.columns.filter((c) => !c.hidden))[0];
    assert(!first || html.includes(first.label.replace(/&/g, '&amp;')), `missing header ${first && first.label}`);
  });
  if (spec.chart && spec.chart.kind !== 'table' && spec.kind === 'summary') {
    check(`report chart draws marks: ${id} (${spec.chart.kind}${spec.chart.series_by ? ', by ' + spec.chart.series_by : ''})`, () => {
      const html = renderToStaticMarkup(<ReportChart spec={spec} rows={rows} seriesOrder={CASE_STATUSES} width={640} height={300} />);
      const mark = MARK[spec.chart.kind];
      const n = (html.match(new RegExp(mark, 'g')) || []).length;
      assert(html.includes('<svg') && n > 0, `no ${mark} in output (${html.length} chars)`);
      const shaped = shapeData(spec, rows, CASE_STATUSES);
      return `${n} marks, ${shaped.series.length} series`;
    });
    check(`report view chartMode=always: ${id}`, () => renderToStaticMarkup(<ReportView spec={spec} rows={rows} chartMode="always" chartWidth={500} />).includes('<svg'));
  }
}
check('report API placeholder conversion keeps ::casts and quoted text', () => {
  const q = toPositional("SELECT x::date FROM t WHERE a = :p AND b = ':nope' AND c > :q AND d = :p", { p: 1, q: 2 });
  assert(q.text === "SELECT x::date FROM t WHERE a = $1 AND b = ':nope' AND c > $2 AND d = $1", q.text);
  assert(JSON.stringify(q.values) === '[1,2]', JSON.stringify(q.values));
});

// ---------------------------------------------------------------- Portal
for (const p of portalConfig.portals) {
  if (!p.roles.length || !p.navigation.length) continue;
  check(`portal renders for its role: ${p.id}`, () => {
    const user = { id: 'u1', roles: [p.roles[0]], groups: [] };
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/${p.id}${p.navigation[0].path}`]}>
        <AuthProvider user={user}><PortalApp config={portalConfig} camunda={{ listTasks: async () => [] }} /></AuthProvider>
      </MemoryRouter>);
    for (const n of p.navigation) assert(html.includes(n.label.replace(/&/g, '&amp;')), `nav ${n.label} missing`);
    return `${p.navigation.length} nav items`;
  });
  check(`portal denies other roles: ${p.id}`, () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/${p.id}${p.navigation[0].path}`]}>
        <AuthProvider user={{ id: 'x', roles: ['nobody'], groups: [] }}><PortalApp config={portalConfig} camunda={{}} /></AuthProvider>
      </MemoryRouter>);
    assert(html.includes('do not have access'), 'should be denied');
  });
}

// ---------------------------------------------------------------- E-mails + worker
for (const [id, e] of Object.entries(EMAILS)) {
  const s = samples[id] || { data: {}, params: {} };
  check(`email preview + subject: ${id}`, () => {
    const html = renderToStaticMarkup(<MailPreview id={id} data={s.data} params={s.params} />);
    assert(html.includes('Subject:'), 'no subject line');
    return subjectFor(id, s.data, s.params);
  });
  check(`worker renderEmail: ${id}`, () => {
    const m = renderEmail(id, s.data, s.params);
    assert(m.html.length > 0 && m.text.length > 0 && m.subject, 'empty mail');
    const anyValue = JSON.stringify(s.data).match(/«[^»]+»/);
    assert(!anyValue || m.html.includes(anyValue[0]) || m.text.includes(anyValue[0]), `merge value ${anyValue && anyValue[0]} not rendered`);
  });
}
check('worker resolveRecipient: literal / variable / party role', () => {
  assert(resolveRecipient({ to: 'a@b.c' }, {}) === 'a@b.c');
  assert(resolveRecipient({ toVariable: 'Customer.Email' }, { Customer: { Email: 'x@y.z' } }) === 'x@y.z');
  assert(resolveRecipient({ toPartyRole: 'Customer' }, { pyWorkParty: { Customer: { pyEmail1: 'p@q.r' } } }) === 'p@q.r');
});

console.log(JSON.stringify({ checks }));
