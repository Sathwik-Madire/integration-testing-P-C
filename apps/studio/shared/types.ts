/** Types shared by the Studio server and web app. Everything here is safe to show a user. */

/** The header the person's page proves itself with (server/src/person.ts); the server sends it back as `missing` when a request is refused for lack of it. */
export const PERSON_HEADER = 'x-orkest-person';

/** The `code` of a 401 answer that means "sign in first": the page then sends the browser to the sign-in route. */
export const LOGIN_REQUIRED_CODE = 'LOGIN_REQUIRED';
/** The `code` of a 503 answer that means "sign-in is not set up on this computer" (an administrator must fix it). */
export const SIGN_IN_NOT_SET_UP_CODE = 'SIGN_IN_NOT_SET_UP';
/** The `code` of a 503 answer that means "the sign-in service cannot be reached right now" (trying again may work). */
export const SIGN_IN_UNREACHABLE_CODE = 'SIGN_IN_UNREACHABLE';
/** Where the page sends the browser to start a sign-in. */
export const LOGIN_PATH = '/api/auth/login';
/** The header that carries the signed-in session. It lives in the page's own storage and is never a cookie, so a program that sees the browser's cookies cannot use it. */
export const SESSION_HEADER = 'x-orkest-session';
/** The key in the address fragment (`#login=<code>`) that hands a finished sign-in to the page. The code works once and soon expires. */
export const CLAIM_FRAGMENT_KEY = 'login';
/** The header the coding agent's own calls carry, with the secret Studio gave the agent processes it started (the variable below). */
export const AGENT_HEADER = 'x-orkest-agent';
/** The NAME of the variable that holds that secret in a coding agent's environment. */
export const AGENT_SECRET_ENV = 'ORKEST_AGENT_SECRET';
/** The `code` of a 401 answer to an agent call that carried no, or the wrong, agent secret. */
export const AGENT_SECRET_REQUIRED_CODE = 'AGENT_SECRET_REQUIRED';
/** GET /api/auth/setup-info: what an installer registers at the identity provider. Nothing secret. */
export interface AuthSetupInfo { redirectUri: string | null; clientId: string | null; issuerHost: string | null }
/** GET /api/auth/me: who is signed in. Advisory for the page (menus and buttons); the server decides every request itself. */
/** The two logical roles the server reports. The page never spells them out anywhere else. */
export const ROLE_ADMIN = 'admin' as const;
export const ROLE_DEVELOPER = 'developer' as const;
export type AuthRole = typeof ROLE_ADMIN | typeof ROLE_DEVELOPER;
export interface AuthMe { username: string; email: string | null; name: string | null; roles: AuthRole[]; expiresAt: number }

/** An engine id. The set of engines is defined once, by the state engine; the server registry (engines.ts) lists them. */
export type Engine = string;
export type EngineChoice = Engine | 'auto';

/** One engine a person can pick, as served by GET /api/config. */
export interface EngineOption {
  id: Engine;
  label: string;
  /** The Studio features this engine brings (Camunda: hub, connectors, c8run, versions). A screen only this engine uses is shown only while it is on the list. */
  capabilities: string[];
  /** The versions a person chooses between before the first run (Camunda 8.6 to 8.10); empty for an engine with one version. */
  versions: VersionOption[];
  /** The version preselected in that choice: the one set in Settings, else the table's default; null when the engine has no versions. */
  defaultVersion: string | null;
  /** True for an engine with its own page and command (the Camunda 7 to 8 migration): the build chat does not offer it. */
  ownPage: boolean;
  /** Where the engine's build starts when it is not a requirements document (`pega`: the Pega tab); null for an engine built from documents. The New project page never lists an engine that has one. */
  startsFrom: string | null;
  /** The agentic-workflow question asked before the first run; null for an engine that does not offer it (the migration). */
  agentic: AgenticOptionInfo | null;
}

/** One LLM provider of the agentic option, as served by GET /api/config. */
export interface ProviderOption {
  id: string;
  label: string;
  /** The environment variable name the key is read from unless the person changes it. */
  secretName: string;
  /** True for a provider that runs on this computer (Ollama): no key, no price. */
  local: boolean;
  /** True when the Camunda connector reaches it through an OpenAI-compatible address, so the address can be changed. */
  openaiCompatible?: boolean;
  /** The address used unless the person changes it (null for a provider the connector reaches natively). */
  baseUrl?: string | null;
}

/** The agentic question of an engine: the first version that supports it (null: all) and the providers to choose from. */
export interface AgenticOptionInfo {
  minVersion: string | null;
  providers: ProviderOption[];
}

/** What a person chose for the agentic workflow. Never holds a key: only the NAME of the environment variable that does. */
export type AgenticChoice =
  | { enabled: false }
  | { enabled: true; provider: string; model: string; secretName: string; baseUrl?: string; providers?: AgenticProvider[] };

/**
 * One model provider of a workflow. Names only: `secretName` is the NAME of an environment variable, never a key.
 * In a list, entry 0 is the primary and the rest are backups tried in order when the one before runs out of quota (at most 4 in all).
 */
export interface AgenticProvider {
  provider: string;
  model: string;
  secretName: string;
  baseUrl?: string;
}

/** The answer of GET and PUT /api/settings/model-providers: the default list new agentic workflows start with, in order. Names only. */
export interface ModelProvidersInfo {
  providers: AgenticProvider[];
}

/**
 * Where a model key name stands: 'found' (Studio's own environment has it), 'restart' (set for this user or computer on Windows
 * after Studio started, so Studio and the programs it started cannot see it yet) or 'missing'.
 */
export type KeyState = 'found' | 'restart' | 'missing';

/** The answer of GET /api/settings/provider-keys: for each secret name asked about, its state. Never a value. */
export type ProviderKeyStatus = Record<string, KeyState>;

/** The answer of saving or removing a key on this computer: the name and where it stands afterwards. Never a value. */
export interface ProviderKeySaved {
  name: string;
  state: KeyState;
}

/** One model offered in the agentic popup, with its price per million tokens in US dollars where one is known. */
export interface ModelInfo {
  id: string;
  /** Null when no price is known: shown as "Price not listed". */
  inputPerMillion: number | null;
  outputPerMillion: number | null;
  /** 'provider' when the provider's own list gave the price, 'table' for the committed price table, 'local' for a model on this computer, null when unknown. */
  priceSource: 'provider' | 'table' | 'local' | null;
  /** For a price from the table: false when it was not read from the provider's own page, so the page says it is unconfirmed. */
  priceVerified?: boolean;
  /** How much the model can read at once, when the provider's own list says (a positive whole number). Never filled in from anywhere else. */
  inputTokenLimit?: number;
  /** How much the model can write in one answer, when the provider's own list says. */
  outputTokenLimit?: number;
}

/** The answer of POST /api/models. */
export interface ModelList {
  models: ModelInfo[];
  /** How the list is ordered, in words the page can show. */
  sortedBy: string;
  /** The date the committed price table was last checked; null when no price came from it. */
  priceDate: string | null;
}

/** One version of an engine, as served by GET /api/config. */
export interface VersionOption {
  id: string;
  label: string;
}

/** What a person chose in the questions before the first run: the Camunda version and whether the workflow is agentic. */
export interface SendChoice {
  /** Only for a Pega project that has no target yet: the engine to build on, chosen at build time. */
  target?: string;
  engineVersion?: string;
  agentic?: AgenticChoice;
}

/** What the New project page records with the project: the engine it builds with and that engine's options. The engine is fixed from then on. */
export interface ProjectChoices {
  engine: Engine;
  engineVersion?: string;
  agentic?: AgenticChoice;
  /** The Organization Artifacts this project follows, as `group/name` (for example `rules/naming.md`). Sent as a list; none means the project follows none. */
  organization?: string[];
}

/** One coding agent a person can pick, as served by GET /api/config. */
export interface AgentOption {
  id: string;
  label: string;
  /** True only when a real run on this machine has proven the agent. */
  verified: boolean;
  /** False when the agent has to be the Windows install; WSL is not offered for it. */
  supportsWsl: boolean;
  findHelp: { windows: string[]; macos: string[]; linux: string[] };
  /** Steps to install and sign in, when the maker documents them; absent otherwise. */
  setup?: { install: string[]; signIn: string[] };
  /** True for the Custom model agent: its model is chosen in its own card, so the generic model list is not shown. */
  ownModelCard?: boolean;
}

