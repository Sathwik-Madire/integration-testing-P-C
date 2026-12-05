/**
 * Model contract: what the stages built on the BPMN/DMN/forms actually consume from them.
 *
 * `contractOf(files)` reads the model files of one saved version and returns a deterministic contract:
 *   { schema, categories: { processes, jobs, variables, forms, decisions, messages, errors, structure, other } }
 * Each category maps a readable item key to a digest (a set item has an empty digest). `diffContracts(a, b)` lists the items that were
 * added (+), removed (-) or changed (~), per category. The engine marks a downstream stage stale only when a category it consumes changed
 * (generation-state/engine.js, "impact-based staleness").
 *
 * The contract is a deliberately wide net, never a narrow one:
 *   - `structure` holds every element of every model (type, attributes, extension content, expression text, flow wiring) EXCEPT what is
 *     provably cosmetic: labels (`name` of BPMN/DMN model elements), documentation, diagram coordinates, modeler/exporter stamps.
 *   - variable names are every identifier found in an expression (a superset), plus the explicit mapping targets and form field keys.
 *   - a file that is not a model this module understands is an `other` item, which every stage consumes.
 * Anything this module cannot read throws; the engine then falls back to marking every downstream stage stale (the old behaviour).
 * No npm dependencies: it carries a small XML reader.
 */
const crypto = require('crypto');
const path = require('path');

const CONTRACT_SCHEMA = 1;
const CATEGORIES = ['processes', 'jobs', 'variables', 'forms', 'decisions', 'messages', 'errors', 'structure', 'other'];

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

// ---- a small, strict XML reader (elements, attributes, text; comments, CDATA, PIs and DOCTYPE are skipped) ----

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
const decode = (s) => s.replace(/&(lt|gt|amp|quot|apos);|&#(\d+);|&#x([0-9a-fA-F]+);/g, (m, _n, dec, hex) => (dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[m]));

function parseXml(text) {
  const src = String(text).replace(/^﻿/, '');
  let i = 0;
  const root = { name: '#root', attrs: {}, children: [], text: '', ns: { xml: 'http://www.w3.org/XML/1998/namespace' } };
  const stack = [root];
  const fail = (msg) => { throw new Error(`XML parse error at ${i}: ${msg}`); };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const cur = stack[stack.length - 1];
    if (lt === -1) { cur.text += decode(src.slice(i)); break; }
    if (lt > i) cur.text += decode(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i + 4); if (e === -1) fail('unterminated comment'); i = e + 3; continue; }
    if (src.startsWith('<![CDATA[', i)) { const e = src.indexOf(']]>', i + 9); if (e === -1) fail('unterminated CDATA'); cur.text += src.slice(i + 9, e); i = e + 3; continue; }
    if (src.startsWith('<?', i)) { const e = src.indexOf('?>', i + 2); if (e === -1) fail('unterminated processing instruction'); i = e + 2; continue; }
    if (src.startsWith('<!', i)) { const e = src.indexOf('>', i + 2); if (e === -1) fail('unterminated declaration'); i = e + 1; continue; }
    if (src.startsWith('</', i)) {
      const e = src.indexOf('>', i + 2); if (e === -1) fail('unterminated end tag');
      const name = src.slice(i + 2, e).trim();
      if (stack.length < 2 || stack[stack.length - 1].qname !== name) fail(`unexpected </${name}>`);
      stack.pop(); i = e + 1; continue;
    }
    // start tag
    let j = i + 1;
    while (j < src.length && !/[\s/>]/.test(src[j])) j++;
    const qname = src.slice(i + 1, j);
    if (!qname) fail('empty tag name');
    const attrs = {};
    for (;;) {
      while (j < src.length && /\s/.test(src[j])) j++;
      if (j >= src.length) fail('unterminated start tag');
      if (src[j] === '>' || src[j] === '/') break;
      let k = j;
      while (k < src.length && !/[\s=/>]/.test(src[k])) k++;
      const an = src.slice(j, k);
      while (k < src.length && /\s/.test(src[k])) k++;
      if (src[k] !== '=') fail(`attribute '${an}' has no value`);
      k++;
      while (k < src.length && /\s/.test(src[k])) k++;
      const q = src[k];
      if (q !== '"' && q !== "'") fail(`attribute '${an}' is not quoted`);
      const end = src.indexOf(q, k + 1);
      if (end === -1) fail('unterminated attribute value');
      attrs[an] = decode(src.slice(k + 1, end));
      j = end + 1;
    }
    let selfClose = false;
    if (src[j] === '/') { selfClose = true; j++; }
    if (src[j] !== '>') fail('malformed start tag');
    i = j + 1;
    const ns = Object.create(cur.ns);
    for (const [a, v] of Object.entries(attrs)) {
      if (a === 'xmlns') ns[''] = v;
      else if (a.startsWith('xmlns:')) ns[a.slice(6)] = v;
    }
    const colon = qname.indexOf(':');
    const prefix = colon === -1 ? '' : qname.slice(0, colon);
    const el = { qname, name: colon === -1 ? qname : qname.slice(colon + 1), prefix, ns, nsUri: ns[prefix] || '', attrs, children: [], text: '' };
    el.attrs = {};
    for (const [a, v] of Object.entries(attrs)) {
      if (a === 'xmlns' || a.startsWith('xmlns:')) continue;
      const ac = a.indexOf(':');
      // Attributes are keyed `{nsUri}local` when prefixed, so a changed prefix alone is not a change.
      el.attrs[ac === -1 ? a : `{${ns[a.slice(0, ac)] || a.slice(0, ac)}}${a.slice(ac + 1)}`] = v;
    }
    cur.children.push(el);
    if (!selfClose) stack.push(el);
  }
  if (stack.length !== 1) throw new Error(`XML parse error: <${stack[stack.length - 1].qname}> is not closed`);
  const top = root.children.filter((c) => c.qname);
  if (top.length !== 1) throw new Error('XML parse error: expected one root element');
  return top[0];
}

