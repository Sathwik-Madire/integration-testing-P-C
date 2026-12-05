import type { BadgeVocabulary } from '../../../../../.claude/skills/view-process/scripts/viewer/implementation-badges.mjs';
import type { PegaMigrationReport } from '../../../shared/pega-migration-report';
import { failureMessage } from './messages';
import { studioFetch } from './person';
import type { LoginProtectionResult, LoginProtectionStatus, PeoplePage, PersonEntry } from './people';
import type { SandboxStatusInfo, PegaChecks, PegaConversionReport, PegaItemDetail, PegaEdgeDetail, PegaInterview, AgentModelList, AgenticProvider, CustomModelCheck, CustomModelEntry, CustomModelInfo, CatalogResult, ConnectorChoicesView, ConnectorPick, MarketplaceList, CostReport, MigrationGraph, MigrationReport, VerificationReport, PublishPlan, SecretReference, SecretsView, RequiredEnvView, TemplateBody, TemplateDetail, TemplateSummary, ApprovalDecision, BuildMap, CamundaSettingsInfo, ChecksReport, CodeFile, CodeTree, DataModel, DetectResult, DoctorReport, DocumentChecks, SecretChange, EngineChoice, LiveInfo, RuntimeActionResult, RuntimeInfo, ModelList, ModelProvidersInfo, MigrationNameCheck, MigrationSourceCheck, OrgGroupId, OrgLibrary, ProbeResult, ProjectChoices, ProjectDetail, ProjectSummary, ProviderKeySaved, ProviderKeyStatus, SecurityReport, SendChoice, SettingsInfo, SkillsStatus, StudioConfigInfo, TestsReport, UploadLimits, UiEvent } from '../../../shared/types';

export class ApiError extends Error {
  /** The document check results that came with a refused upload (HTTP 422 or 409), so the form can show them again. */
  constructor(message: string, readonly reports?: DocumentChecks, /** Secrets found in a refused upload, file by file, for the person to see and confirm. */ readonly secrets?: SecretsFound, /** Technical words for a "Technical details" fold. Never a secret. */ readonly detail?: string, /** The server's short code for the kind of refusal, when it gave one. */ readonly code?: string) {
    super(message);
  }
}

/** What a refused upload says about the secrets in it: each file and where, a masked sample and what replaces it. */
export type SecretsFound = { file: string; changes: SecretChange[] }[];

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await studioFetch(url, init);
  } catch {
    throw new ApiError('Studio is not responding. Check that it is still running, then try again.');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reports = body.reports && Array.isArray(body.reports.requirements) && Array.isArray(body.reports.organization) ? (body.reports as DocumentChecks) : undefined;
    const secrets = Array.isArray(body.secrets) ? (body.secrets as SecretsFound) : undefined;
    throw new ApiError(failureMessage(response.status, body.error), reports, secrets, typeof body.detail === 'string' ? body.detail : undefined, typeof body.code === 'string' ? body.code : undefined);
  }
  return body as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const put = (body: unknown): RequestInit => ({ ...json(body), method: 'PUT' });

const form = (build: (data: FormData) => void): RequestInit => {
  const data = new FormData();
  build(data);
  return { method: 'POST', body: data };
};

import type { PegaGraph, PegaStatus } from '../lib/pegaGraph';
import type { MindMapData } from '../lib/mindmap';
import type { ReqGraph } from '../lib/reqGraph';
import type { FactsData } from '../components/PegaFactsPanel';

const pega = (slug: string, tail: string) => `/api/projects/${encodeURIComponent(slug)}/pega-to-camunda/${tail}`;

const forCamunda = (camunda?: string): string => (camunda ? `?camunda=${encodeURIComponent(camunda)}` : '');