/** The person's own OpenAI-compatible model server (Settings > Custom model). Never a key: only the NAME of the variable that holds it. */
export interface CustomModelEntry {
  baseUrl: string;
  modelId: string;
  keyEnvName?: string;
}

/** GET/PUT /api/settings/custom-model. `keySource` says where the key comes from now; the key itself never leaves the server. */
export interface CustomModelInfo {
  customModel: CustomModelEntry | null;
  keySource: 'studio' | 'environment' | null;
  keyNeeded: boolean;
}

/** The answer of "Check the connection". `message` is plain words and never holds the key or the address. */
export interface CustomModelCheck {
  ok: boolean;
  reachable: boolean;
  models: string[];
  modelListed: boolean | null;
  tools: 'yes' | 'no' | 'unknown';
  message: string;
}

/** One model a CLI offers, as served by GET /api/settings/models. */
/** What a CLI offers: its models, its effort levels, and the model it says it is using now. */
export interface AgentModelList {
  models: AgentModel[];
  efforts: string[];
  current?: string;
}

export interface AgentModel {
  id: string;
  label: string;
  description?: string;
  /** Offered at no cost by the CLI; listed first, under its own heading. */
  free?: boolean;
  resolved?: string;
  efforts?: string[];
  defaultEffort?: string;
}

export interface StudioConfigInfo {
  engines: EngineOption[];
  agents: AgentOption[];
  selectedAgent: string | null;
}

/** What a person chose in Settings, as served by GET /api/settings. Never a key: each agent keeps its own sign-in. */
/** Where the protected environment (the WSL distro the agent runs in) stands: `off` when the agent is not set to use one. */
export interface SandboxStatusInfo {
  state: 'off' | 'idle' | 'preparing' | 'ready' | 'failed';
  message: string;
}

export interface SettingsInfo {
  agentId: string | null;
  executablePath: string | null;
  wsl: { distro: string } | null;
  /** The Camunda version new projects start with; null means the version table's default. */
  camundaVersion: string | null;
  /** The Camunda 7 version new Camunda 7 projects start with; absent means the table's default. */
  camunda7Version?: string | null;
  /** Optional; empty or absent means the agent CLI's own default. */
  model?: string | null;
  /** `low`, `medium` or `high`; empty or absent means the agent CLI's own default. */
  effort?: string | null;
  /** The version the program reported when it was last tested; absent until a test passed. */
  cliVersion?: string | null;
  /** Optional: who approves stages. Recorded in the audit trail; absent means approvals are recorded as unattributed. */
  /** For local development only: lets a coding agent start outside the protected environment. Absent means runs there are refused. */
  allowUnprotectedRuns?: boolean;
  /** The Custom model entry, when one was saved. Names only. */
  customModel?: CustomModelEntry;
}

/** What the repository holds for an agent: its own skills folder and how many skills it has against `.claude/skills`. */
export interface SkillsStatus {
  dir: string;
  count: number;
  expected: number;
  state: 'ready' | 'short' | 'missing';
}

/** One Camunda 8 Run found on this computer, as served by GET /api/settings/camunda. */
export interface CamundaInstallInfo {
  version: string;
  minor: string;
  dir: string;
  runnable: boolean;
}

/** What Settings shows under Camunda: the versions, the preselected one and the installs found. */
export interface CamundaSettingsInfo {
  versions: VersionOption[];
  /** The version the person chose in Settings; null while none is chosen (no version is preselected). */
  defaultVersion: string | null;
  installs: CamundaInstallInfo[];
  /** The Camunda 7 side: its versions, the version chosen and the Camunda 7 Run installs found. */
  camunda7: { versions: VersionOption[]; defaultVersion: string | null; installs: CamundaInstallInfo[] };
}

/** `warning` is set when the program works but is older than the earliest version Studio was checked with. */
export type ProbeResult = { ok: true; version: string | null; warning?: string } | { ok: false; reason: string };

/** Where an agent seems to be installed; `wsl` is set when the path is inside a Windows Subsystem for Linux distro. */
export interface Candidate {
  path: string;
  wsl?: { distro: string };
}

/** The answer of Detect: the files found and every folder that was looked in. */
export interface DetectResult {
  candidates: Candidate[];
  searched: string[];
}

/** One line of the "Check this computer" report. `fix` is what to do, in plain words; null when nothing is needed. */
export interface DoctorCheck {
  id: string;
  label: string;
  /** `info` is for things that are only needed for some builds and are not required now. */
  status: 'ok' | 'warn' | 'fail' | 'info';
  detail: string;
  fix: string | null;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  verdict: 'ready' | 'attention' | 'blocked';
  /** One sentence for the top of the panel. */
  headline: string;
  /** A plain sentence under the headline: what to do when no engine is chosen, or that a chosen one is not known. */
  note?: string;
}

export type StageStatus = 'pending' | 'active' | 'waiting' | 'done' | 'skipped' | 'stale' | 'failed';

export interface StageView {
  id: string;
  label: string;
  status: StageStatus;
  version: number | null;
  note: string | null;
  /** True while the row waits for an earlier row that must pass first (Tests wait for the security review); live results never override it. */
  blocked?: boolean;
}

export interface ApprovalRequest {
  stageId: string;
  stageLabel: string;
  version: number;
  documentTitle: string;
  documentPath: string | null;
  /** Every saved version of the document, newest first; the person may approve any of them. */
  versions: ApprovalVersion[];
}

export interface ApprovalVersion {
  version: number;
  path: string;
  createdAt: string;
  status: string;
  /** The hash of the saved version, as shown: the Approve button sends it back so Studio approves exactly the version the person looked at. */
  sha256?: string | null;
}

export type RunStatus = 'idle' | 'queued' | 'running' | 'waiting' | 'failed' | 'cancelled' | 'complete';

export interface ProjectSummary {
  slug: string;
  name: string;
  engine: Engine | null;
  /** The Camunda version chosen for the project (null for an engine without versions or a project that has none yet). */
  engineVersion?: string | null;
  createdAt: string;
  currentStage: string | null;
  done: number;
  total: number;
  run: RunStatus;
  needsYou: boolean;
  /** Present when the project's generation state cannot be used as it is (not converted yet, a failed conversion, or from a newer version): the project needs attention, and this says why. */
  stateIssue?: { kind: 'needs-migration' | 'unsupported'; reason: string };
  /** A Pega to Camunda project still in its Pega steps (graph, plan). After the hand-over to Camunda it is an ordinary Camunda project and this is absent. */
  pega?: boolean;
  /** For such a project: the engine it was started for (chosen when it was created), or null for one made before targets existed; the person then chooses when building. */
  pegaTarget?: Engine | null;
  /** True for every project that started from Pega, before and after its plan was handed over to Camunda: the Projects page lists it under Pega to Camunda. */
  pegaOrigin?: boolean;
}

/** What uploaded files are for: the requirements to build from, or the organization's own brand, design and company materials. */
export type UploadKind = 'requirements' | 'organization';

export interface UploadedFile {
  name: string;
  size: number;
}

export type DocumentVerdict = 'ok' | 'warn' | 'block';

export interface DocumentFinding {
  /** The checker's finding id, for example `not-a-brd` or `office-macro-or-embedded`. */
  id: string;
  severity: 'block' | 'warn' | 'note';
  /** Plain-language reason, written by the checker. */
  message: string;
  /** A masked sample of what was found (first and last two characters), when there is one. */
  excerpt?: string;
  /** Secrets only: whether Studio can replace them in this kind of file (plain text) or the person has to fix the file. */
  redactable?: boolean;
  /** Secrets only: each place one was found and what it becomes. Never the secret itself. */
  changes?: SecretChange[];
}

/** One secret found in an uploaded file, as shown before anything is saved: where, a masked sample, and the example that replaces it. */
export interface SecretChange {
  /** The kind in plain words, for example "cloud access key". */
  kind: string;
  /** The line it is on; null when the file is not laid out in lines (a Word or PDF file). */
  line: number | null;
  /** For a zip: the file inside it. */
  file?: string;
  /** First and last two characters only. */
  masked: string;
  /** The example of the same shape that replaces it. */
  becomes: string;
}

/** The result of checking one uploaded file before anything is saved or an agent sees it. */
export interface DocumentReport {
  name: string;
  verdict: DocumentVerdict;
  findings: DocumentFinding[];
  /** How much a requirements file looks like a BRD, with what was and was not found; null for organization files and when unchecked. */
  looksLikeBrd: { score: number; found: string[]; missing: string[] } | null;
  /** Only for a zip of a BRD folder: what is inside it and each file's own result. */
  bundle?: BundleSummary;
}