// ---- expressions: every identifier in a FEEL or JUEL expression (strings removed), a superset of the variables it reads ----

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
function identifiers(expr) {
  if (typeof expr !== 'string') return [];
  const stripped = expr.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
  return stripped.match(IDENT) || [];
}

// ---- BPMN ----

const NS_BPMN = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
const NS_BPMNDI = 'http://www.omg.org/spec/BPMN/20100524/DI';
const NS_DC = 'http://www.omg.org/spec/DD/20100524/DC';
const NS_DI = 'http://www.omg.org/spec/DD/20100524/DI';
const NS_ZEEBE = 'http://camunda.org/schema/zeebe/1.0';
const NS_CAMUNDA = 'http://camunda.org/schema/1.0/bpmn';
const NS_DMN = ['https://www.omg.org/spec/DMN/20191111/MODEL/', 'http://www.omg.org/spec/DMN/20151101/dmn.xsd', 'http://www.omg.org/spec/DMN/20180521/MODEL/', 'https://www.omg.org/spec/DMN/20191111/MODEL/'];
// BPMN elements whose `name` is the thing other code refers to; everywhere else in the BPMN model namespace `name` is a label.
const BPMN_NAME_IS_DATA = new Set(['message', 'signal', 'error', 'escalation']);
const BPMN_ARTIFACTS = new Set(['documentation', 'textAnnotation', 'association', 'group', 'category', 'categoryValue']);
// Attributes that a modeler rewrites on every save or that only decorate the diagram.
const COSMETIC_ATTRS = new Set(['exporter', 'exporterVersion', 'modelerTemplateIcon']);
const cosmeticAttr = (k) => COSMETIC_ATTRS.has(k.replace(/^\{[^}]*\}/, ''));

const canonText = (t) => String(t).replace(/\s+/g, ' ').trim();
const canonAttrs = (el, dropName) => Object.keys(el.attrs).filter((k) => !cosmeticAttr(k) && !(dropName && k === 'name')).sort().map((k) => `${k}=${el.attrs[k]}`).join('|');
const attr = (el, name) => {
  if (name in el.attrs) return el.attrs[name];
  const suffix = `}${name}`;
  const k = Object.keys(el.attrs).find((x) => x.endsWith(suffix));
  return k === undefined ? undefined : el.attrs[k];
};

function newCats() {
  const c = {};
  for (const n of CATEGORIES) c[n] = {};
  return c;
}
const put = (cats, cat, key, value = '') => { cats[cat][key] = typeof value === 'string' ? value : String(value); };
const addVars = (cats, expr) => { for (const id of identifiers(expr)) put(cats, 'variables', `var:${id}`); };
const addVar = (cats, name) => { if (name) put(cats, 'variables', `var:${name}`); };

