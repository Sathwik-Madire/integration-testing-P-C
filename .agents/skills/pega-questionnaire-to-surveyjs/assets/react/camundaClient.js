// One task/process API for Camunda 7 and Camunda 8, so React screens never branch on the engine.
//
//   const camunda = createCamundaClient({ version: 7, baseUrl: '/engine-rest' });            // Camunda 7 REST API
//   const camunda = createCamundaClient({ version: 8, baseUrl: '/camunda', getToken });     // Camunda 8 Orchestration Cluster REST API (/v2)
//
// Call Camunda through your own backend/proxy (it adds auth and hides credentials); never ship client secrets to the browser.
//
//   Operation            Camunda 7 (engine-rest)                                Camunda 8 (/v2, 8.6+)
//   list tasks           GET  /task?candidateGroups=a,b&includeAssignedTasks    POST /v2/user-tasks/search {filter:{state,candidateGroup|assignee}}
//   task variables       GET  /task/{id}/variables                              POST /v2/user-tasks/{key}/variables/search
//   claim                POST /task/{id}/claim {userId}                         POST /v2/user-tasks/{key}/assignment {assignee}
//   complete             POST /task/{id}/complete {variables:{n:{value,type}}}  POST /v2/user-tasks/{key}/completion {variables:{n:value}}
//   start process        POST /process-definition/key/{key}/start               POST /v2/process-instances {processDefinitionId, variables}
//   form reference       task.formKey  (camunda:formKey="surveyjs:X")          task.externalFormReference (zeebe:formDefinition externalReference)
//
// Verify the Camunda 8 paths against the API reference of YOUR cluster version (8.5 and older used the Tasklist v1 API instead).

function c7Type(v) {
  if (v === null || v === undefined) return { value: null, type: 'Null' };
  if (typeof v === 'boolean') return { value: v, type: 'Boolean' };
  if (typeof v === 'number') return { value: v, type: Number.isInteger(v) ? (Math.abs(v) > 2147483647 ? 'Long' : 'Integer') : 'Double' };
  if (typeof v === 'object') return { value: JSON.stringify(v), type: 'Json' };
  return { value: String(v), type: 'String' };
}

function c7Value(v) {
  if (!v) return v;
  if (v.type === 'Json' || v.type === 'Object') {
    try { return typeof v.value === 'string' ? JSON.parse(v.value) : v.value; } catch { return v.value; }
  }
  return v.value;
}

export function createCamundaClient({ version, baseUrl, getToken, fetchImpl } = {}) {
  const f = fetchImpl || globalThis.fetch.bind(globalThis);
  const base = String(baseUrl || '').replace(/\/$/, '');
  async function call(method, path, body) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (getToken) headers.Authorization = `Bearer ${await getToken()}`;
    const res = await f(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  if (Number(version) === 7) {
    const norm = (t) => ({ id: t.id, name: t.name, formKey: t.formKey || null, assignee: t.assignee || null,
      created: t.created, processInstanceId: t.processInstanceId, processDefinitionId: t.processDefinitionId, raw: t });
    return {
      version: 7,
      async listTasks({ candidateGroups = [], assignee } = {}) {
        const q = new URLSearchParams();
        if (candidateGroups.length) { q.set('candidateGroups', candidateGroups.join(',')); q.set('includeAssignedTasks', 'true'); }
        if (assignee) q.set('assignee', assignee);
        return (await call('GET', `/task?${q}`)).map(norm);
      },
      async getTask(id) { return norm(await call('GET', `/task/${id}`)); },
      async getTaskVariables(id) {
        const v = await call('GET', `/task/${id}/variables`);
        return Object.fromEntries(Object.entries(v || {}).map(([k, x]) => [k, c7Value(x)]));
      },
      claimTask(id, userId) { return call('POST', `/task/${id}/claim`, { userId }); },
      completeTask(id, variables = {}) {
        return call('POST', `/task/${id}/complete`, { variables: Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, c7Type(v)])) });
      },
      startProcess(key, variables = {}, businessKey) {
        return call('POST', `/process-definition/key/${encodeURIComponent(key)}/start`, {
          businessKey, variables: Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, c7Type(v)])) });
      },
    };
  }

  const norm = (t) => ({ id: String(t.userTaskKey ?? t.key ?? t.id), name: t.name ?? t.elementId,
    formKey: t.externalFormReference || t.formKey || null, assignee: t.assignee || null, created: t.creationDate,
    processInstanceId: String(t.processInstanceKey ?? ''), processDefinitionId: t.bpmnProcessId ?? t.processDefinitionId, raw: t });
  return {
    version: 8,
    async listTasks({ candidateGroups = [], assignee } = {}) {
      const filters = assignee ? [{ state: 'CREATED', assignee }] : [];
      for (const g of candidateGroups) filters.push({ state: 'CREATED', candidateGroup: g });
      if (!filters.length) filters.push({ state: 'CREATED' });
      const seen = new Map();
      for (const filter of filters) {
        const r = await call('POST', '/v2/user-tasks/search', { filter });
        for (const t of (r && r.items) || []) seen.set(String(t.userTaskKey), norm(t));
      }
      return [...seen.values()];
    },
    async getTask(id) { return norm(await call('GET', `/v2/user-tasks/${id}`)); },
    async getTaskVariables(id) {
      const r = await call('POST', `/v2/user-tasks/${id}/variables/search`, {});
      return Object.fromEntries(((r && r.items) || []).map((v) => {
        let val = v.value; try { val = JSON.parse(v.value); } catch { /* keep string */ }
        return [v.name, val];
      }));
    },
    claimTask(id, assignee) { return call('POST', `/v2/user-tasks/${id}/assignment`, { assignee }); },
    completeTask(id, variables = {}) { return call('POST', `/v2/user-tasks/${id}/completion`, { variables }); },
    startProcess(key, variables = {}) { return call('POST', '/v2/process-instances', { processDefinitionId: key, variables }); },
  };
}