/** One file inside a zip of a BRD folder, with the result of the same checks a direct upload gets. `path` is where it will be saved, relative to the zip's root. */
export interface BundleEntry {
  path: string;
  size: number;
  type: 'image' | 'text' | 'document' | 'file';
  verdict: DocumentVerdict;
  findings: DocumentFinding[];
}

/** What a zip of a BRD folder holds. Entries are in reading order (page-2 before page-10). */
export interface BundleSummary {
  entries: BundleEntry[];
  /** Files that were left out, each with the reason; `ignoredCount` is the exact total when the list is cut short. */
  ignored: { path: string; reason: string }[];
  ignoredCount: number;
  counts: { documents: number; text: number; images: number };
  /** How many files will be added. */
  keptCount: number;
  totalBytes: number;
  /** The one folder every file sits in, or null. */
  topFolder: string | null;
  /** A project name read from the content (a heading or the folder name), never from the zip's file name; null when unclear. */
  suggestedName: string | null;
}

/** The answer of POST /api/projects/check: one report per file, in the order the files were sent. */
export interface DocumentChecks {
  requirements: DocumentReport[];
  organization: DocumentReport[];
}

export type OrgGroupId = 'backend-skills' | 'frontend' | 'rules';

/** One stored entry of the Organization Artifacts library: a file, or a folder such as a skill. */
export interface OrgEntry {
  name: string;
  kind: 'file' | 'folder';
  /** Files inside a folder; 1 for a file. */
  fileCount: number;
  size: number;
  addedAt: string;
  /** What the document check found when it was added: the verdict and finding ids only. */
  check: { verdict: DocumentVerdict; findingIds: string[] };
  /** The projects this item is added to, by name, in the order of the project list. Empty when it is added to none. */
  projects: OrgProjectRef[];
}

/** A project, as the Organization Artifacts screens name it. */
export interface OrgProjectRef {
  slug: string;
  name: string;
}

export interface OrgGroup {
  id: OrgGroupId;
  label: string;
  /** What the group is for, in plain words. */
  purpose: string;
  files: OrgEntry[];
}

/** What an upload left out: the files of dependency and build folders of a UI template (node_modules, dist ...). */
export interface OrgLeftOut {
  count: number;
  folders: string[];
}

/** The organization's own skills, design guidance and rules, kept once; each project follows only the items added to it. */
export interface OrgLibrary {
  groups: OrgGroup[];
  /** Every project, so an item can be added to one. */
  projects: OrgProjectRef[];
  /** Only in the answer to an upload that left files out. */
  leftOut?: OrgLeftOut;
}

export type MessageRole = 'user' | 'assistant' | 'status';

export type WorkStatus = 'running' | 'done' | 'failed';

export type PermissionDecisionStatus = 'pending' | 'allowed' | 'declined';

/** What a user may see happen during a run. No reasoning, commands, paths or tool output. */
export type UiEvent =
  | { type: 'message'; id: string; role: MessageRole; text: string; at: string; /** The model that wrote an assistant reply, as the agent reported it or Settings named it; absent in older chats. */ model?: string; /** 'typed' only on words the person typed in the chat box (the ones Studio signs); absent on Studio's own button messages. */ source?: 'typed' }
  | { type: 'step'; id: string; label: string; stageId: string | null; at: string }
  /** A helper agent working for the main agent: who, its role, what it is doing (a plain label, never its words, commands or paths) and whether it is done. `id` is stable for one delegation. */
  | { type: 'agent'; id: string; name: string; role: string; status: 'working' | 'done'; activity: string | null; at: string }
  /**
   * Something the agent started that takes a while or keeps running (a test run, a build, a server), in plain words: no command, no output.
   * `id` is stable for one piece of work; a later event with the same id says it ended. A background piece stays 'running' until the run ends.
   */
  | { type: 'work'; id: string; label: string; status: WorkStatus; background: boolean; at: string }
  /**
   * The agent was refused something that needs the person's decision (installing, the internet). One card per question: `id` is stable, so a later event
   * with the same id carries the decision. `command` is only the matched command prefix (for Technical details); `note` says honestly what this agent can do with a yes.
   */
  | { type: 'permission'; id: string; classId: string; title: string; explanation: string; command: string | null; status: PermissionDecisionStatus; note: string | null; at: string }
  | { type: 'run'; status: RunStatus; at: string; detail: string | null }
  | { type: 'stages'; stages: StageView[]; approval: ApprovalRequest | null; at: string }
  | { type: 'cleared'; at: string };

export interface Sequenced {
  seq: number;
  event: UiEvent;
  /** Studio's signature over a message the person typed; absent on every other event. */
  sig?: string;
}

export type OutputKind = 'document' | 'diagram' | 'decision' | 'graph' | 'screens' | 'checks' | 'build' | 'file';

export type ModelFileKind = 'diagram' | 'decision' | 'form';

/** One model file (process, decision table or form) inside one saved version, or in the working copy. */
export interface ModelVersionFile {
  name: string;
  title: string;
  kind: ModelFileKind;
  /** Where the file lives (or lived) in the project. */
  sourcePath: string;
  /** What the browser reads: this version's own copy, or the live file for the working copy. */
  path: string;
}

/** A saved version of a model stage (`versions/<stage>/v<N>/`), or the working copy (version null). */
export interface ModelVersion {
  stageId: string;
  version: number | null;
  /** `<slug>-<stage>-v<N>`; null for the working copy. */
  name: string | null;
  status: string | null;
  createdAt: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  working: boolean;
  /** True for the highest saved version. */
  latest: boolean;
  /** An older project saved only the main process; the other files of that version were not kept. */
  partial: boolean;
  /** The manifest lists a file that is no longer in the version folder. */
  damaged: boolean;
  /** What the manifest says about the version, for example that it was converted from an older single-file version. */
  note?: string | null;
  /** The version was converted without a recorded hash, so its copy could not be checked against the original approval. */
  hashUnrecorded?: boolean;
  /** Working copy only: the latest saved version is partial and the working copy has more model files than it kept. */
  moreFilesThanLatest?: boolean;
  /** Working copy only: its files are not the same as the latest saved version. */
  differsFromLatest: boolean;
  files: ModelVersionFile[];
}

export interface ModelStageVersions {
  stageId: string;
  /** Saved versions, newest first, then the working copy last (when the project has live model files). */
  versions: ModelVersion[];
}

export interface OutputItem {
  id: string;
  kind: OutputKind;
  title: string;
  stageId: string | null;
  path: string;
  version: number | null;
  /** A plan version recorded in the project's state: `<slug>-<stage>-vN`, its status, and who approved it and when. */
  name?: string;
  status?: string;
  approvedAt?: string | null;
  approvedBy?: string | null;
  /** True when only the pipeline's saved copy exists (nothing in docs/): the file is the snapshot kept under .agents/artifacts. */
  snapshotOnly?: boolean;
  /** True when docs/ has a file for this version but its text is not the saved version's (an older edit in place). */
  docsDiffers?: boolean;
  /** True for the file the project's state records for this version; another file with the same version is only a stray copy. */
  recorded?: boolean;
}