export const api = {
  /** People administration (administrators only; Studio asks Keycloak as the signed-in administrator). */
  people: (query: { search?: string; first?: number; max?: number } = {}) => {
    const params = new URLSearchParams();
    if (query.search) params.set('search', query.search);
    if (query.first) params.set('first', String(query.first));
    if (query.max) params.set('max', String(query.max));
    return request<PeoplePage>(`/api/people${params.size > 0 ? `?${params.toString()}` : ''}`);
  },
  invitePerson: (email: string, role: string) => request<PersonEntry>('/api/people/invite', json({ email, role })),
  changePersonRole: (id: string, role: string) => request<PersonEntry>(`/api/people/${encodeURIComponent(id)}/role`, { ...json({ role }), method: 'PATCH' }),
  disablePerson: (id: string) => request<PersonEntry>(`/api/people/${encodeURIComponent(id)}/disable`, json({})),
  enablePerson: (id: string) => request<PersonEntry>(`/api/people/${encodeURIComponent(id)}/enable`, json({})),
  sendVerificationEmail: (id: string) => request<{ ok: true }>(`/api/people/${encodeURIComponent(id)}/send-verification`, json({})),
  resendInvite: (id: string) => request<{ ok: true }>(`/api/people/${encodeURIComponent(id)}/resend-invite`, json({})),
  /** The limit on wrong passwords, which lives in Keycloak (administrators only). */
  loginProtection: () => request<LoginProtectionStatus>('/api/security/login-protection'),
  applyLoginProtection: () => request<LoginProtectionResult>('/api/security/login-protection/apply', json({})),
  pegaCreate: (name: string, file: File, screens: File[] = [], docs: File[] = [], target = '', confirmSecrets = false) => request<{ slug: string; screens?: number; docs?: number; secretsReplaced?: SecretsFound }>('/api/pega-to-camunda/projects', form((d) => { d.append('name', name); d.append('target', target); if (confirmSecrets) d.append('confirmSecrets', 'true'); d.append('file', file); screens.forEach((s) => d.append('screens', s)); docs.forEach((x) => d.append('docs', x)); })),
  pegaRun: (slug: string, force = false) => request<{ state: string }>(pega(slug, `runs${force ? '?force=1' : ''}`), { method: 'POST' }),
  pegaStatus: (slug: string) => request<PegaStatus>(pega(slug, 'status')),
  pegaCancel: (slug: string) => request<{ state: string }>(pega(slug, 'cancel'), { method: 'POST' }),
  pegaEdge: (slug: string, workflow: string, edge: string) => request<PegaEdgeDetail>(`${pega(slug, 'edge')}?workflow=${encodeURIComponent(workflow)}&edge=${encodeURIComponent(edge)}`),
  pegaPlan: (slug: string) => request<{ state: 'none' | 'review' | 'approved'; text: string | null; interview?: PegaInterview; interviewRequired?: boolean }>(pega(slug, 'plan')),
  pegaPlanGenerate: (slug: string) => request<{ started: boolean }>(pega(slug, 'plan/generate'), { method: 'POST' }),
  pegaPlanApprove: (slug: string) => request<{ state: string }>(pega(slug, 'plan/approve'), { method: 'POST' }),
  pegaBuild: (slug: string, choice: SendChoice) => request<{ slug: string; name: string; created: boolean }>(pega(slug, 'build'), json(choice)),
  pegaReport: async (slug: string): Promise<string> => { const r = await studioFetch(pega(slug, 'report')); if (!r.ok) throw new ApiError(r.status === 404 ? 'No report yet. Build the graph first.' : 'The report could not be read.'); return r.text(); },
  pegaChecks: (slug: string) => request<PegaChecks>(pega(slug, 'checks')),
  /** The plain English and the XML of one workflow, step or rule of the Pega graph (read on demand). */
  pegaItem: (slug: string, id: string) => request<PegaItemDetail>(`${pega(slug, 'item')}?id=${encodeURIComponent(id)}`),
  /** What the Pega export holds and what each part becomes in Camunda, counted from the graph. */
  pegaConversionReport: (slug: string) => request<PegaConversionReport>(pega(slug, 'conversion-report')),
  pegaGraph: (slug: string) => request<PegaGraph>(pega(slug, 'graph')),
  /** The whole export as one compact mind map: application, categories, flows with steps, rules and records. */
  pegaMindmap: (slug: string) => request<MindMapData>(pega(slug, 'mindmap')),
  /** The Pega graph a project was handed over with (404 for a project that has none). */
  handedOverPegaGraph: (slug: string) => request<PegaGraph>(`/api/projects/${encodeURIComponent(slug)}/pega-graph`),
  /** Service levels the Pega export states for each step, and the facts a person added. */
  pegaFacts: (slug: string) => request<FactsData>(`/api/projects/${encodeURIComponent(slug)}/pega-facts`),
  addPegaFact: (slug: string, fact: { choice: string; provenance: string; source: string; quote: string; value: string; workflow?: string; step?: string }) => request<FactsData>(`/api/projects/${encodeURIComponent(slug)}/pega-facts`, json(fact)),
  deletePegaFact: (slug: string, id: string) => request<FactsData>(`/api/projects/${encodeURIComponent(slug)}/pega-facts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  migrationGraph: (slug: string) => request<MigrationGraph>(`/api/projects/${encodeURIComponent(slug)}/migration-graph`),
  requirementsGraph: (slug: string) => request<ReqGraph>(`/api/projects/${encodeURIComponent(slug)}/requirements-graph`),
  config: () => request<StudioConfigInfo>('/api/config'),
  limits: () => request<UploadLimits>('/api/limits'),
  settings: () => request<SettingsInfo>('/api/settings'),
  saveSettings: (settings: SettingsInfo) => request<SettingsInfo>('/api/settings', put(settings)),
  skills: (agentId: string) => request<SkillsStatus>(`/api/settings/skills?agent=${encodeURIComponent(agentId)}`),
  testAgent: (agentId: string, executablePath: string, wsl: SettingsInfo['wsl']) =>
    request<ProbeResult>('/api/settings/test', json({ agentId, executablePath, wsl })),
  camunda: () => request<CamundaSettingsInfo>('/api/settings/camunda'),
  sandboxStatus: () => request<SandboxStatusInfo>('/api/settings/sandbox'),
  prepareSandbox: () => request<SandboxStatusInfo>('/api/settings/sandbox/prepare', json({})),
  /** The Custom model agent: the person's own OpenAI-compatible server. The key value is sent once by saveCustomModelKey and never comes back. */
  customModel: () => request<CustomModelInfo>('/api/settings/custom-model'),
  saveCustomModel: (entry: CustomModelEntry) => request<CustomModelInfo>('/api/settings/custom-model', put(entry)),
  saveCustomModelKey: (value: string) => request<CustomModelInfo>('/api/settings/custom-model/key', put({ value })),
  removeCustomModelKey: () => request<CustomModelInfo>('/api/settings/custom-model/key', { method: 'DELETE' }),
  checkCustomModel: (entry: Partial<CustomModelEntry> & { baseUrl: string }) => request<CustomModelCheck>('/api/settings/custom-model/check', json(entry)),
  /** The default model providers new agentic workflows start with. Names only: a key is never sent or kept. */
  modelProviders: () => request<ModelProvidersInfo>('/api/settings/model-providers'),
  saveModelProviders: (providers: AgenticProvider[]) => request<ModelProvidersInfo>('/api/settings/model-providers', put({ providers })),
  /** Whether Studio's own environment has each key name: a yes or a no per name, never a value. */
  providerKeys: (names: string[]) => request<ProviderKeyStatus>(`/api/settings/provider-keys?names=${encodeURIComponent(names.join(','))}`),
  /** Saves a key in the secret store as NAME and SECRET_NAME. The value goes in this one call; the answer holds the name and state, never the value. */
  saveProviderKey: (name: string, value: string) => request<ProviderKeySaved>('/api/settings/provider-keys/save', json({ name, value })),
  /** Removes what saveProviderKey saved. */
  removeProviderKey: (name: string) => request<ProviderKeySaved>(`/api/settings/provider-keys/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  /** Reads the organization's Camunda Hub catalog, once, on a click. The credentials are read by the server; none is sent from here. */
  syncCatalog: () => request<CatalogResult>('/api/connectors/catalog/sync', { method: 'POST' }),
  /** Studio's own connector templates: the copy builds use. With a Camunda version, each says whether it works with it. */
  templates: (camunda?: string) => request<TemplateSummary[]>(`/api/connectors/templates${forCamunda(camunda)}`),
  template: (id: string) => request<TemplateDetail>(`/api/connectors/templates/${encodeURIComponent(id)}`),
  createTemplate: (body: TemplateBody) => request<TemplateDetail>('/api/connectors/templates', json(body)),
  updateTemplate: (id: string, body: TemplateBody) => request<TemplateDetail>(`/api/connectors/templates/${encodeURIComponent(id)}`, put(body)),
  restoreTemplate: (id: string, file: string) => request<TemplateDetail>(`/api/connectors/templates/${encodeURIComponent(id)}/restore`, json({ file })),
  removeTemplate: (id: string) => request<{ removed: string }>(`/api/connectors/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** The ZIP for GitHub of what is in the editor now (saved or not): the file and the name the server gave it. */
  exportTemplateZip: async (body: TemplateBody): Promise<{ blob: Blob; filename: string }> => {
    let response: Response;
    try {
      response = await studioFetch('/api/connectors/templates/export.zip', json(body));
    } catch {
      throw new ApiError('Studio is not responding. Check that it is still running, then try again.');
    }
    if (!response.ok) {
      const failed = await response.json().catch(() => ({}));
      throw new ApiError(typeof failed.error === 'string' ? failed.error : 'Could not make the ZIP. Try again.');
    }
    const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'template-catalog.zip';
    return { blob: await response.blob(), filename: name };
  },
  /** The connector steps of a project, what each can be chosen from, and what the person chose. */
  connectorChoices: (slug: string) => request<ConnectorChoicesView>(`/api/projects/${encodeURIComponent(slug)}/connector-choices`),
  /** Records the person's pick for one step (or "leave it to the agent"). Studio signs it; the agent cannot. */
  chooseConnector: (slug: string, nodeId: string, pick: ConnectorPick) => request<ConnectorChoicesView>(`/api/projects/${encodeURIComponent(slug)}/connector-choices/${encodeURIComponent(nodeId)}`, put(pick)),
  clearConnectorChoice: (slug: string, nodeId: string) => request<ConnectorChoicesView>(`/api/projects/${encodeURIComponent(slug)}/connector-choices/${encodeURIComponent(nodeId)}`, { method: 'DELETE' }),
  leaveRestToAgent: (slug: string) => request<ConnectorChoicesView>(`/api/projects/${encodeURIComponent(slug)}/connector-choices/leave-rest-to-agent`, { method: 'POST' }),
  /** Camunda's built-in connectors as Studio last read them from the Marketplace (no network); null before the first read. */
  /** The Camunda 7 connector templates shipped with Orkest (read only). */
  implementationBadges: () => request<BadgeVocabulary>('/api/connectors/implementation-badges'),
  marketplace: (camunda?: string) => request<MarketplaceList | null>(`/api/connectors/marketplace${forCamunda(camunda)}`),
  /** Reads the public index from Camunda's Marketplace, once, on a click. */
  refreshMarketplace: (camunda?: string) => request<MarketplaceList>('/api/connectors/marketplace/refresh', json({ camunda })),
  /** Keeps the newest version of a built-in connector that works with the Camunda version as Studio's copy. */
  addMarketplace: (templateId: string, camunda?: string) => request<TemplateDetail>('/api/connectors/marketplace/add', json({ templateId, camunda })),
  /** Reads a catalog asset's newest version from Camunda Hub and keeps it as Studio's copy (the old copy goes to history). Refused when it is for other versions than `camunda`. */
  pullTemplate: (assetKey: string, camunda?: string) => request<TemplateDetail>('/api/connectors/templates/pull', json({ assetKey, camunda })),
  publishPlan: (id: string) => request<PublishPlan>(`/api/connectors/templates/${encodeURIComponent(id)}/publish-plan`),
  /** Changes the organization's catalog in Camunda Hub. Only called after the person confirmed. */
  publishTemplate: (id: string) => request<TemplateDetail>(`/api/connectors/templates/${encodeURIComponent(id)}/publish`, json({ confirm: true })),
  /** Changes the order of a project's model providers for its next run. */
  setProjectProviders: (slug: string, providers: AgenticProvider[]) => request<ProjectDetail>(`/api/projects/${slug}/model-providers`, put({ providers })),
  /** The ids of the coding agents whose program is on this computer. */
  agentsWorking: () => request<{ working: string[] }>('/api/settings/working'),
  installedAgents: () => request<{ installed: string[] }>('/api/settings/installed'),
  detectAgent: (agentId: string) => request<DetectResult>('/api/settings/detect', json({ agentId })),

  /** Looks at this computer and says what to do about anything missing. `engine` narrows what is required. */
  doctor: (engine?: string) => request<DoctorReport>(`/api/doctor${engine ? `?engine=${encodeURIComponent(engine)}` : ''}`),
  projects: () => request<ProjectSummary[]>('/api/projects'),
  project: (slug: string) => request<ProjectDetail>(`/api/projects/${slug}`),
  codeTree: (slug: string) => request<CodeTree>(`/api/projects/${slug}/tree`),
  tests: (slug: string) => request<TestsReport>(`/api/projects/${slug}/tests`),
  requiredEnv: (slug: string) => request<RequiredEnvView>(`/api/projects/${encodeURIComponent(slug)}/required-env`),
  requiredEnvSave: (slug: string, name: string, value: string) => request<RequiredEnvView>(`/api/projects/${encodeURIComponent(slug)}/required-env/${encodeURIComponent(name)}`, put({ value })),
  requiredEnvUseShared: (slug: string, name: string) => request<RequiredEnvView>(`/api/projects/${encodeURIComponent(slug)}/required-env/${encodeURIComponent(name)}/use-shared`, { method: 'POST' }),
  requiredEnvRemove: (slug: string, name: string) => request<RequiredEnvView>(`/api/projects/${encodeURIComponent(slug)}/required-env/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  secrets: (slug: string) => request<SecretsView>(`/api/projects/${encodeURIComponent(slug)}/secrets`),
  setSecret: (slug: string, name: string, ref: SecretReference) => request<SecretsView>(`/api/projects/${encodeURIComponent(slug)}/secrets/${encodeURIComponent(name)}`, put(ref)),
  clearSecret: (slug: string, name: string) => request<SecretsView>(`/api/projects/${encodeURIComponent(slug)}/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  useSecretsFile: (slug: string, path: string) => request<SecretsView>(`/api/projects/${encodeURIComponent(slug)}/secrets/use-file`, json({ path })),
  verification: (slug: string) => request<VerificationReport>(`/api/projects/${encodeURIComponent(slug)}/verification`),
  cost: (slug: string) => request<CostReport>(`/api/projects/${encodeURIComponent(slug)}/cost`),
  migrationReport: (slug: string) => request<MigrationReport>(`/api/projects/${slug}/migration-report`),
  checks: (slug: string) => request<ChecksReport>(`/api/projects/${slug}/checks`),
  security: (slug: string) => request<SecurityReport>(`/api/projects/${slug}/security`),
  pegaMigrationReport: (slug: string) => request<PegaMigrationReport>(`/api/projects/${encodeURIComponent(slug)}/pega-migration-report`),
  buildMap: (slug: string) => request<BuildMap>(`/api/projects/${slug}/build-map`),
  live: (slug: string) => request<LiveInfo>(`/api/projects/${slug}/live`),
  /** The local Camunda runtime the project's engine needs: whether it runs, which version, and whether it is the one the project needs. */
  runtime: (slug: string) => request<RuntimeInfo>(`/api/projects/${slug}/runtime`),
  /** Starts, stops or restarts that runtime. Starting one stops the other (they share a port) and the answer says so. */
  runtimeAction: (slug: string, action: 'start' | 'stop' | 'restart') => request<RuntimeActionResult>(`/api/projects/${slug}/runtime/${action}`, { method: 'POST' }),
  codeFile: (slug: string, path: string) => request<CodeFile>(`/api/projects/${slug}/code?path=${encodeURIComponent(path)}`),
  /** The tables of the data stages; `design` reads the designed tables even when migrations exist. */
  dataModel: (slug: string, source?: 'design') => request<DataModel>(`/api/projects/${slug}/data-model${source ? `?source=${source}` : ''}`),

  /** What the named folder or file holds, in counts. Nothing is read beyond names and one title. */
  checkMigrationSource: (path: string) => request<MigrationSourceCheck>(`/api/migration/check-source?path=${encodeURIComponent(path)}`),
  checkMigrationName: (name: string) => request<MigrationNameCheck>(`/api/migration/check-name?name=${encodeURIComponent(name)}`),
  checkMigrationFiles: (files: File[]) => request<DocumentChecks>('/api/migration/check-files', form((d) => files.forEach((f) => d.append('files', f)))),
  /** Creates the migration project and starts the run; answers with the project's address name. */
  startMigration: (answers: { name: string; target: string; auto: boolean; optimize: boolean; sourcePath?: string; files?: File[]; acknowledged?: string[] }) =>
    request<{ slug: string }>('/api/migration/start', form((d) => {
      d.append('name', answers.name);
      d.append('target', answers.target);
      d.append('auto', String(answers.auto));
      d.append('optimize', String(answers.optimize));
      if (answers.sourcePath) d.append('sourcePath', answers.sourcePath);
      (answers.files ?? []).forEach((f) => d.append('files', f));
      (answers.acknowledged ?? []).forEach((n) => d.append('acknowledged', n));
    })),

  suggestTitle: (file: File) => request<{ title: string | null }>('/api/suggest-title', form((d) => d.append('file', file))),

  /** Checks files before anything is created or saved. */
  checkDocuments: (files: File[], organizationFiles: File[] = [], organizationGroup?: OrgGroupId) =>
    request<DocumentChecks>('/api/projects/check', form((d) => {
      files.forEach((f) => d.append('files', f));
      organizationFiles.forEach((f) => d.append('organizationFiles', f));
      // The group the files are for decides which types they may be and how they are checked.
      if (organizationGroup) d.append('organizationGroup', organizationGroup);
    })),

  /** `acknowledged` holds the names of warned files the person chose to use anyway. */
  createProject: (name: string, files: File[], acknowledged: string[] = [], choices?: ProjectChoices, organization?: string[]) =>
    request<ProjectDetail>('/api/projects', form((d) => {
      d.append('name', name);
      // The Organization Artifacts the project follows, as `group/name`; sent only when the page could list them.
      if (organization) d.append('organization', JSON.stringify(organization));
      if (choices) {
        d.append('engine', choices.engine);
        if (choices.engineVersion !== undefined) d.append('engineVersion', choices.engineVersion);
        if (choices.agentic !== undefined) d.append('agentic', JSON.stringify(choices.agentic));
      }
      files.forEach((f) => d.append('files', f));
      acknowledged.forEach((n) => d.append('acknowledged', n));
    })),

  addFiles: (slug: string, files: File[], acknowledged: string[] = []) =>
    request<ProjectDetail>(`/api/projects/${slug}/files`, form((d) => {
      files.forEach((f) => d.append('files', f));
      acknowledged.forEach((n) => d.append('acknowledged', n));
    })),

  organization: () => request<OrgLibrary>('/api/organization'),

  /** Each file goes with its path inside a chosen folder (its own name for a single file), so a skill folder keeps its shape. */
  addOrganization: (group: OrgGroupId, files: File[], acknowledged: string[] = []) =>
    request<OrgLibrary>(`/api/organization/${group}`, form((d) => {
      files.forEach((f) => {
        d.append('files', f);
        d.append('paths', f.webkitRelativePath || f.name);
      });
      acknowledged.forEach((n) => d.append('acknowledged', n));
    })),

  removeOrganization: (group: OrgGroupId, name: string) =>
    request<OrgLibrary>(`/api/organization/${group}/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  /** Sets exactly which projects one item is added to; the answer is the library with every item's projects. */
  setOrganizationProjects: (group: OrgGroupId, name: string, slugs: string[]) =>
    request<OrgLibrary>(`/api/organization/${group}/${encodeURIComponent(name)}/projects`, put({ slugs })),

  /** Lists a provider's models. A typed key travels in the body of this one request and is not kept; with none, `secretName` names the variable of a key already set on this computer, which the server reads itself. */
  models: (provider: string, apiKey: string, baseUrl?: string, secretName?: string) =>
    request<ModelList>('/api/models', json({ provider, ...(apiKey ? { apiKey } : secretName ? { secretName } : {}), ...(baseUrl ? { baseUrl } : {}) })),

  send: (slug: string, text: string, engine: EngineChoice, choice: SendChoice = {}, shown?: string) =>
    request<{ handled: 'run' | 'status' }>(`/api/projects/${slug}/messages`, json({ text, engine, ...choice, ...(shown ? { shown } : {}) })),

  /** `sha256`: the hash of the version the card showed; Studio refuses to record an approval that does not name it. */
  decide: (slug: string, stageId: string, version: number, decision: ApprovalDecision, note?: string, sha256?: string | null) =>
    request<{ handled: 'run' }>(`/api/projects/${slug}/approvals`, json({ stageId, version, decision, note, ...(sha256 ? { sha256 } : {}) })),

  /** Changes the name people see; the address and folders keep the old name. */
  renameProject: (slug: string, name: string) => request<ProjectSummary>(`/api/projects/${slug}`, { ...json({ name }), method: 'PATCH' }),
  /** `permanent` removes the project with no backup; without it the project's metadata is kept in a backup folder, whose path comes back. */
  deleteProject: (slug: string, permanent = false) => request<{ deleted: boolean; backup?: string | null }>(`/api/projects/${slug}${permanent ? '?permanent=true' : ''}`, { method: 'DELETE' }),
  agentModels: (agent: string) => request<AgentModelList>(`/api/settings/models?agent=${encodeURIComponent(agent)}`),
  clearSession: (slug: string) => request<{ cleared: boolean }>(`/api/projects/${slug}/session/clear`, { method: 'POST' }),
  /** The person's answer to a question the agent's refusal raised in the chat: Accept (allow) or Decline. */
  decidePermission: (slug: string, id: string, decision: 'allow' | 'decline') =>
    request<{ permission: Extract<UiEvent, { type: 'permission' }> }>(`/api/projects/${slug}/permissions/${encodeURIComponent(id)}/decision`, json({ decision })),
  cancel: (slug: string) => request<{ cancelled: boolean }>(`/api/projects/${slug}/cancel`, { method: 'POST' }),

  async text(slug: string, path: string): Promise<string> {
    let response: Response;
    try {
      response = await studioFetch(`/api/projects/${slug}/file?path=${encodeURIComponent(path)}`);
    } catch {
      throw new ApiError('Studio is not responding. Check that it is still running, then try again.');
    }
    if (!response.ok) throw new ApiError('That document is not available yet.');
    return response.text();
  },
};

export const graphUrl = (slug: string) => `/api/projects/${encodeURIComponent(slug)}/graph`;
export const eventsUrl = (slug: string) => `/api/projects/${encodeURIComponent(slug)}/events`;