function bpmnContract(root, cats, file) {
  if (root.name !== 'definitions') throw new Error(`${file}: not a BPMN definitions document`);
  const messages = new Map();
  const errors = new Map();
  for (const c of root.children) {
    if (c.name === 'message') messages.set(attr(c, 'id'), c);
    if (c.name === 'error') errors.set(attr(c, 'id'), c);
  }
  const walk = (el, parentKey, idx) => {
    if (el.nsUri === NS_BPMNDI || el.nsUri === NS_DC || el.nsUri === NS_DI) return;
    const isBpmn = el.nsUri === NS_BPMN;
    if (isBpmn && BPMN_ARTIFACTS.has(el.name)) return;
    const id = attr(el, 'id');
    const key = id ? `${el.name}#${id}` : `${parentKey}/${el.name}[${idx}]`;
    const dropName = isBpmn && !BPMN_NAME_IS_DATA.has(el.name);
    const text = el.children.length === 0 ? canonText(el.text) : '';
    put(cats, 'structure', `struct:${key}`, sha(`${parentKey}\n${el.nsUri}|${el.name}|${canonAttrs(el, dropName)}|${text}`));
    classifyBpmn(el, cats, messages, errors, file);
    const seen = {};
    el.children.forEach((c) => { seen[c.name] = (seen[c.name] || 0); walk(c, key, seen[c.name]++); });
  };
  root.children.forEach((c, i) => walk(c, 'definitions', i));
}

function classifyBpmn(el, cats, messages, errors, file) {
  const id = attr(el, 'id');
  const ns = el.nsUri;
  const a = (n) => attr(el, n);
  if (ns === NS_BPMN) {
    switch (el.name) {
      case 'process': put(cats, 'processes', `process:${id}`); break;
      case 'callActivity': { const t = a('calledElement'); if (t) put(cats, 'processes', `calls:${t}`); break; }
      case 'message': if (a('name')) put(cats, 'messages', `message:${a('name')}`); break;
      case 'signal': if (a('name')) put(cats, 'messages', `signal:${a('name')}`); break;
      case 'escalation': put(cats, 'errors', `escalation:${a('escalationCode') || a('name') || id}`); break;
      case 'error': put(cats, 'errors', `error:${a('errorCode') || a('name') || id}`); break;
      case 'messageEventDefinition': { const m = messages.get(a('messageRef')); if (m && a('messageRef')) put(cats, 'messages', `uses-message:${a('name') || attr(m, 'name') || a('messageRef')}`); break; }
      case 'errorEventDefinition': { const e = errors.get(a('errorRef')); if (e) put(cats, 'errors', `catches-error:${attr(e, 'errorCode') || attr(e, 'name') || a('errorRef')}`); break; }
      case 'conditionExpression': addVars(cats, el.text); break;
      case 'multiInstanceLoopCharacteristics': for (const k of ['collection', 'elementVariable']) addVars(cats, a(k)); break;
      case 'userTask': put(cats, 'forms', `usertask:${id}`, sha(canonAttrs(el, true))); break;
      case 'itemDefinition': break;
      default: break;
    }
    if (['serviceTask', 'sendTask', 'businessRuleTask', 'scriptTask', 'task', 'userTask', 'receiveTask', 'manualTask'].includes(el.name)) {
      for (const k of ['delegateExpression', 'class', 'expression', 'topic', 'decisionRef', 'formKey', 'formRef', 'resultVariable', 'assignee', 'candidateGroups', 'candidateUsers']) {
        const v = a(k);
        if (v === undefined) continue;
        if (k === 'topic') put(cats, 'jobs', `job:topic:${v}`);
        else if (k === 'delegateExpression' || k === 'class' || k === 'expression') { put(cats, 'jobs', `delegate:${v}`); addVars(cats, v); }
        else if (k === 'decisionRef') put(cats, 'decisions', `decision:${v}`);
        else if (k === 'formKey' || k === 'formRef') put(cats, 'forms', `form:${v}`);
        else if (k === 'resultVariable') addVar(cats, v);
        else put(cats, 'forms', `usertask:${id}#${k}`, v);
      }
    }
    return;
  }
  if (ns === NS_ZEEBE) {
    const parent = el;
    switch (el.name) {
      case 'taskDefinition': if (a('type')) put(cats, 'jobs', `job:${a('type')}`); if (a('retries')) addVars(cats, a('retries')); break;
      case 'executionListener': case 'taskListener': if (a('type')) put(cats, 'jobs', `job:${a('type')}`); break;
      case 'header': if (a('key')) put(cats, 'jobs', `jobheader:${a('key')}`, sha(String(a('value')))); break;
      case 'input': case 'output': addVar(cats, a('target')); addVars(cats, a('source')); addVars(cats, a('target')); break;
      case 'calledDecision': if (a('decisionId')) put(cats, 'decisions', `decision:${a('decisionId')}`); addVar(cats, a('resultVariable')); break;
      case 'calledElement': if (a('processId')) put(cats, 'processes', `calls:${a('processId')}`); break;
      case 'formDefinition': for (const k of ['formId', 'formKey', 'externalReference']) if (a(k)) put(cats, 'forms', `form:${a(k)}`); break;
      case 'userTask': put(cats, 'forms', `zeebe-usertask:${attr(parent, 'id') || ''}`); break;
      case 'assignmentDefinition': for (const k of ['assignee', 'candidateGroups', 'candidateUsers']) if (a(k)) put(cats, 'forms', `assignment:${k}`, sha(String(a(k)))); break;
      case 'subscription': if (a('correlationKey')) { addVars(cats, a('correlationKey')); put(cats, 'messages', 'correlation', sha(a('correlationKey'))); } break;
      case 'loopCharacteristics': for (const k of ['inputCollection', 'inputElement', 'outputCollection', 'outputElement', 'outputExpression']) { addVars(cats, a(k)); } break;
      case 'script': addVars(cats, a('expression')); addVar(cats, a('resultVariable')); break;
      case 'userTaskForm': throw_if_json(el, cats, a('id') || attr(el, 'id'), file); break;
      default: break;
    }
    return;
  }
  if (ns === NS_CAMUNDA) {
    switch (el.name) {
      case 'inputParameter': case 'outputParameter': addVar(cats, a('name')); addVars(cats, el.text); break;
      case 'in': case 'out': addVar(cats, a('target')); addVar(cats, a('source')); addVars(cats, a('sourceExpression')); addVars(cats, a('variables')); break;
      case 'formProperty': addVar(cats, a('id')); put(cats, 'forms', `formfield:generated:${a('id')}`, sha(`${a('type')}|${a('required')}|${a('readable')}|${a('writable')}`)); break;
      case 'executionListener': case 'taskListener': for (const k of ['class', 'delegateExpression', 'expression']) if (a(k)) { put(cats, 'jobs', `delegate:${a(k)}`); addVars(cats, a(k)); } break;
      case 'errorEventDefinition': if (a('errorRef')) put(cats, 'errors', `external-task-error:${a('errorRef')}`); break;
      default: break;
    }
  }
}