export interface CheckResult {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface BuildGroup {
  heading: string;
  items: string[];
}

export interface AppSummary {
  files: string[];
  /** Screens and reusable interface parts found in the generated frontend, by readable name. */
  screens: string[];
  /** What the backend build contains, by kind (workflows, activities, workers), as recorded in the design bindings. */
  build: BuildGroup[];
  /** The quality gate's report, one entry per check; empty before it has run. */
  checks: CheckResult[];
  testsPassed: number | null;
  testsFailed: number | null;
}

/** Questions of a planning interview that still wait for the person. */
export interface OpenInterview {
  open: number;
  total: number;
}

export interface ProjectDetail {
  summary: ProjectSummary;
  /** The agentic choice of the project (names only): null before the person chose, `{ enabled: false }` for No. */
  agentic?: AgenticChoice | null;
  /** Set while a planning interview has unanswered questions: Studio offers the recommendation as a button. */
  interview?: OpenInterview | null;
  files: UploadedFile[];
  stages: StageView[];
  approval: ApprovalRequest | null;
  outputs: OutputItem[];
  /** Every model stage's saved versions with their own files, and the working copy; absent in older responses. */
  modelVersions?: ModelStageVersions[];
  app: AppSummary | null;
  /** The model that did the latest work, with the agent's name; null while unknown. */
  model?: { agent: string; id: string } | null;
}

export type ApprovalDecision = 'approve' | 'changes';

export interface UploadLimits {
  extensions: string[];
  /** Types each Organization Artifacts group accepts. Working material (a UI template, backend code, SQL, policy pages) is accepted as data: read as text, never run. */
  organizationExtensions: Record<OrgGroupId, string[]>;
  /** Types accepted as the files of a Camunda 7 project on the Migration page; `.zip` is a zip of the whole project, from which only the other types are kept. */
  migrationExtensions: string[];
  maxFiles: number;
  /** The most files one Organization Artifacts upload, or one group, may hold. */
  maxLibraryFiles: number;
  maxFileMb: number;
  /** A zip of a BRD folder (requirements) or of a Camunda 7 project (the migration), with these limits (guard_rules.json, replaceable from the environment). */
  bundle: { extension: string; maxMb: number; maxEntries: number; maxTotalMb: number; maxEntryMb: number; maxRatio: number; maxDepth: number };
}

/** One entry of a generated project's folder, as served by GET /api/projects/:slug/tree. `path` is relative to the project folder. */
export interface CodeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  children?: CodeNode[];
}

/** The root of the tree. `truncated` is set when the folder held more entries than Studio lists. */
export interface CodeTree extends CodeNode {
  truncated: boolean;
}

export type CodeKind = 'text' | 'image' | 'binary' | 'toolarge';

/** One generated file, as served by GET /api/projects/:slug/code. Content is present for text, `dataUrl` for images. */
export interface CodeFile {
  path: string;
  kind: CodeKind;
  language: string;
  size: number;
  content?: string;
  dataUrl?: string;
}

export interface TestSuite {
  name: string;
  passed: number;
  failed: number;
  skipped: number;
  /** True for a suite that runs the real process end to end (a process test), absent for a unit suite. */
  process?: true;
}

/** The kinds of business scenario a project may declare. */
export type ScenarioKind = 'happy-path' | 'gateway-branch' | 'dmn-rule' | 'error-boundary' | 'negative' | 'pega-coverage';

/** A business requirement as the BRD words it: the step's name and its rules. */
export interface ScenarioRequirement {
  id: string;
  name: string;
  text: string;
}

export interface TestScenario {
  id: string;
  name: string;
  status: 'passed' | 'failed' | 'not-run';
  /** What the scenario proves, in the design bindings' own words; absent when they give none. */
  description?: string;
  /** The names of the process steps the scenario walks through, outermost first; absent when the project has no diagram. */
  steps?: string[];
  /** Why the test exists, as the design bindings word it. */
  purpose?: string;
  /** The requirement ids (R1, R2...) the scenario protects, as declared. */
  requirementIds?: string[];
  /** The declared ids that could be found in the requirements graph, with the BRD's own words. Ids not found are left out. */
  requirements?: ScenarioRequirement[];
  kind?: ScenarioKind;
  /** Plain sentences saying what the scenario proves. */
  assertions?: string[];
  /** How long the run took, in milliseconds, when the results say. */
  durationMs?: number;
  /** For a failed scenario, the first line of what the results file says went wrong; absent when it says nothing. */
  failure?: string;
}

/** A test source file of the generated project and the suite of results it belongs to. */
export interface TestFile {
  path: string;
  suite: string;
}

/**
 * How completely a Pega migration was carried over, as `.claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py` wrote it to `<slug>-pega-coverage-report.json`:
 * every Pega workflow, step and edge is mapped, mapped with a stated deviation, or unsupported (listed with its reason, never dropped).
 */
export interface PegaCoverage {
  /** `camunda7` or `camunda8`, as the checker recorded it. */
  target: string | null;
  /** `code` (declared scenarios) or `tests` (executed results), as the checker recorded it. */
  phase: string | null;
  checkedAt: string | null;
  counts: { workflows: number; steps: number; edges: number; rows: number; mapped: number; deviation: number; unsupported: number; failing: number; withoutTest: number };
  /** The Pega rows that cannot be carried over, each with the reason the matrix gives. */
  unsupported: { pegaId: string; reason: string }[];
  /** Rows whose test failed or does not prove them. */
  failing: string[];
  /** Mapped rows that no executed test proves yet. */
  withoutTest: string[];
  errors: string[];
  warnings: string[];
}

/**
 * What the project's test runs left on disk, as served by GET /api/projects/:slug/tests. Studio only reads it.
 * `updatedAt` is the newest result file's time, null when there is none; `problems` counts result files that could not be read.
 */
export interface TestsReport {
  updatedAt: string | null;
  running: boolean;
  summary: { passed: number; failed: number; skipped: number };
  suites: TestSuite[];
  scenarios: TestScenario[];
  files: TestFile[];
  sources: string[];
  problems: number;
  /** Only for a Pega project's engine whose checker has written its report; absent otherwise. */
  pegaCoverage?: PegaCoverage;
  /** The kinds of test that ran (or did not), named as the run's own record names them; absent when nothing names them. */
  runs?: TestRun[];
}

/** One layer of tests (process, backend, frontend, ...) with the library that ran it, from `<slug>-tests-run.json` or, failing that, named from the result files found. */
export interface TestRun {
  layer: string;
  /** The test library's own name, when a file states it. */
  framework?: string;
  version?: string;
  command?: string;
  passed: number;
  failed: number;
  skipped: number;
  /** Why the layer did not run; present only for a layer that did not. */
  notRun?: string;
  /** True when Studio named the layer from the result files it found, not from a run record. */
  derived?: boolean;
}

/** How one step of a Camunda 7 to 8 migration stands, in words a business reader can use. */
export type MigrationStageState = 'not-started' | 'working' | 'waiting' | 'attention' | 'done';

/** One short evidence line under a step. `tone` is how it reads: good (worked), warn (check), bad (needs a decision), quiet (information). */
export interface MigrationLine {
  tone: 'good' | 'warn' | 'bad' | 'quiet';
  text: string;
}

/** What the migration did with the parts of the Camunda 7 solution a step covers. */
export interface MigrationBuckets {
  converted: number;
  partial: number;
  notConverted: number;
}

export interface MigrationStageReport {
  id: string;
  label: string;
  /** What this step does, in one plain sentence. */
  purpose: string;
  state: MigrationStageState;
  /** The result so far, in one sentence. */
  headline: string;
  metrics: { label: string; value: string }[];
  lines: MigrationLine[];
  buckets: MigrationBuckets | null;
  /** Files a person can open, as paths inside the project (only ones Studio may read). */
  files: { label: string; path: string }[];
}

/** The whole migration as a story: every step with its numbers, read from the files the pipeline wrote. Nothing here is written by an AI. */
export interface MigrationReport {
  updatedAt: string | null;
  /** Null before the first inventory. */
  solution: { name: string; target: string | null; processes: number; elements: number; decisions: number; javaClasses: number } | null;
  /** The final tally when the outcome report exists, else the running tally from the converted models. */
  totals: MigrationBuckets & { final: boolean };
  /** Null until the outcome report is generated. */
  outcome: { verdict: string; confidence: string; openItems: number; stubs: number } | null;
  stages: MigrationStageReport[];
}

/** One static check: a review of the converted files, with what it looks at and what a failure means. */
export interface VerificationCheck {
  id: string;
  name: string;
  status: 'pass' | 'warn' | 'fail' | 'not-run';
  detail: string;
  how: string;
  failMeans: string;
}

/** One dynamic test case, worked out from one converted BPMN, and whether a scenario covers it. */
export interface VerificationCase {
  id: string;
  kind: 'path' | 'boundary' | 'message' | 'timer' | 'signal' | 'worker-contract' | 'idempotency' | 'decision' | 'decision-rule';
  title: string;
  status: 'passed' | 'failed' | 'covered-not-run' | 'gap' | 'proposed';
  coveredBy: string[];
  /** `end-event`: covered by a scenario that records only its end event, so the exact branch is not confirmed. */
  precision?: 'exact' | 'end-event';
}

export interface VerificationProcess {
  processId: string;
  name: string;
  file: string;
  cases: VerificationCase[];
  coverage: { flowsCovered: number; flowsTotal: number; endsCovered: number; endsTotal: number };
  summary: { passed: number; failed: number; notRun: number; gaps: number; proposed: number; pathCases: number };
}

