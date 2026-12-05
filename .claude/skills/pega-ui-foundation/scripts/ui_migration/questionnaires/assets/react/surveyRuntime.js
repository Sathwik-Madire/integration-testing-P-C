// Runtime helpers for SurveyJS forms generated from Pega (no React dependency - usable in tests and workers).
import { FunctionFactory, Serializer } from 'survey-core';

// Pega "starts with" / "ends with" conditions have no SurveyJS operator; the converter emits these functions.
// pegaScores (answer -> score from Pega Survey questions) is declared so SurveyJS keeps it without JSON errors.
let registered = false;
export function registerPegaFunctions() {
  if (registered) return;
  registered = true;
  if (!Serializer.findProperty('question', 'pegaScores')) {
    Serializer.addProperty('question', { name: 'pegaScores', visible: false, isSerializable: true });
  }
  FunctionFactory.Instance.register('pegaStartsWith', (p) => String(p[0] ?? '').startsWith(String(p[1] ?? '')));
  FunctionFactory.Instance.register('pegaEndsWith', (p) => String(p[0] ?? '').endsWith(String(p[1] ?? '')));
}

// Pega properties can be nested (.Customer.Address.City). Questions are named with the dotted path;
// Camunda variables stay nested objects. These two functions convert between the two shapes.
export function questionNames(json) {
  const names = [];
  const walk = (els) => (els || []).forEach((e) => {
    if (e.name && !['panel', 'html'].includes(e.type)) names.push(e.name);
    walk(e.elements);
  });
  (json.pages || [{ elements: json.elements }]).forEach((p) => walk(p.elements));
  return names;
}

export function getPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function toSurveyData(json, variables = {}) {
  const data = {};
  for (const n of questionNames(json)) {
    const v = getPath(variables, n);
    if (v !== undefined) data[n] = v;
  }
  return data;
}

export function fromSurveyData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    const parts = k.split('.');
    let o = out;
    parts.slice(0, -1).forEach((p) => { o[p] = o[p] && typeof o[p] === 'object' ? o[p] : {}; o = o[p]; });
    o[parts[parts.length - 1]] = v;
  }
  return out;
}

// Pega Survey answer scores (radio/dropdown/checkbox "Score" column) -> total score, like a Pega quiz.
export function computeScore(json, data = {}) {
  let total = 0;
  const walk = (els) => (els || []).forEach((e) => {
    if (e.pegaScores && data[e.name] !== undefined) {
      const vals = Array.isArray(data[e.name]) ? data[e.name] : [data[e.name]];
      vals.forEach((v) => { total += Number(e.pegaScores[String(v)] || 0); });
    }
    walk(e.elements);
  });
  (json.pages || []).forEach((p) => walk(p.elements));
  return total;
}