function throw_if_json(el, cats, formId, file) {
  // An embedded Camunda form (JSON in the element text) is read like a .form file; unreadable JSON makes the whole contract unknown.
  let json;
  try { json = JSON.parse(el.text); } catch (e) { throw new Error(`${file}: embedded form ${formId} is not valid JSON (${e.message})`); }
  formContractFrom(json, cats, `embedded:${formId}`);
}

// ---- Camunda Forms (.form) ----

const FORM_COSMETIC = new Set(['label', 'description', 'text', 'layout', 'id', 'placeholder', 'tooltip', 'properties', 'subtitle', 'title', 'height', 'alt']);
function canonFormComponent(c) {
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) if (!FORM_COSMETIC.has(k)) o[k] = clean(v[k]); return o; }
    return v;
  };
  const { components, ...rest } = c;
  return JSON.stringify(clean(rest));
}
function formContractFrom(json, cats, formId) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.components)) throw new Error(`form ${formId}: no components list`);
  put(cats, 'forms', `form:${formId}`);
  const walk = (list) => {
    for (const c of list) {
      if (!c || typeof c !== 'object') throw new Error(`form ${formId}: malformed component`);
      const key = c.key;
      if (key) { put(cats, 'forms', `formfield:${formId}:${key}`, sha(canonFormComponent(c))); addVar(cats, String(key).split('.')[0]); }
      else put(cats, 'forms', `formcomponent:${formId}:${c.type || '?'}`, sha(canonFormComponent(c)));
      for (const k of ['valuesExpression']) if (typeof c[k] === 'string') addVars(cats, c[k]);
      if (c.conditional && typeof c.conditional.hide === 'string') addVars(cats, c.conditional.hide);
      for (const k of ['validate']) if (c[k] && typeof c[k] === 'object') for (const v of Object.values(c[k])) if (typeof v === 'string' && v.startsWith('=')) addVars(cats, v);
      if (Array.isArray(c.components)) walk(c.components);
    }
  };
  walk(json.components);
  put(cats, 'structure', `struct:form:${formId}`, sha(JSON.stringify(json.components.map(canonFormComponent))));
}
function formContract(text, cats, file) {
  let json;
  try { json = JSON.parse(String(text).replace(/^﻿/, '')); } catch (e) { throw new Error(`${file}: not valid JSON (${e.message})`); }
  formContractFrom(json, cats, json.id || path.basename(file, path.extname(file)));
}