/** The two kinds of testing of a migration and the tests that exist, read from the file `verification.py` wrote. */
export interface VerificationReport {
  /** False until the verification has run once. */
  available: boolean;
  generatedAt?: string;
  static?: { checks: VerificationCheck[]; summary: { pass: number; warn: number; fail: number; 'not-run': number } };
  dynamic?: {
    processes: VerificationProcess[];
    scenarios: { scenarioId: string; processId: string; description: string; cpt: string | null; runtime: string | null }[];
    summary: { passed: number; failed: number; notRun: number; gaps: number; proposed: number; total: number };
  };
  testsCreated?: { file: string; tests: number; kind: string }[];
  /** The written reports of each run, newest first, as paths inside the project. */
  reports: { label: string; path: string }[];
}

/** Where a model's price came from: the agent's own report, the person's price file, or the committed table. */
export type CostPriceSource = 'agent' | 'custom' | 'table';

export interface CostTokens {
  input: number;
  output: number;
  /** Read from the cache: priced far below plain input. */
  cacheRead: number;
  /** Written to the cache: priced above plain input. */
  cacheWrite: number;
}

/** What the coding agent used on a project and what that costs, estimated. Never a bill: it is for seeing where the work goes. */
export interface CostReport {
  available: boolean;
  /** Said when nothing can be shown. */
  reason?: string;
  estimated: true;
  tokens: CostTokens;
  /** Null when no model used has a price row, so no figure is made up. */
  usd: number | null;
  /** One row per model and effort level it ran at (`effort` is absent when the agent has no such setting or none was chosen). */
  byModel: { /** The coding agent (CLI) that used this model. */ agent: string; model: string; effort?: string; tokens: CostTokens; usd: number | null; priceSource: CostPriceSource | null }[];
  /** The coding agents whose usage is counted. */
  agents: string[];
  /** True when the person's own price file is in use. */
  customPrices: boolean;
  /** A rough split by the stage that was open when the work happened. */
  /** `conversation` is how much the main agent carried into each request (tokens) and how often its cache was written again; only for an agent that records every request. */
  byStage: { id: string; label: string; tokens: CostTokens; usd: number | null; conversation?: { average: number; largest: number; rebuilds: number } }[];
  /** The part of the total used by helpers (subagents) the agent started; absent when there were none or the agent does not say. */
  helpers?: { tokens: CostTokens; usd: number | null };
  sessions: number;
  unpricedModels: string[];
  pricesReadAt: string;
  pricesSource: string;
}

/** Where the person says one secret or setting lives. Never the value: a name, a path or a secret-manager id. */
export interface SecretReference {
  source: 'env' | 'file' | 'manager' | 'later';
  ref?: string;
}

export interface SecretRow {
  name: string;
  /** A secret (password, token, client secret) or a setting (address, id, region). Both get the same question. */
  kind: 'secret' | 'setting';
  purpose: string;
  usedBy: string[];
  required: boolean;
  reference: SecretReference | null;
  /** Whether Studio can see it where the person said it is. `not-checked` for a secret manager. Never carries the value. */
  presence: 'set' | 'missing' | 'not-checked' | 'unreferenced' | 'later';
}

/** The answer of GET /api/projects/:slug/secrets: what the migration needs and where the person keeps it. */
export interface SecretsView {
  secrets: SecretRow[];
  /** Required names still without an answer. */
  waiting: number;
}

/** One address of the running application, with whether it answered when Studio last asked. */
export interface LiveLink {
  name: string;
  url: string;
  description?: string;
  status: 'up' | 'down';
  /** Whether the page lets itself be shown inside Studio, from the headers it answered with. Absent when it did not answer. */
  embeddable?: boolean;
}

/** A route that needs a value in its address (an id), so no address can be given for it. */
export interface LivePattern {
  name: string;
  route: string;
}

/** How a person can bring a server back; shown as text, never run by Studio. `cwd` is relative to the project folder. */
export interface LiveStart {
  name: string;
  cwd: string;
  command: string;
}

/** A program that has to be running before the backend can start (the process engine); shown as text, never run by Studio. */
export interface LivePrerequisite {
  name: string;
  command: string;
}

/**
 * The backend's address and how to start it. `baseUrl` is null for a backend with no web address (a worker); `status` is then
 * null too. `note` is one plain sentence about something missing on this computer (the Camunda version that is not installed).
 */
export interface LiveBackend {
  baseUrl: string | null;
  healthUrl?: string;
  status: 'up' | 'down' | null;
  start: LiveStart[];
  prerequisites: LivePrerequisite[];
  note?: string;
}

/**
 * The running application's addresses, as served by GET /api/projects/:slug/live. They come from the file the pipeline
 * wrote, kept only when safe, and every one was checked from this computer just now. `problems` counts what was dropped.
 * `inferred` is true when there was no such file and the addresses are the ones the generated code points to.
 */
export type LiveInfo =
  | { available: false; problems: number }
  | {
      available: true;
      updatedAt: string | null;
      baseUrl: string | null;
      baseStatus: 'up' | 'down' | null;
      screens: LiveLink[];
      services: LiveLink[];
      patterns: LivePattern[];
      inferred: boolean;
      start: LiveStart[];
      /** The backend's own address and start steps; null when neither the file nor the code says where it runs. */
      backend: LiveBackend | null;
      problems: number;
      checkedAt: string;
    };

/** The local Camunda runtime families: Camunda 8 Run and Camunda 7 Run. */
export type RuntimeFamily = 'c8' | 'c7';

/**
 * What runs of the local Camunda runtime a project's engine needs, as served by GET /api/projects/:slug/runtime. `problem` is the one plain sentence
 * that says why it cannot be started (not installed, or another version installed than the project needs); `runningMismatch` is true when
 * the engine that runs is not the version the project needs; `otherRunning` names the other runtime when it holds the port.
 */
export interface RuntimeState {
  family: RuntimeFamily;
  label: string;
  port: number;
  running: boolean;
  runningVersion: string | null;
  url: string | null;
  wanted: string | null;
  installedVersions: string[];
  install: string | null;
  problem: string | null;
  runningMismatch: boolean;
  otherRunning: { family: RuntimeFamily; label: string; version: string | null } | null;
  message: string;
}
export type RuntimeInfo = { available: false } | ({ available: true } & RuntimeState);

/** The answer of POST /api/projects/:slug/runtime/<start|stop|restart>: what was done, in a sentence, and which other runtime was stopped to make room. */
export interface RuntimeActionResult {
  family: RuntimeFamily;
  action: 'start' | 'stop' | 'restart';
  version: string | null;
  ready: boolean;
  stopped: number[];
  stoppedOther: { family: RuntimeFamily; label: string; version: string | null; stopped: number[] } | null;
  clock: Record<string, string>;
  url: string | null;
  message: string;
}

/** One column of a table, as far as the database design or the migrations say. */
export interface DataColumn {
  name: string;
  type: string;
  primaryKey: boolean;
  nullable: boolean;
  references?: { table: string; column: string };
}

/** A table read from DDL. `partial` is true when its definition could not be read in full. */
export interface DataTable {
  name: string;
  columns: DataColumn[];
  indexes: string[];
  file?: string;
  partial?: boolean;
}

/** A process step that reads or writes a table. `elementId` is empty when the diagram has no matching element. `inferred` is true when the link rests on a name match only (singular, plural or case differs). */
export interface DataLink {
  table: string;
  elementId: string;
  elementName: string;
  access: 'writes' | 'reads';
  inferred: boolean;
}

export interface DataMigration { file: string; order: number; tables: string[] }
export interface DataClassFile { table: string; name: string; file: string }
/** A process variable and the steps that write and read it: where the data lives when there is no database. */
export interface DataVariable { name: string; writtenBy: string[]; readBy: string[] }

/** The data model of a project, as served by GET /api/projects/:slug/data-model. Parsed from files, never executed. */
export interface DataModel {
  source: 'design' | 'migrations' | 'none';
  tables: DataTable[];
  links: DataLink[];
  migrations: DataMigration[];
  classes: DataClassFile[];
  gaps: { designedNotBuilt: string[]; builtNotDesigned: string[] };
  variables: DataVariable[];
  /** True when a size limit (tables, migrations or file size) left something out. */
  truncated: boolean;
}

/** What implements one step of the process diagram, read from the design bindings, the build plan and the diagram itself. */
export interface BuildMapImplementation {
  /** Short name shown on the badge: the class, the connector or the decision table. */
  label: string;
  className?: string;
  /** Path of the class (or decision table) file inside the project, when it was found. */
  file?: string;
  workerType?: string;
  templateId?: string;
  templateVersion?: string;
  /** The decision table's name. */
  decision?: string;
  /** Why it was built this way, as the design bindings recorded it. */
  reason?: string;
}

export interface BuildMapElement {
  id: string;
  name: string;
  kind: 'worker' | 'connector' | 'decision' | 'user' | 'other';
  implementation?: BuildMapImplementation;
  reads: string[];
  writes: string[];
  errors: string[];
  tests: { scenarioIds: string[]; status: 'passed' | 'failed' | 'not-run' | 'none' };
  /** The bindings name this step but the diagram no longer has it. */
  missingInDiagram?: boolean;
}

/** The process diagram joined with what was built for each step; read from files, never run. */
export interface BuildMap {
  /** The diagram the Diagram tab shows, or null when the project has none. */
  diagramPath: string | null;
  elements: BuildMapElement[];
  /** Plain remarks about what could not be joined. */
  notes: string[];
  /** The scenarios that cover at least one element, with how each last ended. */
  scenarios: TestScenario[];
}


/** What GET /api/migration/check-source says about the place a person named. Counts and a suggested title only, never contents. */
export interface MigrationSourceCheck {
  ok: boolean;
  /** What was found at the path; null when nothing was. */
  kind: 'folder' | 'file' | null;
  processes: number;
  decisions: number;
  forms: number;
  projectFiles: number;
  /** True when the folder was too large to count completely. */
  truncated: boolean;
  /** The solution name the project suggests (its pom's name or artifact), or null. */
  title: string | null;
  /** One plain sentence: what was found, or why it cannot be used. */
  message: string;
}

/** What GET /api/migration/check-name says about a solution name. */
export interface MigrationNameCheck {
  slug: string;
  available: boolean;
  message: string;
}

/** Where the Camunda 7 project is: a folder or file on this computer (read in place), or the files uploaded into the project. */
export type MigrationSource = { kind: 'folder'; path: string } | { kind: 'upload' };

/** What a person answered on the Migration page; kept with the project and told to the agent in the first prompt. */
export interface MigrationRequest {
  source: MigrationSource;
  /** The Camunda 8 version to migrate to. */
  target: string;
  /** Approve automatically where there are no blockers or open decisions. */
  auto: boolean;
  /** Also propose optimizations after a green migration. */
  optimize: boolean;
}

/** How far the security review of a project has got: the first word of its verdict. */
export type SecurityState = 'not-run' | 'untriaged' | 'blocked' | 'passed' | 'incomplete';

/** One problem the security review found, in plain words; the exact names live in `details` (shown only when opened). */
export interface SecurityFinding {
  title: string;
  severity: 'Critical' | 'High' | 'Medium' | 'Low';
  blocking: boolean;
  statusWord: string;
  where: string;
  whyItMatters: string;
  howToFix: string;
  details: { rule: string; cwe: string; file: string; line: number; evidence: string; detectedBy: string; confidence: string; reviewerNotes: string[] };
}

/**
 * The security review as served by GET /api/projects/:slug/security: `security/summary.json`, which .claude/skills/camunda-security-review/scripts/security_summary.py
 * renders from the scan (the same words every time, no AI text). Studio only reads it.
 */
export interface SecurityReport {
  state: SecurityState;
  verdict: string;
  checkedAt: string | null;
  countsText: string;
  counts: { critical: number; high: number; medium: number; low: number; harmless: number; excepted: number };
  findings: SecurityFinding[];
  notChecked: { what: string; why: string }[];
  acceptedRisks: { what: string; why: string; condition: string }[];
  details: { rules: string[]; published: string[]; tools: { ran: string[]; /** One plain line per check that ran: its id and what it looked at, as the review wrote them. */ details?: { id: string; what: string }[]; skipped: { tool: string; reason: string }[]; failed?: { tool: string; error: string }[] }; engines: string[]; mergeNotes: string[]; reviewerSummary: string };
}

/**
 * The automatic checks of the Code stage (the build's own `graph_check` report), read from the project folder and put in plain
 * words. Only the `details` of each problem hold machine names: rule ids, file names, element ids and the original message.
 */
export type ChecksSeverity = 'serious' | 'fix' | 'look';
export type CheckOutcome = 'passed' | 'problems' | 'could-not-run';
export type CheckPhase = 'code' | 'tests';

export interface CheckProblem {
  severity: ChecksSeverity;
  title: string;
  /** In plain words; empty when the report does not say. */
  where: string;
  whatIsWrong: string;
  howToFix: string;
  details: { check: string; rule: string; file: string; element: string; level: string; message: string; detail: string };
}

export interface CheckRow {
  id: string;
  name: string;
  phase: CheckPhase;
  outcome: CheckOutcome;
  /** Problems the check found (every severity). */
  problems: number;
  serious: number;
  /** Things worth a look that do not fail the check. */
  notes: number;
}

export interface CheckGroup {
  key: string;
  checkId: string;
  /** The plain name of the check (for a governance rule, of the rule). */
  title: string;
  /** The plain name of the check the group belongs to; the same as `title` unless the group is one rule of a check. */
  checkName: string;
  serious: number;
  problems: CheckProblem[];
}

export interface ChecksReport {
  /** `not-run` when no report exists yet. */
  state: 'not-run' | 'passed' | 'problems';
  checkedAt: string | null;
  /** The phases whose reports exist: the code phase, and the tests phase once it has run. */
  phases: CheckPhase[];
  checks: CheckRow[];
  groups: CheckGroup[];
  problemCount: number;
  seriousCount: number;
  notChecked: { what: string; why: string; technical: string }[];
  /** True when the report held more problems than are listed. */
  truncated: boolean;
}

/** How a catalog asset is used in the organization's projects (Camunda Hub's own words). */
export type CatalogUsageStatus = 'UP_TO_DATE' | 'UPDATE_AVAILABLE' | 'DEPRECATED' | 'UNUSED' | 'RETIRED';

/** One asset of the organization's Camunda Hub catalog. */
export interface CatalogAsset {
  assetKey: string;
  name: string;
  resourceId: string;
  shortDescription: string | null;
  category: string | null;
  tags: string[];
  latestVersion: number;
  /** True when the asset was taken off the catalog. */
  unpublished: boolean;
  /** ISO date-time. */
  created: string;
  /** ISO date-time. */
  updated: string;
  usage: { status: CatalogUsageStatus; workspaceCount: number; projectCount: number; projectsOnLatestVersionCount: number };
}

/** The answer of POST /api/connectors/catalog/sync: what Camunda Hub listed, read once, on the person's click. */
export interface CatalogResult {
  assets: CatalogAsset[];
  /** How many assets Hub says match; more than `assets.length` when the list was cut off. */
  total: number;
  /** ISO date-time of this read. */
  fetchedAt: string;
}

/** Where a template in Studio's own library came from. */
export type TemplateSource = 'hub' | 'local' | 'marketplace';

/** Whether a connector works with a Camunda version, by the range it declares itself: it fits, it is for other versions, or it does not say. */
export type TemplateFit = 'fits' | 'other' | 'unknown';

/** One connector template in Studio's own library (the copy builds use). */
export interface TemplateSummary {
  id: string;
  name: string;
  version: number;
  description: string | null;
  source: TemplateSource;
  /** The Camunda Hub catalog asset it was pulled from, when it was. */
  assetKey: string | null;
  /** ISO date-time of the last change. */
  updatedAt: string;
  /** The version last published to Camunda Hub from here; null when never. */
  publishedVersion: number | null;
  historyCount: number;
  /** The Camunda range the template declares (`engines.camunda`); null when it declares none. */
  engine?: string | null;
  /** How it relates to the Camunda version the list was asked for; absent when none was asked for. */
  fit?: TemplateFit;
}

/** A backup of an earlier state of a template: kept whenever a template is replaced, edited, restored or removed. */
export interface TemplateHistoryEntry {
  file: string;
  version: number;
  savedAt: string;
}

export interface TemplateDetail extends TemplateSummary {
  /** The element template JSON. */
  template: Record<string, unknown>;
  /** The README (Markdown) published with the template. */
  readme: string;
  category: string | null;
  tags: string[];
  history: TemplateHistoryEntry[];
}