// ---- DMN ----

const DMN_NAME_IS_LABEL = new Set(['definitions', 'decision', 'inputData', 'knowledgeSource', 'businessKnowledgeModel', 'decisionService', 'itemDefinition']);
function dmnContract(root, cats, file) {
  if (root.name !== 'definitions') throw new Error(`${file}: not a DMN definitions document`);
  const walk = (el, parentKey, idx) => {
    if (/dmndi|\/DMNDI\/|\/DI\/|\/DC\//i.test(el.nsUri) || el.name === 'description' || el.name === 'extensionElements' && el.children.length === 0) return;
    const id = attr(el, 'id');
    const key = id ? `${el.name}#${id}` : `${parentKey}/${el.name}[${idx}]`;
    const dropName = DMN_NAME_IS_LABEL.has(el.name);
    const dropLabel = el.name === 'input' || el.name === 'output';
    const attrs = Object.keys(el.attrs).filter((k) => !cosmeticAttr(k) && !(dropName && k === 'name') && !(dropLabel && k === 'label')).sort().map((k) => `${k}=${el.attrs[k]}`).join('|');
    const text = el.children.length === 0 ? canonText(el.text) : '';
    put(cats, 'structure', `struct:dmn:${key}`, sha(`${parentKey}\n${el.name}|${attrs}|${text}`));
    if (el.name === 'decision' && id) put(cats, 'decisions', `decision:${id}`);
    if (el.name === 'output' && attr(el, 'name')) { addVar(cats, attr(el, 'name')); put(cats, 'decisions', `output:${attr(el, 'name')}`); }
    if (el.name === 'inputData' && attr(el, 'name')) addVar(cats, attr(el, 'name'));
    if (el.name === 'text' && parentKey.includes('inputExpression')) addVars(cats, el.text);
    if (el.name === 'text' && /literalExpression/.test(parentKey)) addVars(cats, el.text);
    const seen = {};
    el.children.forEach((c) => { seen[c.name] = seen[c.name] || 0; walk(c, key, seen[c.name]++); });
  };
  root.children.forEach((c, i) => walk(c, 'definitions', i));
}

// ---- entry point ----

const isDmn = (root) => NS_DMN.includes(root.nsUri) || /\/DMN\//i.test(root.nsUri) || /dmn/i.test(root.nsUri);

/**
 * files: [{ path: <project path, used only to name the item>, text: <file content as a string or Buffer> }]
 * Throws when any file is unreadable; the caller treats a throw as "contract unknown".
 */
function contractOf(files) {
  const cats = newCats();
  for (const f of files) {
    const ext = path.extname(f.path).toLowerCase();
    const text = Buffer.isBuffer(f.text) ? f.text.toString('utf-8') : String(f.text);
    if (ext === '.bpmn') bpmnContract(parseXml(text), cats, f.path);
    else if (ext === '.dmn') {
      const root = parseXml(text);
      if (!isDmn(root)) throw new Error(`${f.path}: not a DMN document`);
      dmnContract(root, cats, f.path);
    } else if (ext === '.form') formContract(text, cats, f.path);
    else put(cats, 'other', `file:${f.path.replace(/\\/g, '/')}`, sha(text));
  }
  return { schema: CONTRACT_SCHEMA, categories: cats };
}

function canonical(contract) {
  const out = {};
  for (const n of CATEGORIES) out[n] = Object.fromEntries(Object.entries(contract.categories[n] || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return JSON.stringify({ schema: contract.schema, categories: out });
}
const contractSha256 = (contract) => crypto.createHash('sha256').update(canonical(contract)).digest('hex');

/** { category: ['+key', '-key', '~key', ...] } for the categories that differ. */
function diffContracts(a, b) {
  const out = {};
  if (a.schema !== CONTRACT_SCHEMA || b.schema !== CONTRACT_SCHEMA) throw new Error('contract schema mismatch');
  for (const n of CATEGORIES) {
    const x = a.categories[n] || {};
    const y = b.categories[n] || {};
    const d = [];
    for (const k of Object.keys(y)) { if (!(k in x)) d.push(`+${k}`); else if (x[k] !== y[k]) d.push(`~${k}`); }
    for (const k of Object.keys(x)) if (!(k in y)) d.push(`-${k}`);
    if (d.length) out[n] = d.sort();
  }
  return out;
}

module.exports = { CONTRACT_SCHEMA, CATEGORIES, contractOf, contractSha256, diffContracts, parseXml, identifiers };