/** What a template contains in a publish: shown to the person before anything is sent. */
export interface PublishPlan {
  /** The template being published. */
  publishing: { id: string; name: string; version: number };
  /** Templates published from here earlier, sent again unchanged so Hub does not unpublish them. */
  alsoSent: { id: string; name: string; version: number }[];
}

/** What the editor sends to create or change a template. */
export interface TemplateBody {
  template: Record<string, unknown>;
  readme?: string;
  category?: string | null;
  tags?: string[];
}

/** One of Camunda's built-in connectors, from the Marketplace index: every version with the Camunda range it needs and where its template file is. */
export interface MarketplaceConnector {
  templateId: string;
  /** A readable name made from the id. */
  name: string;
  /** Newest first. */
  versions: { version: number; ref: string; engine: string | null }[];
}

/** The Marketplace index as Studio last read it. */
export interface MarketplaceIndex {
  fetchedAt: string;
  connectors: MarketplaceConnector[];
}

/** What the Marketplace tab shows: each connector with its newest version for one Camunda version. */
export interface MarketplaceList {
  fetchedAt: string;
  /** The Camunda version the list is for: the one asked for, else the one chosen in Settings; null while none is chosen (nothing is then listed). */
  camunda: string | null;
  /** How many connectors are left out because no version of them works with it. */
  hidden: number;
  items: { templateId: string; name: string; version: number | null; engine: string | null }[];
}

/** Deterministic mapping produced by the Pega connector migration skill (pega-connector-to-camunda8 / -camunda7). */
export interface PegaConnectorMappingView {
  pegaName: string;
  pegaClass: string;
  match: 'one_to_one' | 'partial' | 'no_ootb';
  targetName: string;
  targetId: string;
  /** True when Studio recorded this 1:1 mapping directly as the step's choice. */
  autoApplied?: boolean;
  unresolved: string[];
  notes: string[];
}

/** One connector step of a project (from its requirements graph): what the person is asked to choose a connector for. */
export interface ConnectorStepView {
  connectorNodeId: string;
  /** What the person reads: the system the step talks to. */
  title: string;
  /** What the connector does with it, in plain words (for example "Sends data out · REST"). */
  subtitle: string;
  protocol: string;
  direction: string;
  targetSystem: string;
  ootbTemplateHint: string;
  /** Only the connectors that fit this step, from each source; an empty list means that source has none. */
  options: ConnectorOptionsView;
  /** The connector steps this card stands for: one, or several that are alternatives for the same decision step (for example two providers of one assessment). */
  members: { connectorNodeId: string; label: string }[];
  /** More than one member: the person picks one connector for the whole decision step. */
  alternatives: boolean;
  /** No connector on offer fits this step: the person is told to create a custom one. */
  noMatch: boolean;
  /** Present when the step is a Camunda 7 Java delegate (a migration): what it is and what Studio recommends. The person still decides. */
  delegate?: DelegateInfo;
  /** The engine's own options for this step (a Camunda 7 project and any engine without Camunda 8 connectors); empty or absent for Camunda 8, where `options` holds the lists. */
  engineOptions?: EngineOptionView[];
  /** Present for Pega-to-Camunda projects when the Pega connector mapping skill matched this step. */
  pegaMapping?: PegaConnectorMappingView;
}

/** Which set of options a project's connector choices offer. */
export type ConnectorFamily = string;

/** One option of an engine's own set (for example "External task worker" for Camunda 7), in plain words. */
export interface EngineOptionView {
  /** Stable id, recorded as `templateId` with the set's `source`. */
  id: string;
  label: string;
  /** One plain sentence: what it does and when it fits. */
  explanation: string;
  /** The technical side (shown behind "Technical details"). */
  details?: string;
  /** What it needs or what to know, in words ("Java 17 or later"). */
  requirements: string[];
  /** A short tag for the card ("Community extension · Java 17+"). */
  badge: string;
  /** Studio's suggestion for this kind of step. */
  recommended: boolean;
  /** Present when the project cannot use it (for example its Camunda version is too old), saying why. */
  unavailable?: string;
}

/** What the choices screen says and shows for the project's kind: wording, and which lists of Camunda 8 connectors are shown at all. */
export interface ConnectorProfileView {
  family: ConnectorFamily;
  /** True when the project's kind has options of its own (not the Camunda 8 lists). */
  ownOptions?: boolean;
  /** The card's title while a choice is still waiting, and when all are recorded. */
  heading: string;
  headingDone: string;
  /** A sentence that says what the choices are limited to; empty for Camunda 8. */
  scopeNote: string;
  /** What the person reads above the engine's options. */
  optionsHeading: string;
  /** What "Let the agent decide" means for this project. */
  agentDecideNote: string;
  /** Whether "Do not build this step" is offered. */
  canSkip?: boolean;
  /** Which Camunda 8 lists are shown: all of them for Camunda 8, none for any other kind of project. */
  sources: { orkest: boolean; hub: boolean; marketplace: boolean };
  /** Whether "Create a custom connector" (Settings > Connectors) is offered. */
  customConnector: boolean;
  /** What the project page calls this screen (the header button and the drawer title), and what one choice is called in a sentence. */
  label?: string;
  noun?: string;
}

/** What the migration's static reading says about one Camunda 7 delegate, so the person can choose with the facts in front of them. */
export interface DelegateInfo {
  c7Class: string;
  class: 'clean' | 'needs-refactor' | 'needs-redesign';
  reasons: string[];
  recommended: 'worker' | 'connector';
  recommendedWhy: string;
  /** The process steps that call it. */
  elements: string[];
  /** Present when the step is a Camunda 7 connector task (not Java code): the question and options exactly as the migration tools wrote them. */
  connectorTask?: ConnectorTaskInfo;
}

/** A Camunda 7 connector task that needs the person's decision. The words and options come from .claude/skills/migrate-pipeline/scripts/c7c8/connect.py, never from Studio. */
export interface ConnectorTaskInfo {
  connectorId: string;
  /** A plain sentence: which task, what it calls. */
  summary: string;
  recommended: 'connector' | 'worker' | 'custom';
  /** The ways to settle it, recommended first. */
  options: { id: 'connector' | 'worker' | 'custom'; label: string; explanation: string }[];
}

/** What Studio recorded for one step: a pick by the person, or "leave it to the agent". */
export interface ConnectorChoiceView {
  decision: 'user' | 'agent' | 'skip' | 'worker' | 'custom' | 'adapter';
  alternativeTo?: string;
  templateId?: string;
  templateVersion?: number;
  /** orkest, hub, builtin: a Camunda 8 template. engine: one of the project's own options (`templateId` is its id); on an agent decision it limits the agent to the project's own set. */
  source?: 'orkest' | 'hub' | 'builtin' | 'engine';
  chosenAt: string;
}

/** What a connector can be chosen from. */
export interface ConnectorOptionsView {
  /** `origin`: where Studio got its copy (made here, pulled from Camunda Hub, or added from the Marketplace). */
  orkest: { templateId: string; name: string; version: number; origin: 'local' | 'hub' | 'marketplace' }[];
  hub: { templateId: string; name: string; latestVersion: number; inOrkest: boolean; orkestVersion: number | null }[];
  builtin: { templateId: string; name: string; version: number; versions: number[] }[];
  /** Listed on Camunda Marketplace (marketplace.camunda.com). With `hasTemplate` it can be chosen; without, it is a listing to open. */
  community: { templateId: string; name: string; vendor: string | null; url: string; version: number | null; hasTemplate: boolean }[];
}

/** The answer of GET /api/projects/:slug/connector-choices, and of every change to it. */
export interface ConnectorChoicesView {
  steps: ConnectorStepView[];
  choices: Record<string, ConnectorChoiceView>;
  /** The record was changed outside Studio and is no longer trusted: the person is asked to choose again. */
  tampered: boolean;
  /** Studio is still reading the built-in connectors' template files in the background, so the lists may grow: ask again in a few seconds. */
  pending: boolean;
  /** Wording and sources for the project's kind. Absent means Camunda 8. */
  profile?: ConnectorProfileView;
  /** The Camunda 8 version the lists are for: the project's own; null when none is chosen. Absent for a project of another kind. */
  camunda?: string | null;
  /** Plain sentences about connectors that are left out of the lists, and why. */
  notes?: string[];
  /** For a step (by its first node id): why the recorded choice no longer fits. The record itself is left as the person made it. */
  problems?: Record<string, string>;
}

/** What the person picks for one step; the version is always Studio's own, never the request's. */
export type ConnectorPick =
  | { decision: 'agent' }
  /** Do not build this step. */
  | { decision: 'skip' }
  | { decision: 'worker' }
  | { decision: 'custom' }
  | { decision: 'adapter' }
  | { decision: 'user'; source: 'orkest' | 'hub' | 'builtin' | 'community' | 'engine'; templateId: string };

/** One end of a connection in a Pega workflow graph. */
export interface PegaEdgeNode { id: string; label: string; type: string; objectType?: string }

/** One field on the screen a connection shows, as the Pega export's own rules describe it. `decoded: false` means the property's rule was not in the export. */
export interface PegaEdgeField { property: string; label: string; type?: string; validation?: string; choices?: string[]; decoded?: false }

/** Everything known about one connection (edge) of a Pega workflow graph, as served by GET /api/projects/:slug/pega-to-camunda/edge. */
export interface PegaEdgeDetail {
  edge: { id: string; relationship: string; confidence?: number; status?: string; evidence?: string };
  workflow: { id: string; name: string; className: string; ruleset: string };
  from: PegaEdgeNode;
  to: PegaEdgeNode;
  /** What fires the connection: its kind (for example an action), the rule's name and the label the person sees. Null when it is followed automatically. */
  trigger: { kind: string; name: string; label: string } | null;
  /** One plain sentence saying what the connection does. */
  summary: string;
  flowAction?: {
    name: string; label: string; className: string; ruleset: string; usedAs?: string; visible?: string;
    buttons: Record<string, string>; behaviour: Record<string, string>; created?: string; updated?: string; updatedBy?: string;
  };
  screen?: { section: string; label: string; fields: PegaEdgeField[] };
  relatedRules: { type: string; status: string; evidence: string }[];
  /** Passages of the documentation the person added that mention this connection. */
  documentation: { file: string; text: string }[];
  /** The screen pictures the person added (the agent reads them; Studio only lists them). */
  screenPictures: string[];
  /** What could not be found, in plain words, so a gap is never mistaken for an empty answer. */
  notes: string[];
}

/** How far the planning interview of a Pega project is (see server/src/pega-interview.ts). `unverified` lists answers whose quoted words are not in the person's messages. */
export interface PegaInterview {
  state: 'none' | 'open' | 'complete';
  total: number;
  answered: number;
  open: { id: string; question: string }[];
  unverified: string[];
  /** Titles of the checks on the export that need a decision but have no question in the interview yet. */
  missingChecks?: string[];
  /** Open points of the conversion report (a partly converted rule, an ambiguous reference, an untranslated condition...) that no question of the interview names yet. */
  missingCandidates?: { id: string; question: string }[];
}

/** One check on a Pega export, in plain words (see services/pega-to-camunda/export_checks.py). */
export interface PegaCheck { id: string; title: string; state: string; needsDecision: boolean; statement: string }
export interface PegaNameComparison { both: string[]; onlyExport: string[]; onlyDocument: string[] }
export interface PegaContentGroup { type: string; title: string; count: number; countedOnly: boolean; names: string[]; /** How many of the kind were read, and the names of those that were not. Absent from a service older than this field. */ readCount?: number; unreadNames?: string[] }
/** One record the export lists that was not read, in plain words: what it is, why, and what that means. */
export interface PegaUnreadRecord { kind: 'rule' | 'history'; type: string; typeTitle: string; name: string; reason: string; technicalReason: string; effect: string }
export interface PegaChecks {
  /** `line` and `evidence` are set for a version line Orkest lists; `evidence` is how well that line is backed by recorded real exports (for audit, not a warning). */
  version: PegaCheck & { found: string | null; supported: string[]; line?: string | null; evidence?: { level: 'verified' | 'not_verified'; runs: number } | null };
  records: PegaCheck & { read: number | null; total: number | null; history: number; real: { type: string; typeTitle: string; name: string }[]; readingErrors?: number; unread?: PegaUnreadRecord[]; unreadTotal?: number; unreadTruncated?: boolean };
  contents: PegaCheck & { history: number; dataRows: number; total: number; groups: PegaContentGroup[]; listCap?: number; historyTitle?: string; dataRowsTitle?: string };
  sources: PegaCheck & { documents: string[]; screenshots: number; stages: PegaNameComparison; statuses: PegaNameComparison };
  needsDecision: string[];
}

/** Where a setting's value comes from, in the words the card shows. Never the value. */
export type RequiredEnvSource = 'this project' | 'all projects' | 'Orkest .env' | 'computer environment';
/** Whether the secret store on this computer can be read and saved to, and in plain words what to do when it cannot. Never holds a value. */
export interface SecretStoreView { ready: boolean; state: 'ready' | 'no-token' | 'unreachable' | 'not-set-up' | 'locked' | 'refused'; message: string }
/** How to get a value, in plain words: numbered steps, what a valid value looks like (with a made-up placeholder), and a page to read more. `unverified` asks the person to check with their administrator. */
export interface RequiredEnvHelp { steps: string[]; format: string | null; link: string | null; unverified: boolean }
/** A setting the generated project needs from the person, by NAME only (never a value). `present` says whether it has a value yet, `source` where it comes from. */
export interface RequiredEnvVariable { name: string; purpose: string; neededFor: string; optional: boolean; present: boolean; source: RequiredEnvSource | null; help: RequiredEnvHelp | null; /** A value is saved for all projects under this name; a person has not approved it for this project yet. */ sharedWaiting?: boolean }
/** `maxLength` is the longest value the server accepts (from configuration/required-env.json); `storedIn` names the place in the secret store the typed values are kept in, `exampleFound` says whether the generated project already holds a .env.example. */
export interface RequiredEnvView { variables: RequiredEnvVariable[]; maxLength: number; storedIn: string; exampleFound: boolean; /** Absent only in an older answer. */ store?: SecretStoreView; /** The names the process uses to reach other systems: a local Camunda reads them only when Studio starts it. */ connectorNames?: string[] }

/** One card of the Camunda 7 project's graph in a migration: what it is, in the words a person uses, never a file path. */
export interface MigrationGraphNode { id: string; kind: 'process' | 'start' | 'end' | 'decision' | 'task' | 'person' | 'code' | 'form' | 'error'; label: string; process: string | null }
/** GET /api/projects/:slug/migration-graph: the processes of the Camunda 7 project with their steps, the code behind them, forms and errors. */
export interface MigrationGraph { nodes: MigrationGraphNode[]; edges: { from: string; to: string; rel: string }[] }

/** One block of the plain-English side of a Pega item: a heading with sentences, a list and/or label-value facts. */
export interface PegaEnglishSection { heading: string; paragraphs?: string[]; items?: string[]; facts?: { label: string; value: string }[] }
/** Where the XML of an item came from: the export's own XML file, a piece of it, or the decoded record rendered with a fixed mapping. */
export type PegaXmlSource = 'export-xml' | 'export-xml-excerpt' | 'rendered-record' | 'none';
export interface PegaItemLink { id: string; label: string; relation: string }
/** Everything the Pega graph holds about one workflow, step or rule: its plain English and its XML, served on demand. */
export interface PegaItemDetail {
  id: string;
  kind: 'workflow' | 'step' | 'rule';
  kindLabel: string;
  title: string;
  subtitle?: string;
  /** The Camunda target the person selected ("Camunda 8.9"): what "becomes" refers to. */
  target?: string;
  english: PegaEnglishSection[];
  xml: { text: string; source: PegaXmlSource; file?: string; note: string; truncated: boolean; totalChars: number };
  related: PegaItemLink[];
  parent?: PegaItemLink;
}

/** One line of the report: a Pega rule or flow of the export, and what in it is still unclear. */
export interface PegaReportRow { id: string; name: string; kind: string; kindLabel: string; className: string; openPoints: string[] }
export interface PegaConversionReport {
  schemaVersion: 1;
  title: string;
  application: string;
  /** The Camunda engine and version the person selected for this project; every target in the report is of this version only. */
  target: { engine: string; engineName: string; version: string; versionSelected: boolean; label: string };
  generatedAt: string;
  sources: string[];
  counts: { workflows: number; steps: number; connections: number; rulesInExport: number; rulesModelled: number; recordsInExport: number; recordsDecoded: number };
  rows: PegaReportRow[];
  groups: { kind: string; label: string; total: number }[];
  openQuestions: string[];
  markdownFile: string | null;
}
