import { readHandedOverPegaGraph, readMigrationGraph, readRequirementsGraph } from './graph-data.js';
import { factsGraphPath, factsResponse, removeFact, saveFact, validateFactInput } from './pega-facts.js';
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import type { spawn } from "node:child_process";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import multer from "multer";
import type {
  AgenticProvider,
  ApprovalDecision,
  CatalogResult,
  DocumentChecks,
  OrgLibrary,
  DocumentFinding,
  DocumentReport,
  DoctorCheck,
  DoctorReport,
  EngineChoice,
  ModelProvidersInfo,
  OrgGroupId,
  ProjectDetail,
  ProjectSummary,
  UploadedFile,
  UploadLimits,
} from "../../shared/types.js";
import {
  agentName,
  agentNameStart,
  agentOptions,
  allAgents,
  getAgent,
} from "./agents/index.js";
import { archiveProject, deleteProjectPermanently } from "./backup.js";
import type { AgentCatalog } from "./agents/types.js";
import {
  appSummary,
  ensureGraphView,
  listModelVersionsFor,
  listOutputs,
  resolveReadable,
} from "./artifacts.js";
import { readBuildMap } from "./build-map.js";
import { listCodeTree, readCodeFile } from "./code.js";
import { sendCodeZip, type ZipLimits } from "./code-zip.js";
import { LAYOUT, sharedRuntimePort, type StudioConfig } from "./config.js";
import {
  type CamundaInstall,
  detectCamundaInstalls,
  detectCamunda7Installs,
} from "./camunda-install.js";
import { agenticChoice, ENV_NAME, validateProviders } from "./agentic.js";
import {
  keyFromEnvironment,
  listModels as realListModels,
  type ListModels,
} from "./models.js";
import {
  AUTO,
  defaultVersionFor,
  engineIds,
  engineLabel,
  engineOptions,
  isActiveEngine,
  isCamunda8Profile,
  isEngine,
  PEGA_START,
  startsFromOf,
  isEngineChoice,
  ownsPipeline,
  runtimeFamilyOf,
  skipTargetsOf,
  stagesFor,
  versionsFor,
} from "./engines.js";
import type { EventHub } from "./hub.js";
import { LiveService } from "./live.js";
import { keyStates, registerKeySaveRoutes, registryKeyExists, type KeyWriter } from "./openbao/keys.js";
import {
  fetchHubCatalog,
  pullHubTemplate,
  publishToHub,
} from "./camunda-hub.js";
import {
  importCommunityTemplate,
  readCommunity,
  realCommunityActions,
  type CommunityActions,
} from "./community-marketplace.js";
import {
  fetchMarketplaceIndex,
  fetchTemplateFile,
  readMarketplaceTexts,
} from "./marketplace.js";
import { ConnectorChoices } from "./connector-choices.js";
import { approvalKeyReady, checkApprovalInput, recordSignedApproval } from "./approval-key.js";
import { registerChoiceRoutes } from "./routes-choices.js";
import { docxToMarkdown } from "./docx-text.js";
import { userMessagesOf } from "./pega-interview.js";
import { createPegaProject, pegaUpload, pegaZipLimit, registerPegaRoutes } from "./routes-pega.js";
import { markPlanRequested, pegaCostWindows, pegaStageEnds } from "./pega-stages.js";
import { planRequest } from "./pega-chat.js";
import { resolvePegaTarget } from "./pega-target.js";
import { handOverToCamunda } from "./pega-build.js";
import { registerSecretRoutes } from "./openbao/routes.js";
import { registerSkillsKeyRoutes } from "./skills-key.js";
import { refreshSecrets, useCentralMode, withSecretStore, secretStore } from "./openbao/store.js";
import type { Vault } from "./openbao/central-vault.js";
import { PersonStores, vaultPersonOf } from "./openbao/person-stores.js";
import { saveVaultSignature, signApproval, signFailureText, type ApprovalFacts } from "./openbao/approval-signature.js";
import { exportVaultKeys } from "./openbao/vault-keys-export.js";
import { registerCustomModelRoutes } from "./custom-model.js";
import { connectorSecrets, looksLikeSecret, readRequiredEnv, registerRequiredEnvRoute, SECRET_IN_CHAT_NOTICE } from "./openbao/required-env.js";
import {
  registerConnectorRoutes,
  type HubActions,
  type MarketplaceActions,
} from "./routes-connectors.js";
import { connectorsFolder, TemplateLibrary } from "./template-library.js";
import { HttpError } from "./errors.js";
import { pageAddress, PersonProof, registerPersonProof } from "./person.js";
import { registerAuth } from "./auth/routes.js";
import { registerPeopleRoutes } from "./auth/people-routes.js";
import { registerLoginProtectionRoutes } from "./auth/login-protection-routes.js";
import { registerStageRoutes, runTimeoutSeconds, stageTimeoutSeconds } from "./routes-stage.js";
import { AgentTokens } from "./agent-secret.js";
import { agentGrantOf, sessionRefOf, userOf } from "./auth/rules.js";
import { NotSetUpAuth, type AuthService } from "./auth/service.js";
import { clockSettings, realRestartDeps, restartCamunda, startCamunda, stopCamunda, type RestartDeps } from "./camunda-restart.js";
import { registerRuntimeRoutes } from "./routes-runtime.js";
import { registerPermissionRoutes } from "./routes-permissions.js";
import { realRuntimeDeps, runtimePort, type RuntimeDeps } from "./runtime.js";
import { canAccessProject, inPegaPhase, MAX_MEMBERS, type ProjectMeta, type ProjectStore, USERNAME_PATTERN } from "./projects.js";
import type { Runner } from "./runner.js";
import {
  parseDetectInput,
  parseProbeInput,
  parseSettingsInput,
} from "./settings-input.js";
import {
  askProgram,
  detectAgent,
  installedAgents,
  probeExecutable,
} from "./settings-probe.js";
import { doctorFor, type DoctorDeps } from "./doctor.js";
import { skillsStatus } from "./skills.js";
import { readGenerationState } from "./stages.js";
import {
  CAMUNDA7_ENGINE,
  CAMUNDA_ENGINE,
  loadSettings,
  organizationFolder,
  saveSettings,
  studioFolder,
  type StudioSettings,
} from "./settings.js";
import { archiveLimits, ARCHIVE_EXTENSION, expandArchives, guardKindOf, isArchiveName, itemKey, OrganizationStore, parseItem } from "./org-library.js";
import { chosenProjectSlug, MAX_NAME_LENGTH, SLUG_PATTERN, suggestTitle } from "./slug.js";
import { projectSnapshot } from "./snapshot.js";
import { ensureStateCurrent } from "./state-migrate.js";
import { currentStage, progress, renameInState } from "./stages.js";
import { bpmnEvidence } from "./bpmn-evidence.js";
import { answerStatus, isStatusQuestion } from "./status.js";
import { openInterview } from "./open-interview.js";
import { buildCost, loadCustomPrices } from "./cost.js";
import { readRecordedUsage, readRuns } from "./usage-record.js";
import { buildMigrationReport } from "./migration-report.js";
import { readVerification } from "./verification-report.js";
import { buildTestsReport } from "./tests-report.js";
import { readSecurityReport } from "./security-report.js";
import { pegaMigrationReport, type ReportRunner } from "./pega-migration-report.js";
import { loadRuleNames, readChecksReport } from "./checks-report.js";
import { readDataModel } from "./data-model.js";
import {
  checkBundle as runBundleCheck,
  checkDocuments as runDocumentCheck,
  redactDocument as runRedact,
  scanMalware as runMalwareScan,
  type Redacted,
  CHECK_FAILED_MESSAGE,
  type BundleCheck,
  type BundleEntries,
  type FileToCheck,
  type GuardKind,
} from "./guardrails.js";
import {
  bundleEntryKey,
  loadBundleLimits,
  type BundleLimits,
  type ExtractedBundle,
} from "./bundle.js";
import {
  MIGRATION_ENGINE,
  MIGRATION_EXTENSIONS,
  registerMigrationRoutes,
} from "./migration.js";
import {
  ALLOWED_EXTENSIONS,
  BUNDLE_EXTENSION,
  GROUP_EXTENSIONS,
  isBundleName,
  ORGANIZATION_EXTENSIONS,
  sanitizeFileName,
  saveBundle,
  saveUploads,
  validateUploads,
  type UploadKind,
} from "./uploads.js";

export interface AppDeps {
  cfg: StudioConfig;
  store: ProjectStore;
  hub: EventHub;
  runner: Runner;
  /** Reads and checks the running application's addresses; Studio's own unless a test supplies one. */
  live?: LiveService;
  /** Where the chosen agent is read from; Settings on disk unless a test supplies its own. */
  readSettings?: () => StudioSettings;
  /** Where Settings are saved; the file in the home folder unless a test supplies its own. */
  writeSettings?: (settings: StudioSettings) => StudioSettings;
  /** How Settings starts the programs it tests and looks for; the real spawn unless a test supplies its own. */
  spawnImpl?: typeof spawn;
  /** Size and file-count caps for the code download; 200 MB and 3000 files unless a test supplies smaller ones. */
  zipLimits?: ZipLimits;
  /** Looks for Camunda 8 Run installs on this computer; reads folders only, and the real search unless a test supplies one. */
  detectInstalls?: () => CamundaInstall[];
  /** How the agent's Camunda restart is done on this computer; tests supply their own. */
  restartDeps?: (installs: () => CamundaInstall[]) => RestartDeps;
  /** How the local Camunda runtimes (8 Run and 7 Run) are found, probed, started and stopped on this computer; tests supply their own so nothing real runs. */
  runtimeDeps?: RuntimeDeps;
  /** How the Pega migration report tool is run; the repository's own Python tool unless a test supplies one. */
  pegaReportRunner?: ReportRunner;
  /** Checks uploaded files for danger and sensitive data; the repository's own checker unless a test supplies one. */
  checkDocuments?: (
    files: FileToCheck[],
    kind: GuardKind,
  ) => Promise<DocumentReport[]>;
  /** Replaces the secrets and personal data in a text, PDF, Word or picture file or a zip with labelled examples; the repository's own checker unless a test supplies one. Null when the file cannot be cleaned. */
  redactDocument?: (file: FileToCheck) => Promise<Redacted | null>;
  /** Scans one file with the antivirus on this computer; the repository's own checker unless a test supplies one. */
  scanFile?: (file: FileToCheck) => Promise<DocumentReport>;
  /** The limits for a zip of a BRD folder; guard_rules.json with the STUDIO_BUNDLE_* variables unless a test supplies its own. */
  bundleLimits?: BundleLimits;
  /** Checks a zip of a BRD folder (or of a Camunda 7 project) entry by entry and leaves its kept files in a temporary folder; the repository's own checker unless a test supplies one. */
  checkBundle?: (file: FileToCheck, entries?: BundleEntries) => Promise<BundleCheck>;
  /** The Organization Artifacts library; the one in Studio's settings folder unless a test supplies its own. */
  library?: OrganizationStore;
  /** Lists a provider's models for one key; the real lookup unless a test supplies one. Never stores or logs the key. */
  listModels?: ListModels;
  /** Looks at this computer for the "Check this computer" panel; the real checks unless a test supplies its own. */
  doctor?: (deps: Partial<DoctorDeps>) => Promise<DoctorReport>;
  /** The environment Studio reads to say whether a model key name is set (never its values); the real one unless a test supplies its own. */
  env?: NodeJS.ProcessEnv;
  /** Whether a key name is set for this user or computer outside Studio's running environment (Windows registry, existence only); the real lookup when Studio reads its own environment, none otherwise. */
  persistentKey?: (name: string) => Promise<boolean>;
  /** Where 'Save key on this computer' keeps a key; the secret store unless a test supplies its own. */
  keyWriter?: KeyWriter;
  /** Reads the organization's Camunda Hub catalog on a click; the real call unless a test supplies one. Never given a credential by the caller. */
  loadCatalog?: () => Promise<CatalogResult>;
  /** Studio's own connector templates (a folder in Studio's settings folder); tests give their own. */
  templates?: TemplateLibrary;
  /** Pull and publish against Camunda Hub; the real calls unless a test supplies its own. */
  hubActions?: HubActions;
  /** Read Camunda's Marketplace index and the template files it points to; the real (public) calls unless a test supplies its own. */
  marketplaceActions?: MarketplaceActions;
  /** The connectors listed on Camunda Marketplace (marketplace.camunda.com). */
  communityActions?: CommunityActions;
  /** Where the person's connector choices are recorded and signed; Studio's own folder unless a test gives another. */
  choices?: ConnectorChoices;
  /** Which browsers are the person's own (see person.ts). A new one that no browser has opened yet unless main.ts, which shows its link, gives it. */
  person?: PersonProof;
  /** Who is signed in and what they may do (see auth/). main.ts builds it from configuration/auth.json; without one nothing but /health and the sign-in routes is served. */
  auth?: AuthService;
  /** The run tokens the coding agent's own routes ask for (see agent-secret.ts). main.ts shares them with the Runner, which issues one for each run; a new set otherwise. */
  agentTokens?: AgentTokens;
  /** The shared vault and the store of each signed-in person (see openbao/person-stores.ts). Without it, or with the vault of this computer, secrets work as before. */
  secrets?: { vault: Vault; people: PersonStores };
  /** The sign-in protection settings file to read instead of configuration/login-protection.json (tests only). */
  loginProtectionFile?: string;
}

const MAX_MESSAGE = 8000;
const MAX_NOTE = 2000;
const HEARTBEAT_MS = 25_000;

// Pages Studio serves are its own bundle; the graph page it embeds gets a tighter policy of its own. The Screens tab shows the
// running application in a frame, so frames may load from this computer (any port) and nowhere else. `blob:` is allowed in frames, and already in images, only so the file preview on New project can show a chosen PDF or picture from an object URL made in the browser; `object-src` is 'none'. Style elements and stylesheets come from Studio only;
// style attributes stay allowed because the decision-table viewer (dmn-js) writes them (checked in a browser: with style-src-attr removed it breaks). A CSP host cannot be an IPv6 address, so [::1] is not listed.
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self' blob: http://localhost:* http://127.0.0.1:*",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
].join("; ");
const GRAPH_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

/**
 * This server can run commands for the signed-in user, so a web page on another site must never be able to
 * drive it. Requests are accepted only for this server's own host names, and anything that changes state
 * must also come from this server's own origin.
 */
export function localOnly(cfg: StudioConfig) {
  const hosts = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]);
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  return (req: Request, res: Response, next: NextFunction) => {
    if (!hosts.has(req.headers.host ?? ""))
      return void res
        .status(403)
        .json({ error: "This address is not allowed." });
    const origin = req.headers.origin;
    const changesState = !["GET", "HEAD"].includes(req.method);
    if (
      (origin !== undefined && !origins.has(origin)) ||
      (changesState && origin === undefined)
    ) {
      return void res
        .status(403)
        .json({ error: "This request did not come from Studio." });
    }
    next();
  };
}

function engineChoice(
  value: unknown,
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineChoice {
  if (value === undefined) return AUTO;
  // An engine that is switched off (ORKEST_ENGINES) is refused like an unknown one, and is not named in the message.
  if (isEngineChoice(value) && (value === AUTO || isActiveEngine(value, env)))
    return value;
  throw new HttpError(
    `Choose ${engineOptions(null, env)
      .filter((e) => !e.startsFrom)
      .map((e) => e.label)
      .join(", ")} or let ${agent} decide.`,
    400,
  );
}

/** The Camunda version sent with a message: absent, or one the engine's version list holds. */
function versionChoice(value: unknown, engine: EngineChoice): string | null {
  if (value === undefined || value === null) return null;
  const versions = engine === AUTO ? [] : versionsFor(engine);
  if (versions.length === 0)
    throw new HttpError("This engine has no version to choose.", 400);
  if (typeof value === "string" && versions.includes(value)) return value;
  throw new HttpError(
    `Choose one of the versions in the list: ${versions.join(", ")}.`,
    400,
  );
}

/**
 * What the New project page chose, checked with the same rules as the first message: an engine a requirements document can be
 * built with (never the migration, which has its own page), and only the options that engine declares. Nothing sent: an older
 * client, and the project keeps the question for its first message. The agentic choice arrives as one JSON field.
 */
function createChoices(
  body: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  /** `pega` when the choice is a Pega hand-over's: only an engine that starts from there is accepted, and the New project page's engines are refused. */
  from: string | null = null,
  /** The model providers an administrator saved in Settings: a project may use another secret name or address only if it is one of them (audit STUDIO-15). */
  approvedProviders?: readonly AgenticProvider[],
): Pick<ProjectMeta, "engine" | "engineVersion" | "agentic"> | null {
  const { engine, engineVersion, agentic } = body ?? {};
  const none = [engineVersion, agentic].every(
    (v) => v === undefined || v === "",
  );
  if (engine === undefined || engine === "") {
    if (!none)
      throw new HttpError("Choose what you are building with first.", 400);
    return null;
  }
  // Only an engine the setting shows (ORKEST_ENGINES) can start a project.
  if (!isEngine(engine) || ownsPipeline(engine) || !isActiveEngine(engine, env) || startsFromOf(engine) !== from)
    throw new HttpError(
      `Choose one of the engines: ${engineOptions(null, env)
        .filter((e) => !e.ownPage && e.startsFrom === from)
        .map((e) => e.label)
        .join(", ")}.`,
      400,
    );
  let given: unknown = agentic === "" ? undefined : agentic;
  if (typeof given === "string") {
    try {
      given = JSON.parse(given);
    } catch {
      throw new HttpError("Choose Yes or No for the agentic workflow.", 400);
    }
  }
  const version = versionChoice(
    engineVersion === "" ? undefined : engineVersion,
    engine,
  );
  // The build follows the version chosen here; none is assumed for it later.
  if (version === null && versionsFor(engine).length > 0)
    throw new HttpError(
      `Choose the ${engineLabel(engine)} version to build for: ${versionsFor(engine).join(", ")}.`,
      400,
    );
  return {
    engine,
    engineVersion: version,
    agentic: agenticChoice(given, engine, version, approvedProviders),
  };
}

/**
 * The Organization Artifacts the New project page ticked, sent as a JSON list of `group/name`. Each must be a well-formed name that the
 * library holds now; nothing sent means the project follows none.
 */
function organizationChoice(value: unknown, library: OrganizationStore): string[] {
  if (value === undefined || value === "") return [];
  let given: unknown = value;
  if (typeof given === "string") {
    try {
      given = JSON.parse(given);
    } catch {
      throw new HttpError("Choose the organization files from the list.", 400);
    }
  }
  if (!Array.isArray(given) || given.length > 500 || given.some((i) => parseItem(i) === null))
    throw new HttpError("Choose the organization files from the list.", 400);
  const items = [...new Set(given as string[])];
  const missing = items.find((i) => !library.has(i));
  if (missing !== undefined)
    throw new HttpError(`"${missing.slice(missing.indexOf("/") + 1)}" is no longer in your organization files. Reload the page and choose again.`, 400);
  return items;
}

/** Errors the multipart parser (busboy through multer) raises for a malformed request. */
function isUploadParseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /^(Malformed|Unexpected end of (form|multipart)|Multipart: |Missing initial boundary|Part terminated early|Unsupported content type)/i.test(error.message);
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new HttpError(`Write a ${field} first.`, 400);
  if (value.length > max)
    throw new HttpError(`Keep the ${field} under ${max} characters.`, 400);
  return value.trim();
}

const MB = 1024 * 1024;
const MIGRATION_DOWNLOAD_FOLDERS = ["app", LAYOUT.resources];

export function createApp({
  cfg,
  store,
  hub,
  runner,
  readSettings = loadSettings,
  writeSettings = saveSettings,
  spawnImpl,
  live = new LiveService(store),
  zipLimits,
  detectInstalls = detectCamundaInstalls,
  restartDeps = (installs) => realRestartDeps(installs, runtimePort("c8", sharedRuntimePort(cfg.repoRoot), env)),
  checkDocuments = (files, kind) =>
    runDocumentCheck(files, kind, { repoRoot: cfg.repoRoot }),
  redactDocument = (file) => runRedact(file, { repoRoot: cfg.repoRoot }),
  scanFile = (file) => runMalwareScan(file, { repoRoot: cfg.repoRoot }),
  bundleLimits = loadBundleLimits(cfg.repoRoot),
  checkBundle = (file, entries) =>
    runBundleCheck(file, bundleLimits, { repoRoot: cfg.repoRoot }, entries),
  library = new OrganizationStore(organizationFolder(), {
    maxFiles: cfg.maxLibraryFiles,
    maxFileBytes: cfg.maxFileBytes,
  }),
  listModels = realListModels,
  doctor = (deps) => doctorFor(cfg, deps),
  env = process.env,
  pegaReportRunner,
  runtimeDeps = realRuntimeDeps({ defaultPort: sharedRuntimePort(cfg.repoRoot), env, installs: (family) => (family === "c8" ? detectInstalls() : detectCamunda7Installs({ env })) }),
  persistentKey = env === process.env ? registryKeyExists : undefined,
  keyWriter,
  loadCatalog = () => fetchHubCatalog({ env }),
  templates = new TemplateLibrary(connectorsFolder(env)),
  hubActions = {
    pull: (key: string) => pullHubTemplate(key, { env }),
    publish: (files) => publishToHub(files, { env }),
  },
  marketplaceActions = {
    index: () => fetchMarketplaceIndex(),
    file: (ref: string) => fetchTemplateFile(ref),
  },
  choices = new ConnectorChoices(studioFolder(env)),
  communityActions = realCommunityActions(),
  person = new PersonProof(pageAddress(cfg)),
  auth = new NotSetUpAuth("No sign-in was given to the server."),
  agentTokens = new AgentTokens(),
  secrets,
  loginProtectionFile,
}: AppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(localOnly(cfg));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  // A connector template may be larger than the usual request, so its routes get a larger limit; it is read before the general one.
  app.use("/api/connectors/templates", express.json({ limit: "1300kb" }));
  app.use(express.json({ limit: "100kb" }));

  // A zip of a BRD folder may be larger than one document, so these two take the larger size; validateUploads holds loose files to the single-file limit.
  const biggest = Math.max(cfg.maxFileBytes, bundleLimits.maxZipBytes);
  // Only one zip is read per request: a second is refused before its bytes are kept.
  const zipsSeen = new WeakMap<object, number>();
  const oneZip: multer.Options["fileFilter"] = (req, file, done) => {
    const seen = zipsSeen.get(req) ?? 0;
    if (!isBundleName(file.originalname)) return done(null, true);
    if (seen >= 1) return done(new HttpError("Upload one zip at a time.", 400));
    zipsSeen.set(req, seen + 1);
    done(null, true);
  };
  const upload = multer({
    storage: multer.memoryStorage(),
    fileFilter: oneZip,
    limits: { fileSize: biggest, files: cfg.maxFiles },
  });
  // The check-only route takes both kinds in one request; multer counts files across fields.
  const uploadBoth = multer({
    storage: multer.memoryStorage(),
    fileFilter: oneZip,
    limits: {
      fileSize: biggest,
      files: Math.max(cfg.maxFiles * 2, cfg.maxLibraryFiles),
    },
  });
  // A skill folder holds many files, so the library has its own count.
  const uploadLibrary = multer({
    storage: multer.memoryStorage(),
    // A zip of a template or a skill folder is larger than one file; what is inside it is held to the single-file limit when it is unpacked.
    limits: { fileSize: biggest, files: cfg.maxLibraryFiles },
  });
  // Each group takes its own working material, checked as data and never run; a check made for a group says which.
  const isGroup = (group: unknown): group is OrgGroupId =>
    typeof group === "string" && Object.hasOwn(GROUP_EXTENSIONS, group);
  const groupKind = (group: unknown): UploadKind => ({
    allowed: isGroup(group) ? GROUP_EXTENSIONS[group] : ORGANIZATION_EXTENSIONS,
    noun: "organization",
    // One zip of a skill, a template or a set of rules is unpacked file by file before anything is saved (org-library.ts).
    bundle: true,
  });
  const unpackLimits = archiveLimits({ maxFiles: cfg.maxLibraryFiles, maxFileBytes: cfg.maxFileBytes });

  // ---------------------------------------------------------------- views
  function summary(slug: string): ProjectSummary {
    const snap = projectSnapshot(store, slug);
    const run = runner.status(slug);
    const { done, total } = progress(snap.stages);
    return {
      slug,
      name: snap.meta.name,
      engine: snap.engine,
      engineVersion:
        snap.meta.engineVersion ??
        readGenerationState(store.projectPath(slug))?.engineVersion ??
        null,
      createdAt: snap.meta.createdAt,
      currentStage: currentStage(snap.stages)?.label ?? null,
      done,
      total,
      run: done === total ? "complete" : run,
      needsYou: snap.approval !== null || run === "waiting" || snap.stateIssue !== undefined,
      ...(snap.stateIssue ? { stateIssue: snap.stateIssue } : {}),
      ...(inPegaPhase(snap.meta) ? { pega: true, pegaTarget: snap.meta.engine } : {}),
      ...(snap.meta.pega === true ? { pegaOrigin: true } : {}),
    };
  }

  function detail(slug: string): ProjectDetail {
    const snap = projectSnapshot(store, slug);
    return {
      summary: summary(slug),
      files: store.files(slug),
      stages: snap.stages,
      approval: snap.approval,
      outputs: listOutputs(store, slug, snap.engine),
      modelVersions: listModelVersionsFor(store, slug, snap.engine),
      agentic: snap.meta.agentic ?? null,
      interview: openInterview(store.projectPath(slug)),
      app: appSummary(store, slug),
      model: snap.meta.model
        ? { agent: agentName(snap.meta.agentId), id: snap.meta.model }
        : null,
    };
  }

  function say(slug: string, role: "user" | "status", body: string, typed = false) {
    hub.append(slug, {
      type: "message",
      id: crypto.randomUUID(),
      role,
      text: body,
      at: new Date().toISOString(),
      ...(typed ? { source: "typed" as const } : {}),
    });
  }

  /** Tells the conversation when the application's addresses first appear or change; once per change, from the checked file only. */
  function announceLive(slug: string) {
    const notice = live.notice(slug);
    if (notice) say(slug, "status", notice);
  }

  // ---------------------------------------------------------------- api
  const api = express.Router();
  // Audit DEPL-01 / STUDIO-03: every route with a project in its address is for that project's people only. A project that someone may not open answers
  // exactly like one that does not exist.
  api.param("slug", (_req, res, next, slug) => {
    const user = userOf(res);
    const name = String(slug);
    if (!user || !SLUG_PATTERN.test(name) || !store.exists(name)) return next();
    if (!canAccessProject(store.get(name), user.username, user.roles.includes("admin"))) return next(new HttpError("Unknown project.", 404));
    next();
  });
  // Project names, build output and approvals are not for the browser's cache; only the built web app's static files are.

  api.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // Before every other route: whatever changes something must come from the person's own browser page, not just carry Studio's Origin.
  registerPersonProof(api, person, cfg.port);
  // Then who is signed in: deny by default, a rule for every route (auth/rules.ts). The agent's own routes are the one named exemption.
  registerAuth(app, api, auth, agentTokens);
  registerPeopleRoutes(api, auth);
  registerLoginProtectionRoutes(api, auth, loginProtectionFile ? { configFile: loginProtectionFile } : {});
  // With the shared vault, everything below that touches a secret uses the store of the person behind the request (or, for the agent's own routes, of the person
  // its run acts for); a request with nobody behind it gets a store that reaches nothing. It never falls back to the store of this computer.
  const central = secrets !== undefined && secrets.vault.mode === "central";
  useCentralMode(central);
  if (central) {
    api.use((_req, res, next) => {
      const user = userOf(res);
      const grant = agentGrantOf(res);
      withSecretStore(user ? secrets.people.storeFor(user, sessionRefOf(res) ?? null) : grant ? runner.storeOf(grant.slug) : undefined, next);
    });
  }
  api.use(refreshSecrets((slug) => { try { return store.exists(slug); } catch { return false; } }));

  api.get("/health", (_req, res) => void res.json({ ok: true }));

  // "Check this computer": what is installed and what needs doing, in plain words. Read-only; the engine (any registered id, unknown ones are ignored) decides which rows are shown.
  api.get("/doctor", async (req, res) => {
    const engine =
      typeof req.query.engine === "string" && req.query.engine !== ""
        ? req.query.engine
        : null;
    const engineVersion =
      typeof req.query.version === "string" &&
      /^\d+\.\d+(?:\.\d+)?$/.test(req.query.version)
        ? req.query.version
        : null;
    // The model providers whose keys are looked for: the project's own when a project is named, else the default list in Settings.
    const slug =
      typeof req.query.slug === "string" && store.exists(req.query.slug)
        ? req.query.slug
        : null;
    const chosen = slug === null ? undefined : store.get(slug).agentic;
    const providers = chosen?.enabled
      ? (chosen.providers ?? [chosen])
      : slug === null
        ? (readSettings().modelProviders ?? [])
        : [];
    const report = await doctor({
      engine,
      engineVersion,
      running: true,
      settings: readSettings(),
      providers,
      env,
      persistentKey,
    });
    res.json(await withVaultCheck(report, userOf(res)));
  });

  /** The state of the shared vault for the signed-in person, in plain words. Null when this computer's own store is in use. */
  async function vaultState(user: ReturnType<typeof userOf>) {
    if (!secrets || secrets.vault.mode !== "central" || !user) return null;
    const outcome = await secrets.vault.status(vaultPersonOf(user));
    if (outcome.ok) return { mode: "central" as const, state: "ready" as const, message: "The shared vault is ready." };
    const state = ({ locked: "sealed", unreachable: "unreachable", "not-set-up": "not-set-up", "no-token": "not-signed-in", refused: "refused" } as const)[outcome.state];
    return { mode: "central" as const, state, message: outcome.message };
  }

  /** "Check this computer" also says whether the shared vault can be used. A vault that cannot be used is a failure (nothing that needs a secret can run), never a silent skip. */
  async function withVaultCheck(report: DoctorReport, user: ReturnType<typeof userOf>): Promise<DoctorReport> {
    const vault = await vaultState(user);
    if (vault === null) return report;
    const ready = vault.state === "ready";
    const row: DoctorCheck = { id: "shared-vault", label: "Shared vault", status: ready ? "ok" : "fail", detail: vault.message, fix: ready ? null : "Fix this first: Studio does not keep or read secrets anywhere else." };
    const checks = [...report.checks, row];
    return ready ? { ...report, checks } : { ...report, checks, verdict: "blocked", headline: "The shared vault cannot be used, so Studio cannot read or save secrets." };
  }

  // The desktop app's skills key, released after sign-in (skills-key.ts, docs/desktop-skills-key-release.md).
  registerSkillsKeyRoutes(api, { vault: secrets?.vault, env });

  api.get("/vault/status", async (_req, res) => {
    res.json((await vaultState(userOf(res))) ?? { mode: "local", state: "ready", message: secretStore().view().message });
  });

  // The upload rules live here only; the web app reads them instead of keeping its own copy.
  api.get(
    "/limits",
    (_req, res) =>
      void res.json({
        extensions: ALLOWED_EXTENSIONS,
        organizationExtensions: {
          "backend-skills": [...GROUP_EXTENSIONS["backend-skills"], ARCHIVE_EXTENSION],
          frontend: [...GROUP_EXTENSIONS.frontend, ARCHIVE_EXTENSION],
          rules: [...GROUP_EXTENSIONS.rules, ARCHIVE_EXTENSION],
        },
        // A zip of the whole project is taken as well; what the checker keeps from it is the same list.
        migrationExtensions: [...MIGRATION_EXTENSIONS, BUNDLE_EXTENSION],
        maxFiles: cfg.maxFiles,
        maxLibraryFiles: cfg.maxLibraryFiles,
        maxFileMb: Math.round(cfg.maxFileBytes / 1024 / 1024),
        bundle: {
          extension: BUNDLE_EXTENSION,
          maxMb: Math.round(bundleLimits.maxZipBytes / MB),
          maxEntries: bundleLimits.maxEntries,
          maxTotalMb: Math.round(bundleLimits.maxTotalBytes / MB),
          maxEntryMb: Math.round(bundleLimits.maxEntryBytes / MB),
          maxRatio: bundleLimits.maxRatio,
          maxDepth: bundleLimits.maxDepth,
        },
      } satisfies UploadLimits),
  );

  // The engines and coding agents a person can choose from; the web app reads them instead of keeping its own lists.
  api.get(
    "/config",
    (_req, res) =>
      void res.json({
        engines: engineOptions(readSettings(), env),
        agents: agentOptions(),
        selectedAgent: readSettings().agentId,
      }),
  );

  // The model list. POST so a typed key is in the body, not in an address; it is used for this one call and never kept. With no typed key,
  // `secretName` names the variable of a key already set on this computer, which is read from Studio's own environment for this one call.
  api.post("/models", async (req, res) => {
    const provider = req.body?.provider;
    const typed = req.body?.apiKey;
    const secretName = req.body?.secretName;
    const baseUrl = req.body?.baseUrl;
    if (typeof provider !== "string" || provider === "")
      throw new HttpError("Choose a provider first.", 400);
    if (typed !== undefined && typeof typed !== "string")
      throw new HttpError("Type the key as text.", 400);
    if (secretName !== undefined && typeof secretName !== "string")
      throw new HttpError("The name of the key must be text.", 400);
    if (baseUrl !== undefined && typeof baseUrl !== "string")
      throw new HttpError("The address must be text.", 400);
    const apiKey =
      (typed === undefined || typed === "") && secretName !== undefined
        ? keyFromEnvironment(secretName)
        : typed;
    res.json(await listModels({ provider, apiKey, baseUrl }));
  });

  // Settings: which coding agent Studio drives and where it and Camunda 8 Run are installed. Never a key.
  // The default model providers have their own routes below, so the coding agent form never carries them.
  const withoutProviders = ({
    modelProviders: _kept,
    ...rest
  }: StudioSettings): Omit<StudioSettings, "modelProviders"> => rest;
  api.get(
    "/settings",
    (_req, res) => void res.json(withoutProviders(readSettings())),
  );

  // The default model providers are saved apart from the coding agent settings, and those are saved without losing them.
  api.put("/settings", (req, res) => {
    const current = readSettings();
    const kept = current.modelProviders;
    const keptCustom = current.customModel;
    const next = parseSettingsInput(req.body);
    // The Custom model agent runs the person's own server; it cannot be chosen before that server is described (in its own card).
    if (getAgent(next.agentId)?.ownModelCard && !keptCustom) {
      res.status(400).json({ error: "Fill in the address and model of your own server in the Custom model card and save it, then choose this agent." });
      return;
    }
    // The coding agent, its model and its effort are fixed while an agent is working: a run would start under one setting and finish under another.
    const working = runner.busySlugs();
    const changed = [
      next.agentId !== current.agentId ? "coding agent" : null,
      (next.model ?? "") !== (current.model ?? "") ? "model" : null,
      (next.effort ?? "") !== (current.effort ?? "") ? "effort" : null,
    ].filter((x): x is string => x !== null);
    if (working.length > 0 && changed.length > 0) {
      res.status(409).json({
        error: `The ${changed.length > 1 ? `${changed.slice(0, -1).join(", ")} and ${changed[changed.length - 1]}` : changed[0]} cannot be changed while the agent is working (${working.join(", ")}). Wait until it has stopped, or stop it, then change it.`,
      });
      return;
    }
    const saved = writeSettings({
      ...next,
      ...(kept ? { modelProviders: kept } : {}),
      ...(keptCustom ? { customModel: keptCustom } : {}),
    });
    // Saving with "Run through WSL" on creates the protected environment now, in the background, so nothing has to be set up by hand and the first run is not slowed.
    if (saved.wsl) runner.prepareSandbox();
    res.json(withoutProviders(saved));
  });

  api.get("/settings/sandbox", (_req, res) => void res.json(runner.sandboxStatus()));
  api.post("/settings/sandbox/prepare", (_req, res) => void res.json(runner.prepareSandbox()));

  api.get(
    "/settings/model-providers",
    (_req, res) =>
      void res.json({
        providers: readSettings().modelProviders ?? [],
      } satisfies ModelProvidersInfo),
  );

  api.put("/settings/model-providers", (req, res) => {
    const providers = validateProviders(req.body?.providers, {
      allowEmpty: true,
    });
    const { modelProviders: _replaced, ...rest } = readSettings();
    writeSettings({
      ...rest,
      ...(providers.length > 0 ? { modelProviders: providers } : {}),
    });
    res.json({ providers } satisfies ModelProvidersInfo);
  });

  // Where each key NAME stands (or its SECRET_ form that the Camunda connector runtime reads): found now, set on this computer after Studio started, or not found. Existence only, never a value.
  api.get("/settings/provider-keys", async (req, res) => {
    const asked =
      typeof req.query.names === "string"
        ? req.query.names.split(",")
        : (readSettings().modelProviders ?? []).map((p) => p.secretName);
    if (asked.length > 8 || asked.some((n) => !ENV_NAME.test(n)))
      throw new HttpError(
        "Ask about at most 8 names, each an environment variable name.",
        400,
      );
    res.json(await keyStates(asked, { env, persistent: persistentKey }));
  });

  // 'Save key on this computer': saves the key's name and its SECRET_ form in the secret store, on a click. See openbao/keys.ts.
  registerKeySaveRoutes(api, {
    readSettings,
    env,
    persistentKey,
    keyWriter,
  });

  // The organization's Camunda Hub catalog, read once per click with the saved credentials. POST so a page load or a link can never start it.
  api.post("/connectors/catalog/sync", async (_req, res) => {
    const read = await loadCatalog();
    // Kept so a build can offer the catalog as a choice. Failing to keep it never fails the read the person asked for.
    try {
      templates.saveSnapshot(read);
    } catch {
      /* the catalog is still shown */
    }
    res.json(read);
  });

  // The lists the person chooses from, kept fresh while they choose: Camunda's public Marketplace index (a day), and the Hub catalog when the credentials are
  // saved (ten minutes). Only in a real Studio (its own environment), never in a test; a failure is ignored and tried again no sooner than a minute later.
  const lastTry = { market: 0, hub: 0, community: 0 };
  /** When the template texts of each Camunda version were last asked for. */
  const textsTried = new Map<string, number>();
  let readingCommunity = false;
  let readingTexts = false;
  /** The Camunda version the person chose in Settings, or null: no version is assumed for them. */
  const chosenCamundaVersion = (): string | null => engineOptions(readSettings()).find((e) => e.id === CAMUNDA_ENGINE)?.defaultVersion ?? null;
  /** `camunda` is the version of the project whose choices are being read: the built-in connectors' texts are read for that one. */
  const refreshSources = async (camunda: string | null) => {
    const at = Date.now();
    const old = (iso: string | undefined, maxMs: number) =>
      !iso || at - Date.parse(iso) > maxMs;
    const jobs: Promise<void>[] = [];
    if (
      old(templates.marketplaceIndex()?.fetchedAt, 24 * 3600_000) &&
      at - lastTry.market > 60_000
    ) {
      lastTry.market = at;
      jobs.push(
        marketplaceActions.index().then(
          (index) => templates.saveMarketplace(index),
          () => undefined,
        ),
      );
    }
    if (
      old(templates.snapshot()?.fetchedAt, 10 * 60_000) &&
      at - lastTry.hub > 60_000
    ) {
      lastTry.hub = at;
      jobs.push(
        loadCatalog().then(
          (read) => templates.saveSnapshot(read),
          () => undefined,
        ),
      );
    }
    await Promise.all(jobs);
    // The Camunda Marketplace listing (marketplace.camunda.com) is read in the background too: a listing already known is not read again, so after the first time it is quick.
    if (
      !readingCommunity &&
      old(templates.community()?.fetchedAt, 6 * 3600_000) &&
      at - lastTry.community > 60_000
    ) {
      lastTry.community = at;
      readingCommunity = true;
      void readCommunity(templates, communityActions).finally(() => {
        readingCommunity = false;
      });
    }
    // What each built-in connector says about itself is read from its template file in the background (the person is not kept waiting for it).
    if (camunda !== null && !readingTexts && at - (textsTried.get(camunda) ?? 0) > 60_000) {
      textsTried.set(camunda, at);
      readingTexts = true;
      void readMarketplaceTexts(templates, marketplaceActions, camunda).finally(() => {
        readingTexts = false;
      });
    }
  };
  registerSecretRoutes(api, {
    projectsDir: cfg.projectsDir,
    repoRoot: cfg.repoRoot,
    exists: (slug) => store.exists(slug),
    env,
  });
  registerCustomModelRoutes(api, { readSettings, writeSettings, env, studioDir: studioFolder(env) });
  registerRequiredEnvRoute(api, { projectsDir: cfg.projectsDir, repoRoot: cfg.repoRoot, exists: (slug) => store.exists(slug), env, studioDir: studioFolder(env) });
  registerChoiceRoutes(api, {
    choices,
    projectsDir: cfg.projectsDir,
    exists: (slug) => store.exists(slug),
    family: (slug) => runner.connectorFamily(slug),
    version: (slug) => runner.connectorVersion(slug),
    options: (slug) => runner.connectorOptions(slug),
    docs: (slug) => runner.connectorDocs(slug),
    refusal: (slug, source, templateId) => runner.connectorRefusal(slug, source, templateId),
    problem: (slug, choice) => runner.connectorChoiceProblem(slug, choice),
    pending: (slug) => readingCommunity || runner.connectorTextsPending(slug),
    importCommunity: (id) => importCommunityTemplate(templates, id),
    refresh: env === process.env ? (slug) => refreshSources(runner.projectCamundaVersion(slug)) : undefined,
  });
  const pegaMaxZip = pegaZipLimit(bundleLimits.maxZipBytes, loadBundleLimits(cfg.repoRoot, {}).maxZipBytes, env);
  registerPegaRoutes(api, {
    exists: (slug) => store.exists(slug),
    target: (value) => {
      const targets = engineOptions(readSettings(), env).filter((e) => e.startsFrom === PEGA_START);
      if (typeof value !== "string" || value === "") throw new HttpError(`Choose what to build on: ${targets.map((e) => e.label).join(" or ")}.`, 400);
      const found = targets.find((e) => e.id === value);
      if (!found) throw new HttpError(`"${value.slice(0, 40)}" is not a target Studio offers. Choose ${targets.map((e) => e.label).join(" or ")}.`, 400);
      return found.id;
    },
    create: (name, target) => createPegaProject(store, name, target),
    projectDir: (slug) => store.projectPath(slug),
    handedOver: (slug) => store.get(slug).pegaHandedOver === true,
    targetRecord: (slug) => ({ engine: store.get(slug).engine ?? null, engineVersion: store.get(slug).engineVersion ?? null }),
    requestPlan: (slug) => {
      markPlanRequested(store.projectPath(slug));
      say(slug, "user", "Write the implementation plan.");
      runner.send(slug, { text: planRequest(cfg.projectsDir, slug, store.get(slug).engine ?? null, resolvePegaTarget(store.projectPath(slug), { engine: store.get(slug).engine ?? null, engineVersion: store.get(slug).engineVersion ?? null }).label), engine: AUTO });
    },
    userMessages: (slug) => userMessagesOf(store.brdPath(slug)),
    startBuild: (slug, body) =>
      handOverToCamunda(
        {
          store,
          projectsDir: cfg.projectsDir,
          choices: (b) => createChoices({ engine: b.engine, engineVersion: b.engineVersion, agentic: b.agentic }, env, PEGA_START, readSettings().modelProviders ?? [])!,
          targetNames: () => engineOptions(readSettings(), env).filter((e) => e.startsFrom === PEGA_START).map((e) => e.label),
          busy: (s) => runner.busy(s),
          start: (s, text, engine) => {
            say(s, "user", text);
            runner.send(s, { text, engine });
          },
        },
        slug,
        body,
      ),
    uploadOne: pegaUpload({ fileFilter: oneZip, maxFileBytes: cfg.maxFileBytes, maxZipBytes: pegaMaxZip }),
    maxZipBytes: pegaMaxZip,
    checkFiles: (files) => checkDocuments(files, "requirements"),
    redact: redactDocument,
    scanFile,
    convertDocx: (buffer, name) => docxToMarkdown(cfg.repoRoot, buffer, name),
    baseUrl: (env.PEGA_SERVICE_URL ?? `http://127.0.0.1:${cfg.pegaServicePort}`).replace(/\/$/, ""),
  });
  registerConnectorRoutes(api, {
    library: templates,
    hub: hubActions,
    marketplace: marketplaceActions,
    loadCatalog,
    camunda: chosenCamundaVersion,
    // Only a Camunda 8 project has connectors of this kind.
    projectCamunda: (slug) => (isCamunda8Profile(runner.connectorFamily(slug)) ? runner.projectCamundaVersion(slug) : null),
    syncProject: (slug) => void runner.syncConnectors(slug),
    projectExists: (slug) => store.exists(slug),
  });

  // Read-only: the Camunda versions, the one new projects start with, and the Camunda 8 Run installs found by looking at folders. Nothing is started.
  api.get("/settings/camunda", (_req, res) => {
    const options = engineOptions(readSettings());
    const preferred = options.find((e) => e.id === CAMUNDA_ENGINE);
    const preferred7 = options.find((e) => e.id === CAMUNDA7_ENGINE);
    res.json({
      versions: preferred?.versions ?? [],
      defaultVersion: preferred?.defaultVersion ?? null,
      installs: detectInstalls(),
      camunda7: {
        versions: preferred7?.versions ?? versionsFor(CAMUNDA7_ENGINE).map((id) => ({ id, label: id })),
        defaultVersion: preferred7?.defaultVersion ?? null,
        installs: detectCamunda7Installs({ env }),
      },
    });
  });

  // For the coding agent in a build: restart the local Camunda 8 Run (its own tool rules refuse kill and taskkill, and the launcher's stop only
  // finds a Camunda started from its own folder). Studio stops only a process that is clearly a Camunda 8 Run and may be told only the clock setting.
  const runtimeLock = { busy: false };
  // A Camunda 8 that Studio starts for a project is given that project's connector secrets (connectorSecrets in openbao/required-env.ts).
  const secretsOf = (slug: string) => connectorSecrets(cfg.projectsDir, cfg.repoRoot, slug, env, studioFolder(env));
  // An agent only names a project; it can neither pass a value nor read one. Any running agent can name any project, and what is loaded into the
  // shared local Camunda can be read by a model deployed there, so secrets are loaded only for the one project whose agent is running, and none
  // while a second one is. The person's own start and restart (routes-runtime.ts) are not affected.
  const agentSecrets = (body: unknown): Record<string, string> => {
    const named = (body as { project?: unknown } | null)?.project;
    if (named === undefined) return {};
    if (typeof named !== "string" || !SLUG_PATTERN.test(named) || !store.exists(named)) throw new HttpError("There is no such project.", 404);
    return runner.onlyRunning(named) ? secretsOf(named) : {};
  };
  const camundaAction = (action: (minor: string | null, clock: Record<string, string>, body: unknown) => Promise<unknown>) => async (req: express.Request, res: express.Response) => {
    if (runtimeLock.busy) throw new HttpError("Camunda is being stopped or started right now. Wait for that to finish.", 409);
    const clock = clockSettings(req.body);
    const wanted = (req.body as { version?: unknown } | null)?.version;
    const minor = typeof wanted === "string" && /^\d+\.\d+$/.test(wanted) ? wanted : engineOptions(readSettings()).find((e) => e.id === CAMUNDA_ENGINE)?.defaultVersion ?? null;
    runtimeLock.busy = true;
    try {
      res.json(await action(minor, clock, req.body));
    } finally {
      runtimeLock.busy = false;
    }
  };
  // The secrets are worked out before anything is stopped, so a refused project name changes nothing.
  api.post("/agent/camunda/restart", camundaAction(async (m, clock, body) => { const secrets = agentSecrets(body); return restartCamunda(m, clock, restartDeps(detectInstalls), undefined, secrets); }));
  api.post("/agent/camunda/stop", camundaAction((m) => stopCamunda(m, restartDeps(detectInstalls))));
  api.post("/agent/camunda/start", camundaAction(async (m, clock, body) => startCamunda(m, clock, restartDeps(detectInstalls), undefined, agentSecrets(body))));
  // The agent asks Studio to record the completion of a code stage: Studio runs the stage check with its own key and signs the result (the agent holds no key).
  registerStageRoutes(api, { exists: (slug) => store.exists(slug), projectDir: (slug) => store.projectPath(slug), repoRoot: cfg.repoRoot, studioDir: studioFolder(env), timeoutSeconds: () => stageTimeoutSeconds(cfg.repoRoot), runTimeoutSeconds: () => runTimeoutSeconds(cfg.repoRoot),
    person: (res) => { const u = userOf(res); return u ? { username: u.username, admin: u.roles.includes("admin"), role: u.roles.includes("admin") ? "admin" : u.roles.includes("developer") ? "developer" : "" } : undefined; },
    productionStages: () => auth.productionStages,
    skipTargets: skipTargetsOf,
    afterSkip: (slug, stages, reason, by) => {
      say(slug, "user", `Skipped ${stages.join(" and ")} (${by}): ${reason}`);
      runner.send(slug, { engine: "auto", text: `The person approved skipping the stage ${stages.join(" and ")} in Studio and Studio recorded it. Do not run engine.js skip. Continue to the next stage.` });
    },
  });

  // Start, stop, restart and status of the local Camunda runtime of either family (8 Run, 7 Run), for the agent and for a project's Live run page.
  // The two share a port and run one at a time: starting one stops the other first and says so.
  registerRuntimeRoutes(api, {
    runtime: runtimeDeps,
    lock: runtimeLock,
    exists: (slug) => store.exists(slug),
    secrets: secretsOf,
    agentSecrets,
    project: (slug) => {
      const state = readGenerationState(store.projectPath(slug));
      return { engine: store.get(slug).engine ?? state?.engine ?? null, engineVersion: store.get(slug).engineVersion ?? state?.engineVersion ?? null };
    },
    defaultVersion: (family) => {
      const id = engineIds.find((candidate) => runtimeFamilyOf(candidate) === family);
      return id === undefined ? null : engineOptions(readSettings()).find((e) => e.id === id)?.defaultVersion ?? defaultVersionFor(id);
    },
  });

  // Read-only: the models a CLI offers and the effort levels it accepts, as the CLI itself reports them (its own files or its own help). Nothing is written.
  // A CLI's help is asked for once per program file and version of that file; a model or level it adds later is read as soon as the program is updated.
  const catalogs = new Map<string, Promise<AgentCatalog>>();
  /** What a coding agent's own CLI says about its models (cached while the program is unchanged): the list Settings shows, and the one the cheapest model is chosen from. */
  const catalogFor = async (agent: NonNullable<ReturnType<typeof getAgent>> & { catalog: NonNullable<NonNullable<ReturnType<typeof getAgent>>["catalog"]> }) => {
    const own = readSettings();
    const target = own.agentId === agent.id && own.executablePath ? { agentId: agent.id, executablePath: own.executablePath, wsl: own.wsl } : null;
    let stamp = "none";
    try { if (target && !target.wsl) stamp = String(fs.statSync(target.executablePath).mtimeMs); } catch { /* not a file Studio can see */ }
    const key = `${agent.id}|${target?.executablePath ?? ""}|${stamp}`;
    // The files a CLI keeps are cheap to read and change on their own, so only a result that needed the program is kept.
    const cached = catalogs.get(key);
    const run = cached ?? agent.catalog({ home: os.homedir(), env, ask: (args, input) => (target ? askProgram(target, args, input === undefined ? {} : { input }) : Promise.resolve(null)) });
    if (!cached && target) catalogs.set(key, run);
    const got = await run;
    // An empty answer is not kept, so a CLI that failed to answer once is asked again.
    if (got.models.length === 0 && got.efforts.length === 0) catalogs.delete(key);
    return got;
  };

  api.get("/settings/models", async (req, res) => {
    const agent = getAgent(typeof req.query.agent === "string" ? req.query.agent : null);
    if (!agent) throw new HttpError("Choose one of the coding agents in the list.", 400);
    if (!agent.catalog) return void res.json({ models: [], efforts: [] });
    res.json(await catalogFor({ ...agent, catalog: agent.catalog }));
  });

  // Read-only: how many skills the chosen agent's own folder holds. Nothing is created or written.
  // Which projects have an agent working now: the coding agent, model and effort cannot be changed until it stops.
  api.get("/settings/working", (_req, res) => void res.json({ working: runner.busySlugs() }));

  api.get("/settings/skills", (req, res) => {
    const agent = getAgent(
      typeof req.query.agent === "string" ? req.query.agent : null,
    );
    if (!agent)
      throw new HttpError("Choose one of the coding agents in the list.", 400);
    res.json(skillsStatus(cfg.repoRoot, agent));
  });

  api.post(
    "/settings/test",
    async (req, res) =>
      void res.json(
        await probeExecutable(parseProbeInput(req.body), { spawnImpl }),
      ),
  );

  // Which coding agents are on this computer, so Settings can say so instead of listing all of them alike.
  api.get(
    "/settings/installed",
    (_req, res) =>
      void res.json({ installed: installedAgents(allAgents(), { env }) }),
  );

  api.post("/settings/detect", async (req, res) => {
    const agent = getAgent(parseDetectInput(req.body));
    res.json(
      agent
        ? await detectAgent(agent, { spawnImpl })
        : { candidates: [], searched: [] },
    );
  });

  // A project made with an engine that is switched off (ORKEST_ENGINES) is not listed; nothing is deleted.
  api.get(
    "/projects",
    (_req, res) => {
      const user = userOf(res);
      void res.json(
        store
          .list()
          .filter((m) => isActiveEngine(m.engine, env))
          .filter((m) => !user || canAccessProject(m, user.username, user.roles.includes("admin")))
          .map((m) => summary(m.slug)),
      );
    },
  );

  // Who may open a project. Anyone who can open it sees the list; only its creator or an administrator changes it (an administrator also claims a project that has no creator).
  const accessView = (slug: string) => {
    const m = store.get(slug);
    return { createdBy: m.createdBy ?? null, members: m.members ?? [], open: !m.createdBy };
  };
  api.get("/projects/:slug/members", (req, res) => void res.json(accessView(String(req.params.slug))));
  api.put("/projects/:slug/members", (req, res) => {
    const slug = String(req.params.slug);
    const user = userOf(res);
    if (!user) throw new HttpError("Sign in to Orkest-AI to continue.", 401);
    const admin = user.roles.includes("admin");
    const meta = store.get(slug);
    const owner = meta.createdBy ?? null;
    if (!admin && (owner === null || owner.toLowerCase() !== user.username.toLowerCase()))
      throw new HttpError("Only the person who created this project, or an administrator, can change who has access to it.", 403);
    const given: unknown = req.body?.members;
    if (!Array.isArray(given) || given.length > MAX_MEMBERS || !given.every((m) => typeof m === "string" && USERNAME_PATTERN.test(m.trim())))
      throw new HttpError(`Send the members as a list of at most ${MAX_MEMBERS} sign-in names (letters, digits and . _ @ -).`, 400);
    const members = [...(given as string[]).reduce((seen, m) => (seen.has(m.trim().toLowerCase()) ? seen : seen.set(m.trim().toLowerCase(), m.trim())), new Map<string, string>()).values()].filter((m) => owner === null || m.toLowerCase() !== owner.toLowerCase());
    store.update(slug, { createdBy: owner ?? user.username, members });
    res.json(accessView(slug));
  });

  api.post("/suggest-title", upload.single("file"), (req, res) => {
    const file = req.file;
    res.json({
      title: file ? suggestTitle(file.originalname, file.buffer) : null,
    });
  });

  // ---------------------------------------------------------------- document checks
  // Every uploaded file is checked before it is saved, in both groups. Blocked files are refused outright; a warning needs the
  // person's OK, sent as the file's exact name in the repeatable field `acknowledged`.
  const named = (files: Express.Multer.File[]): FileToCheck[] =>
    files.map((f) => ({
      name: sanitizeFileName(f.originalname),
      buffer: f.buffer,
    }));
  const checkGroup = (files: Express.Multer.File[], kind: GuardKind) =>
    files.length === 0
      ? Promise.resolve([])
      : checkDocuments(named(files), kind);

  /** One report for a zip: its files are prepared as a save would prepare them, each is checked as the group takes it, and the zip carries the worst result. */
  const checkArchive = async (
    file: Express.Multer.File,
    group: unknown,
    guard: GuardKind,
  ): Promise<DocumentReport> => {
    const name = sanitizeFileName(file.originalname);
    try {
      if (!isGroup(group)) throw new HttpError("Choose a group before adding a zip.", 400);
      const { files } = expandArchives(
        [{ relativePath: name, buffer: file.buffer }],
        unpackLimits,
      );
      const prepared = library.prepare(group, files);
      const reports = await checkDocuments(
        prepared.map((p) => ({
          name: p.relativePath.split("/").pop() as string,
          buffer: p.buffer,
        })),
        guard,
      );
      const rank = { ok: 0, warn: 1, block: 2 } as const;
      const verdict = reports.reduce<DocumentReport["verdict"]>(
        (worst, r) => (rank[r.verdict] > rank[worst] ? r.verdict : worst),
        "ok",
      );
      const findings = reports.flatMap((r, i) =>
        r.findings.map((f) => ({
          ...f,
          message: `${prepared[i].relativePath}: ${f.message}`,
        })),
      );
      return { name, verdict, looksLikeBrd: null, findings: findings.slice(0, 20) };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return {
        name,
        verdict: "block",
        looksLikeBrd: null,
        findings: [{ id: "unsupported-type", severity: "block", message: error.message }],
      };
    }
  };

  const acknowledgedNames = (body: unknown): Set<string> => {
    const value = (body as { acknowledged?: unknown } | undefined)
      ?.acknowledged;
    return new Set(
      (Array.isArray(value) ? value : [value]).filter(
        (v): v is string => typeof v === "string",
      ),
    );
  };

  /** True when the upload may go on. Otherwise the answer (422 for a block, 409 for a warning that needs an OK) has been sent. */
  function gate(
    res: Response,
    reports: DocumentChecks,
    acknowledged: Set<string>,
  ): boolean {
    const all = [...reports.requirements, ...reports.organization];
    // A zip's own warnings are acknowledged by the zip's name; each file inside it, by `zip!path`.
    const needsOk = (r: DocumentReport): boolean =>
      r.bundle
        ? (r.findings.some((f) => f.severity === "warn") &&
            !acknowledged.has(r.name)) ||
          r.bundle.entries.some(
            (e) =>
              e.verdict === "warn" &&
              !acknowledged.has(bundleEntryKey(r.name, e.path)),
          )
        : r.verdict === "warn" && !acknowledged.has(r.name);
    const blocked = all.filter((r) => r.verdict === "block");
    if (blocked.length > 0) {
      const reason =
        blocked[0].findings.find((f) => f.severity === "block")?.message ??
        "It is not safe to upload.";
      const more =
        blocked.length > 1
          ? ` ${blocked.length - 1} more ${blocked.length === 2 ? "file is" : "files are"} blocked too.`
          : "";
      res.status(422).json({
        error: `Cannot upload "${blocked[0].name}". ${reason}${more}`,
        reports,
      });
      return false;
    }
    if (all.some(needsOk)) {
      res
        .status(409)
        .json({ error: "Some files need your OK first.", reports });
      return false;
    }
    return true;
  }

  /** Remembers each file's verdict and finding ids, never what was found, for showing later. */
  function recordChecks(
    slug: string,
    files: UploadedFile[],
    reports: DocumentReport[],
  ): void {
    const documentChecks = { ...store.get(slug).documentChecks };
    files.forEach((file, i) => {
      documentChecks[file.name] = {
        verdict: reports[i].verdict,
        findingIds: reports[i].findings.map((f) => f.id),
      };
    });
    store.update(slug, { documentChecks });
  }

  // The requirements group may hold one zip of a BRD folder. Its files are checked one by one and left in a temporary folder until saved.
  const uploadLimits = { ...cfg, maxBundleBytes: bundleLimits.maxZipBytes };
  interface CheckedRequirements {
    /** One report per file, in the order the files were sent. */
    reports: DocumentReport[];
    /** The checked files of the zip, by the index of the zip among the files. */
    bundles: Map<number, ExtractedBundle>;
    /** The loose files whose secrets were replaced by examples, by index: what is saved instead of the original. */
    cleaned: Map<number, Buffer>;
    /** Removes the temporary folders; call it whatever happened. */
    release: () => void;
  }

  /** True when the checker found a secret or a piece of personal data it can replace in this file (text, PDF, Word or a picture). */
  const hasRedactableSecret = (findings: DocumentFinding[]): boolean => findings.some((f) => /^(secret|pii)-/.test(f.id) && f.redactable === true);

  /**
   * A file that still holds a secret is never saved as if it were clean: when the secrets cannot be replaced after all, the file is blocked, so the
   * person is told and nothing is stored.
   */
  const blockUncleaned = (report: DocumentReport): void => {
    report.findings.push({ id: "secret-not-cleaned", severity: "block", message: "Studio could not replace the secrets or personal data in this file, so it was not uploaded. Remove them and upload it again." });
    report.verdict = "block";
  };

  // The same check serves a Camunda 7 project (kind "migration"): loose files get that kind's checks, and a zip is read as a project.
  async function checkRequirements(
    files: Express.Multer.File[],
    kind: "requirements" | "migration" = "requirements",
  ): Promise<CheckedRequirements> {
    const reports = new Array<DocumentReport>(files.length);
    const bundles = new Map<number, ExtractedBundle>();
    const cleaned = new Map<number, Buffer>();
    const release = () => {
      for (const bundle of bundles.values()) bundle.cleanup();
      bundles.clear();
    };
    try {
      const loose = files
        .map((_f, i) => i)
        .filter((i) => !isBundleName(files[i].originalname));
      (
        await checkGroup(
          loose.map((i) => files[i]),
          kind,
        )
      ).forEach((report, k) => (reports[loose[k]] = report));
      // Secrets in a plain text file are replaced by examples; what is saved is the cleaned copy, and the list of changes is already in the report.
      for (const i of loose) {
        if (!hasRedactableSecret(reports[i].findings)) continue;
        const result = await redactDocument({ name: sanitizeFileName(files[i].originalname), buffer: files[i].buffer });
        if (result) cleaned.set(i, result.buffer);
        else blockUncleaned(reports[i]);
      }
      for (const i of files
        .map((_f, n) => n)
        .filter((n) => isBundleName(files[n].originalname))) {
        const named = {
          name: sanitizeFileName(files[i].originalname),
          buffer: files[i].buffer,
        };
        let result: BundleCheck;
        try {
          result = await checkBundle(named, kind === "migration" ? "migration" : undefined);
        } catch {
          result = {
            report: {
              name: named.name,
              verdict: "block",
              looksLikeBrd: null,
              findings: [
                {
                  id: "check-failed",
                  severity: "block",
                  message: CHECK_FAILED_MESSAGE,
                },
              ],
            },
            extracted: null,
          };
        }
        reports[i] = result.report;
        if (result.extracted) bundles.set(i, result.extracted);
        // The same for the text files inside a zip: each is cleaned where the checker left it, before it is saved.
        const kept = (result.report.bundle?.entries ?? []).filter((e) => e.verdict !== "block");
        for (let k = 0; result.extracted && k < kept.length; k += 1) {
          if (!hasRedactableSecret(kept[k].findings)) continue;
          const target = path.join(result.extracted.dir, result.extracted.paths[k]);
          const cleanedEntry = await redactDocument({ name: path.basename(target), buffer: fs.readFileSync(target) });
          if (cleanedEntry) fs.writeFileSync(target, cleanedEntry.buffer);
          else {
            kept[k].findings.push({ id: "secret-not-cleaned", severity: "block", message: "Studio could not replace the secrets or personal data in this file, so the zip was not uploaded." });
            kept[k].verdict = "block";
            result.report.verdict = "block";
          }
        }
      }
    } catch (error) {
      release();
      throw error;
    }
    return { reports, bundles, cleaned, release };
  }

  /** Saves the checked files: loose ones by name, a zip's files in their folders. Returns what was stored with the report each file got. */
  function saveRequirements(
    slug: string,
    files: Express.Multer.File[],
    checked: CheckedRequirements,
  ): { saved: UploadedFile[]; reports: DocumentReport[] } {
    const dir = store.brdPath(slug);
    const saved: UploadedFile[] = [];
    const reports: DocumentReport[] = [];
    files.forEach((file, i) => {
      const bundle = checked.bundles.get(i);
      if (!bundle) {
        saved.push(...saveUploads(dir, [{ ...file, buffer: checked.cleaned.get(i) ?? file.buffer }]));
        reports.push(checked.reports[i]);
        return;
      }
      const entries = (checked.reports[i].bundle?.entries ?? []).filter(
        (e) => e.verdict !== "block",
      );
      saveBundle(dir, bundle).forEach((item, k) => {
        saved.push(item);
        reports.push({
          name: entries[k].path,
          verdict: entries[k].verdict,
          findings: entries[k].findings,
          looksLikeBrd: null,
        });
      });
    });
    return { saved, reports };
  }

  // Shows the results before anything is created; saves nothing. A type Studio does not take is reported as blocked without running the checker.
  api.post(
    "/projects/check",
    uploadBoth.fields([{ name: "files" }, { name: "organizationFiles" }]),
    async (req, res) => {
      const groups =
        (req.files as Record<string, Express.Multer.File[]> | undefined) ?? {};
      // Organization files are checked the way the group they are for takes them; with no group named, as plain organization documents.
      const group = (req.body as { organizationGroup?: unknown } | undefined)
        ?.organizationGroup;
      const softCheck = async (
        files: Express.Multer.File[],
        kind: "requirements" | "organization",
      ): Promise<DocumentReport[]> => {
        const refused: (DocumentReport | undefined)[] = files.map((file) => {
          try {
            validateUploads(
              [file],
              uploadLimits,
              kind === "organization" ? groupKind(group) : undefined,
            );
            return undefined;
          } catch (error) {
            if (!(error instanceof HttpError)) throw error;
            return {
              name: file.originalname,
              verdict: "block",
              looksLikeBrd: null,
              findings: [
                {
                  id: "unsupported-type",
                  severity: "block",
                  message: error.message,
                },
              ],
            };
          }
        });
        const accepted = files.filter((_, i) => refused[i] === undefined);
        let checked: DocumentReport[];
        if (kind === "organization") {
          const guard = isGroup(group) ? guardKindOf(group) : kind;
          checked = [];
          for (const file of accepted) {
            if (!isArchiveName(file.originalname)) {
              checked.push(...(await checkGroup([file], guard)));
              continue;
            }
            checked.push(await checkArchive(file, group, guard));
          }
        } else {
          const found = await checkRequirements(accepted);
          found.release();
          checked = found.reports;
        }
        let next = 0;
        return refused.map((r) => r ?? checked[next++]);
      };
      const requirements = await softCheck(groups.files ?? [], "requirements");
      const organization = await softCheck(
        groups.organizationFiles ?? [],
        "organization",
      );
      res.json({ requirements, organization } satisfies DocumentChecks);
    },
  );

  api.post(
    "/projects",
    upload.fields([{ name: "files" }]),
    async (req, res) => {
      const name = text(req.body?.name, "project name", 120);
      const slug = chosenProjectSlug(name);
      const choices = createChoices(req.body, env, null, readSettings().modelProviders ?? []);
      const organizationItems = organizationChoice(req.body?.organization, library);
      const files =
        (req.files as Record<string, Express.Multer.File[]> | undefined)
          ?.files ?? [];
      validateUploads(files, uploadLimits);
      const checked = await checkRequirements(files);
      try {
        if (
          !gate(
            res,
            { requirements: checked.reports, organization: [] },
            acknowledgedNames(req.body),
          )
        )
          return;
        store.create(slug, name, { ...(choices ?? {}), organizationItems });
        try {
          const { saved, reports } = saveRequirements(slug, files, checked);
          recordChecks(slug, saved, reports);
        } catch (error) {
          fs.rmSync(store.brdPath(slug), { recursive: true, force: true });
          throw error;
        }
      } finally {
        checked.release();
      }
      res.status(201).json(detail(slug));
    },
  );

  api.post("/projects/:slug/files", upload.array("files"), async (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    validateUploads(files, uploadLimits);
    const checked = await checkRequirements(files);
    try {
      if (
        !gate(
          res,
          { requirements: checked.reports, organization: [] },
          acknowledgedNames(req.body),
        )
      )
        return;
      const { saved, reports } = saveRequirements(slug, files, checked);
      recordChecks(slug, saved, reports);
    } finally {
      checked.release();
    }
    res.status(201).json(detail(slug));
  });

  // ---------------------------------------------------------------- Organization Artifacts
  // One library for every project, kept in Studio's settings folder. A run copies it into the project; the web app never reads a file back.
  // Each item says which projects it is added to, by name; the answer also lists every project, so an item can be added to one.
  const libraryView = (extra: Partial<OrgLibrary> = {}): OrgLibrary => {
    const projects = store.list();
    const sets = projects.map((p) => ({ slug: p.slug, name: p.name, items: new Set(p.organizationItems) }));
    const base = library.list();
    return {
      ...base,
      ...extra,
      groups: base.groups.map((g) => ({
        ...g,
        files: g.files.map((f) => ({ ...f, projects: sets.filter((p) => p.items.has(itemKey(g.id, f.name))).map(({ slug, name }) => ({ slug, name })) })),
      })),
      projects: sets.map(({ slug, name }) => ({ slug, name })),
    };
  };

  api.get("/organization", (_req, res) => void res.json(libraryView()));

  // Files arrive in the field `files`, each with its path inside a chosen folder in the field `paths` (same order).
  api.post(
    "/organization/:group",
    uploadLibrary.fields([{ name: "files" }]),
    async (req, res) => {
      const group = String(req.params.group);
      const files =
        (req.files as Record<string, Express.Multer.File[]> | undefined)
          ?.files ?? [];
      const sent = (req.body as { paths?: unknown } | undefined)?.paths;
      const paths = (
        Array.isArray(sent) ? sent : sent === undefined ? [] : [sent]
      ).filter((v): v is string => typeof v === "string");
      const unpacked = expandArchives(
        files.map((f, i) => ({
          relativePath: paths[i] || f.originalname,
          buffer: f.buffer,
        })),
        unpackLimits,
      );
      const { kept, leftOut: skipped } = library.leaveOut(group, unpacked.files);
      const leftOut = {
        count: skipped.count + unpacked.leftOut.count,
        folders: [...new Set([...skipped.folders, ...unpacked.leftOut.folders])],
      };
      if (kept.length === 0 && leftOut.count > 0)
        throw new HttpError(
          `Everything in this folder is a dependency or build folder (${leftOut.folders.join(", ")}), which is never added, so nothing was added.`,
          400,
        );
      const prepared = library.prepare(group, kept);
      // The person's OK for a zip covers the files inside it: the check showed one result for the zip, under the zip's name.
      const okNames = acknowledgedNames(req.body);
      kept.forEach((k, i) => {
        if (k.origin !== undefined && okNames.has(sanitizeFileName(k.origin)))
          okNames.add(prepared[i].relativePath.split("/").pop() as string);
      });
      const reports = await checkDocuments(
        prepared.map((p) => ({
          name: p.relativePath.split("/").pop() as string,
          buffer: p.buffer,
        })),
        guardKindOf(group),
      );
      if (
        !gate(
          res,
          { requirements: [], organization: reports },
          okNames,
        )
      )
        return;
      // Secrets in a plain text file are replaced by examples before the file is kept; a file that cannot be cleaned is not kept at all.
      for (let i = 0; i < prepared.length; i += 1) {
        if (!hasRedactableSecret(reports[i].findings)) continue;
        const cleanedFile = await redactDocument({ name: prepared[i].relativePath.split("/").pop() as string, buffer: prepared[i].buffer });
        if (!cleanedFile) throw new HttpError(`Studio could not replace the secrets or personal data in "${prepared[i].relativePath}", so nothing was added. Remove them and try again.`, 422);
        prepared[i].buffer = cleanedFile.buffer;
      }
      library.add(group, prepared, reports);
      res.status(201).json(libraryView(leftOut.count > 0 ? { leftOut } : {}));
    },
  );

  api.delete("/organization/:group/:name", (req, res) => {
    const group = String(req.params.group);
    const name = String(req.params.name);
    library.remove(group, name);
    // An item taken out of the library is taken out of every project's set too; each project's copy is brought in line at its next run.
    const key = itemKey(group, name);
    for (const project of store.list())
      if (project.organizationItems.includes(key))
        store.update(project.slug, { organizationItems: project.organizationItems.filter((i) => i !== key) });
    res.json(libraryView());
  });

  // Sets exactly which projects one item is added to. The projects named are checked; a project not named no longer follows the item.
  api.put("/organization/:group/:name/projects", (req, res) => {
    const group = String(req.params.group);
    const name = String(req.params.name);
    const key = itemKey(group, name);
    if (!library.has(key)) throw new HttpError("That item is not in the library.", 404);
    const sent = (req.body as { slugs?: unknown } | undefined)?.slugs;
    if (!Array.isArray(sent) || sent.some((s) => typeof s !== "string"))
      throw new HttpError("Choose the projects from the list.", 400);
    const wanted = new Set(sent as string[]);
    const projects = store.list();
    for (const slug of wanted)
      if (!projects.some((p) => p.slug === slug)) throw new HttpError("One of those projects no longer exists. Reload the page and try again.", 400);
    for (const project of projects) {
      const has = project.organizationItems.includes(key);
      if (wanted.has(project.slug) === has) continue;
      store.update(project.slug, {
        organizationItems: has ? project.organizationItems.filter((i) => i !== key) : [...project.organizationItems, key],
      });
    }
    res.json(libraryView());
  });

  // ---------------------------------------------------------------- Camunda 7 to 8 migration
  // Its own page asks what the command needs. The project is created as a migration and the run starts at once; answers to the stages' questions go through the normal chat.
  registerMigrationRoutes(api, {
    cfg,
    store,
    maxBundleBytes: bundleLimits.maxZipBytes,
    checkProject: (files) => checkRequirements(files, "migration"),
    // `checked` is what checkProject returned, which is a CheckedRequirements.
    saveProject: (slug, files, checked) => saveRequirements(slug, files, checked as CheckedRequirements),
    gate,
    acknowledged: acknowledgedNames,
    record: recordChecks,
    // A zip of the project may be larger than one file; only one zip is read per request, as for requirements.
    upload: multer({
      storage: multer.memoryStorage(),
      fileFilter: oneZip,
      limits: { fileSize: biggest, files: cfg.maxLibraryFiles },
    }),
    begin: (slug) => {
      const text = "Start the migration to Camunda 8.";
      say(slug, "user", text);
      runner.send(slug, { text, engine: MIGRATION_ENGINE });
    },
  });

  api.get("/projects/:slug", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    // A state written before versions existed is converted here, explicitly, by the state engine; a failure stays visible in the project's rows.
    ensureStateCurrent({ cfg, store, busy: (s) => runner.busy(s) }, slug);
    announceLive(slug);
    res.json(detail(slug));
  });

  // The running application's addresses, each checked from this computer. Nothing in the file is ever run.
  // "Change for the next run": the order of a project's model providers. The next run tells the agent, which updates the state and the generated chain.
  api.put("/projects/:slug/model-providers", (req, res) => {
    const slug = String(req.params.slug);
    const current = store.get(slug).agentic;
    if (!current?.enabled)
      throw new HttpError(
        "This workflow does not use an AI agent, so it has no model providers to change.",
        409,
      );
    const providers = validateProviders(req.body?.providers, { approved: readSettings().modelProviders ?? [] });
    store.update(slug, {
      agentic: { enabled: true, ...providers[0], providers },
    });
    res.json(detail(slug));
  });

  api.get("/projects/:slug/live", async (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    announceLive(slug);
    res.json(await live.info(slug, `http://${req.headers.host}`));
  });

  // What a Pega project carried over into its Camunda workflow and how it performs on the chosen runtime (Pega projects only).
  api.get("/projects/:slug/pega-migration-report", async (req, res) => {
    const slug = String(req.params.slug);
    const meta = store.get(slug);
    if (meta.pega !== true) throw new HttpError("This project did not start from a Pega export, so it has no Pega migration report.", 404);
    res.json(await pegaMigrationReport({ repoRoot: cfg.repoRoot, brdDir: cfg.brdDir, projectsDir: cfg.projectsDir, slug, run: pegaReportRunner }));
  });

  // The security review the stage's gate left in the project, already in plain words. Studio only reads it.
  api.get("/projects/:slug/security", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(readSecurityReport(store.projectPath(slug)));
  });

  // The automatic checks of the Code stage, from the reports the build's own check left in the project. Studio only reads them.
  api.get("/projects/:slug/checks", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(
      readChecksReport(
        store.projectPath(slug),
        slug,
        projectSnapshot(store, slug).engine,
        loadRuleNames(cfg.repoRoot),
      ),
    );
  });

  // What the project's test runs left on disk. Studio only reads it; running the tests is the agent's job.
  api.get("/projects/:slug/tests", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const run = runner.status(slug);
    res.json(
      buildTestsReport(
        store.projectPath(slug),
        slug,
        run === "running" || run === "queued",
      ),
    );
  });

  // A migration told step by step: counts and sentences read from the files the migration tools wrote. Studio only reads them.
  api.get("/projects/:slug/migration-report", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const dir = store.projectPath(slug);
    const answered = Object.entries(choices.read(dir, slug)?.choices ?? {})
      .filter(([, c]) => c.decision !== "skip")
      .map(([id]) => id);
    res.json(buildMigrationReport(dir, slug, { chosen: answered }));
  });

  // The static and dynamic testing of a migration and the tests that exist. Read from the files `verification.py` wrote.
  api.get("/projects/:slug/verification", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(readVerification(store.projectPath(slug), slug));
  });

  // What the coding agent used on this project and an estimated cost, from the agent's own usage records (one adapter per agent) and a dated price list.
  // Numbers only; Studio reads no message text.
  api.get("/projects/:slug/cost", async (req, res) => {
    const slug = String(req.params.slug);
    const meta = store.get(slug);
    const dir = store.projectPath(slug);
    // Every session ever seen is remembered with the agent that made it, so clearing the chat or changing agent never makes earlier work disappear from the total.
    const seenFile = path.join(dir, LAYOUT.state, "cost-sessions.json");
    let seen: { id: string; agent: string }[] = [];
    try {
      const raw =
        (
          JSON.parse(fs.readFileSync(seenFile, "utf-8")) as {
            sessions?: unknown[];
          }
        ).sessions ?? [];
      // The first version of this file held bare session ids, all from the project's agent.
      seen = raw.flatMap((s) =>
        typeof s === "string"
          ? [{ id: s, agent: meta.agentId ?? "claude" }]
          : typeof (s as { id?: unknown })?.id === "string"
            ? [
                {
                  id: (s as { id: string }).id,
                  agent: String((s as { agent?: unknown }).agent ?? "claude"),
                },
              ]
            : [],
      );
    } catch {
      /* none yet */
    }
    if (meta.sessionId && !seen.some((s) => s.id === meta.sessionId)) {
      seen = [...seen, { id: meta.sessionId, agent: meta.agentId ?? "claude" }];
      try {
        fs.mkdirSync(path.dirname(seenFile), { recursive: true });
        fs.writeFileSync(seenFile, JSON.stringify({ sessions: seen }) + "\n");
      } catch {
        /* the total is still right for now */
      }
    }
    const state = readGenerationState(dir);
    const defs =
      stagesFor(projectSnapshot(store, slug).engine ?? "migration") ?? [];
    const stageEnds = inPegaPhase(meta) ? pegaStageEnds(dir) : defs.flatMap((d) => {
      const times = (state?.stages[d.id]?.versions ?? [])
        .map((v) => Date.parse(v.createdAt))
        .filter((t) => Number.isFinite(t));
      return times.length
        ? [{ id: d.id, label: d.label, at: Math.max(...times) }]
        : [];
    });
    const cost = await buildCost({
        cwd: cfg.repoRoot,
        sessions: seen,
        recorded: readRecordedUsage(store.brdPath(slug)),
        runs: readRuns(store.brdPath(slug)),
        stageEnds,
        ...(inPegaPhase(meta) ? (() => { const w = pegaCostWindows(dir); return { stageWindows: w.windows, otherStage: w.other }; })() : {}),
        env,
        custom: loadCustomPrices(studioFolder(env)),
      });
    res.json(cost);
  });

  // The tables behind the data stages, read from the design document or the migrations. Parsed only, never executed.
  api.get("/projects/:slug/data-model", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(
      readDataModel(
        store.projectPath(slug),
        slug,
        req.query.source === "design" ? "design" : undefined,
      ),
    );
  });

  // The process diagram joined with what was built for each step. Read from files; nothing is run.
  api.get("/projects/:slug/build-map", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const diagram = listOutputs(
      store,
      slug,
      projectSnapshot(store, slug).engine,
    ).find((o) => o.kind === "diagram");
    res.json(
      readBuildMap(store.projectPath(slug), slug, diagram?.path ?? null),
    );
  });

  // Rename changes the name people see (the card, the title, the state file); the slug, the folders and the web address stay.
  api.patch("/projects/:slug", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const name = text(req.body?.name, "project name", MAX_NAME_LENGTH);
    chosenProjectSlug(name);
    if (runner.busy(slug))
      throw new HttpError(
        `${agentNameStart(readSettings().agentId)} is still working on this project. Stop it first, then rename the project.`,
        409,
      );
    store.update(slug, { name });
    renameInState(store.projectPath(slug), name);
    res.json(summary(slug));
  });

  api.delete("/projects/:slug", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    if (runner.busy(slug))
      throw new HttpError(
        `${agentNameStart(readSettings().agentId)} is still working on this project. Stop it first, then delete the project.`,
        409,
      );
    // ?permanent=true removes the project with no backup at all; otherwise its metadata is kept in a backup folder.
    const permanent = req.query.permanent === "true";
    const kept = permanent
      ? null
      : archiveProject(
          cfg,
          store,
          slug,
          new Date(),
          agentName(readSettings().agentId),
        );
    if (permanent) deleteProjectPermanently(store, slug);
    runner.forget(slug);
    res.json({
      deleted: true,
      backup: kept ? path.relative(cfg.repoRoot, kept) : null,
    });
  });

  api.post("/projects/:slug/messages", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const body = text(req.body?.text, "message", MAX_MESSAGE);
    // A pasted password or key is refused before anything is shown, sent on or stored: secrets go under Environment variables, never in the chat.
    // (A request a Studio button builds for the agent carries a short line to show; only what the person types is checked.)
    if (typeof req.body?.shown !== "string" && looksLikeSecret(body, readRequiredEnv(cfg.projectsDir, slug).map((r) => r.name)))
      throw new HttpError(SECRET_IN_CHAT_NOTICE, 400);
    // A Pega project's chat (before the hand-over) has no engine, version or pipeline: the runner locks the agent to that project's graph files.
    if (inPegaPhase(store.get(slug))) {
      say(slug, "user", body, typeof req.body?.shown !== "string");
      runner.send(slug, { text: body, engine: AUTO });
      return void res.status(202).json({ handled: "run" });
    }
    const engine = engineChoice(
      req.body?.engine,
      agentName(readSettings().agentId),
      env,
    );
    // A migration has its own page; a project that is not one cannot become one through the chat.
    if (
      engine === MIGRATION_ENGINE &&
      store.get(slug).engine !== MIGRATION_ENGINE
    )
      throw new HttpError("Start a migration from the Migration page.", 400);
    const engineVersion = versionChoice(
      req.body?.engineVersion,
      store.get(slug).engine ?? engine,
    );
    // A Camunda build never starts without a version: the saved one, the one its state file records, or the one sent now. None is assumed.
    const projectEngine = store.get(slug).engine ?? engine;
    if (
      projectEngine !== AUTO &&
      !ownsPipeline(projectEngine) &&
      versionsFor(projectEngine).length > 0 &&
      !store.get(slug).engineVersion &&
      !engineVersion &&
      !readGenerationState(store.projectPath(slug))?.engineVersion
    ) {
      throw new HttpError(
        `Choose the ${engineLabel(projectEngine)} version to build for: ${versionsFor(projectEngine).join(", ")}.`,
        400,
      );
    }
    // The agentic choice is checked against the version the project builds on: the one it already has, else the one chosen now.
    const agentic = agenticChoice(
      req.body?.agentic,
      store.get(slug).engine ?? engine,
      store.get(slug).engineVersion ?? engineVersion,
      readSettings().modelProviders ?? [],
    );
    // A button may send a long request for the agent and a short human line for the chat; the line is only ever shown, never sent on.
    const shown = typeof req.body?.shown === "string" ? req.body.shown.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    say(slug, "user", shown !== "" ? shown : body, typeof req.body?.shown !== "string");
    if (isStatusQuestion(body)) {
      const snap = projectSnapshot(store, slug);
      say(
        slug,
        "status",
        answerStatus({
          projectName: snap.meta.name,
          stages: snap.stages,
          approval: snap.approval,
          run: runner.status(slug),
          lastStep: runner.latestStep(slug),
          evidence: bpmnEvidence(store.projectPath(slug)),
        }, body),
      );
      return void res.json({ handled: "status" });
    }
    // The first choice is kept: the pipeline records it in the project, so a later message cannot change it.
    if (engineVersion !== null && store.get(slug).engineVersion === null)
      store.update(slug, { engineVersion });
    if (agentic !== null && store.get(slug).agentic === null)
      store.update(slug, { agentic });
    runner.send(slug, { text: body, engine });
    res.status(202).json({ handled: "run" });
  });

  api.post("/projects/:slug/approvals", async (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const decision = req.body?.decision as ApprovalDecision;
    if (decision !== "approve" && decision !== "changes")
      throw new HttpError("Choose approve or request changes.", 400);
    const pending = projectSnapshot(store, slug).approval;
    // Approval may name any saved version of the stage's document; a request for changes is always about the current one.
    const chosen = !pending
      ? undefined
      : decision === "approve"
        ? pending.versions.find((v) => v.version === req.body?.version)?.version
        : pending.version === req.body?.version
          ? pending.version
          : undefined;
    if (
      !pending ||
      pending.stageId !== req.body?.stageId ||
      chosen === undefined
    ) {
      throw new HttpError(
        "That version is no longer waiting for approval. Refresh to see the latest.",
        409,
      );
    }
    const label = `${pending.stageLabel.toLowerCase()} (version ${chosen})`;
    // The approver is the signed-in person the server verified, never a name typed in a request or in Settings.
    const approver = userOf(res);
    if (!approver) throw new HttpError("Sign in to Orkest-AI to continue.", 401);
    // A production step (named in the sign-in settings) is signed only by an administrator.
    if (decision === "approve" && auth.productionStages.includes(pending.stageId) && !approver.roles.includes("admin"))
      throw new HttpError("Only an administrator can approve a production step.", 403);
    // With the shared vault, a production approval is also signed in the vault's own key by the administrator (their own vault login). Everything Studio can
    // check itself is checked FIRST (the named version, its hash, the person, Studio's own key); the vault signs last, and without its signature nothing is recorded.
    let vaultSigned: { facts: ApprovalFacts; signature: string; keyVersion: number | null } | null = null;
    if (decision === "approve" && secrets?.vault.mode === "central" && auth.productionStages.includes(pending.stageId)) {
      const sha256 = typeof req.body?.sha256 === "string" ? req.body.sha256 : null;
      const invalid = checkApprovalInput({ sha256, by: approver.username });
      if (invalid) throw new HttpError(`The approval was not recorded: ${invalid}`, 409);
      const shown = pending.versions.find((v) => v.version === chosen)?.sha256;
      if (shown && shown.toLowerCase() !== sha256?.toLowerCase()) throw new HttpError("The approval was not recorded: that is not the version you looked at. Refresh and look at it again.", 409);
      if (!approvalKeyReady(studioFolder(env))) throw new HttpError("The approval was not recorded: Studio's own approval key is not ready, and a production step needs it.", 409);
      const facts: ApprovalFacts = { slug, stage: pending.stageId, version: chosen, by: approver.username, sha256: sha256!.toLowerCase() };
      const signed = await signApproval(secrets.vault, vaultPersonOf(approver), facts);
      if (!signed.ok) throw new HttpError(signFailureText(signed), signed.state === "refused" ? 403 : 409);
      // The engine checks the vault's signature offline, so the vault's public key must be in Studio's folder (signed by Studio's key) before the engine is asked.
      const exported = await exportVaultKeys(secrets.vault, vaultPersonOf(approver), studioFolder(env), auth.productionStages);
      if (exported) throw new HttpError(`The approval was not recorded: ${exported}`, 409);
      vaultSigned = { facts, signature: signed.value.signature, keyVersion: signed.value.keyVersion };
    }
    if (decision === "approve") {
      // With Studio's approval key in place the approval is recorded here, signed: the engine accepts no other, so the agent cannot approve for the person.
      if (approvalKeyReady(studioFolder(env))) {
        const refusal = recordSignedApproval({ repoRoot: cfg.repoRoot, projectDir: store.projectPath(slug), stage: pending.stageId, version: chosen, by: approver.username, studioDir: studioFolder(env), sha256: typeof req.body?.sha256 === "string" ? req.body.sha256 : null, role: vaultPersonOf(approver).role, vaultSignature: vaultSigned?.signature ?? null });
        if (refusal) throw new HttpError(`The approval was not recorded: ${refusal}`, 409);
        // The vault's signature is kept beside the project's record, with the key version, so it can be checked again later.
        if (vaultSigned) saveVaultSignature(store.projectPath(slug), vaultSigned.facts, vaultSigned.signature, vaultSigned.keyVersion);
        say(slug, "user", `Approved: ${label}.${vaultSigned ? ` Signed in the shared vault (key version ${vaultSigned.keyVersion ?? "unknown"}).` : ""}`);
        runner.send(slug, { engine: "auto", text: `The person approved the ${label} in Studio and Studio recorded it. Do not run engine.js approve. Continue to the next stage.` });
        return void res.status(202).json({ handled: "run" });
      }
      say(slug, "user", `Approved: ${label}.`);
      const older =
        chosen === pending.version
          ? ""
          : ` This is not the newest version: record it with engine.js approve --version ${chosen}, which makes it the current version, and re-review any later stage it marks stale.`;
      runner.send(slug, {
        engine: "auto",
        text: `I approve the ${label}. Please record the approval and continue to the next stage.${older}`,
      });
    } else {
      const note = text(req.body?.note, "note about what to change", MAX_NOTE);
      say(slug, "user", `Changes requested for the ${label}: ${note}`);
      runner.send(slug, {
        engine: "auto",
        text: `I am not approving the ${label} yet. Please revise it as follows: ${note}`,
      });
    }
    res.status(202).json({ handled: "run" });
  });

  registerPermissionRoutes(api, { runner, exists: (slug) => store.exists(slug) });

  api.post("/projects/:slug/cancel", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json({ cancelled: runner.cancel(slug) });
  });

  api.post("/projects/:slug/session/clear", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    runner.clearSession(slug);
    res.json({ cleared: true });
  });

  api.get("/projects/:slug/file", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    const file = resolveReadable(store, slug, String(req.query.path ?? ""));
    // The agent wrote this file. An XML file opened as a page can run script, and it must never run as Studio, which holds the person's proof.
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.type(file.contentType).send(fs.readFileSync(file.absolute));
  });

  // The build view's code explorer: names and contents of the generated project folder, never anything outside it.
  api.get("/projects/:slug/tree", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(listCodeTree(store.projectPath(slug), slug));
  });

  api.get("/projects/:slug/code.zip", async (req, res) => {
    const slug = String(req.params.slug);
    // A migration downloads what it migrated (the application and the converted models), not the Camunda 7 copy or the documents.
    const migrated = store.get(slug).engine === "migration";
    await sendCodeZip(
      res,
      store.projectPath(slug),
      slug,
      zipLimits,
      migrated ? MIGRATION_DOWNLOAD_FOLDERS : undefined,
    );
  });

  api.get("/projects/:slug/code", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(
      readCodeFile(store.projectPath(slug), String(req.query.path ?? "")),
    );
  });

  // The graphs for the graph page, as data (the page draws them itself): the requirements graph, and the Pega graph a Pega project was handed over with.
  // The Camunda 7 project's graph for a migration: processes with their steps, the code behind them, forms and errors.
  api.get("/projects/:slug/migration-graph", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(readMigrationGraph(store.projectPath(slug), slug));
  });

  api.get("/projects/:slug/requirements-graph", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(readRequirementsGraph(store.projectPath(slug), slug));
  });

  // Service levels, deadlines, routing and timers a person adds because the Pega export does not state them (saved beside the graph by the repository's own tool).
  const factsGraph = (slug: string): string => {
    store.get(slug);
    const graph = factsGraphPath(cfg.projectsDir, store.brdPath(slug), slug);
    if (!graph) throw new HttpError("This project has no Pega graph to add facts to.", 404);
    return graph;
  };
  api.get("/projects/:slug/pega-facts", (req, res) => {
    const graph = factsGraph(String(req.params.slug));
    res.json(factsResponse(graph));
  });
  api.post("/projects/:slug/pega-facts", async (req, res) => {
    const graph = factsGraph(String(req.params.slug));
    await saveFact(cfg.repoRoot, graph, validateFactInput(req.body));
    res.status(201).json(factsResponse(graph));
  });
  api.delete("/projects/:slug/pega-facts/:id", (req, res) => {
    const graph = factsGraph(String(req.params.slug));
    removeFact(graph, String(req.params.id));
    res.json(factsResponse(graph));
  });

  api.get("/projects/:slug/pega-graph", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    res.json(readHandedOverPegaGraph(store.brdPath(slug)));
  });

  api.get("/projects/:slug/graph", async (req, res) => {
    const slug = String(req.params.slug);
    const meta = store.get(slug);
    const html = await ensureGraphView(
      cfg,
      store,
      slug,
      projectSnapshot(store, slug).engine ?? meta.engine,
    );
    if (!html)
      throw new HttpError("The requirements graph is not ready yet.", 404);
    res.setHeader("Content-Security-Policy", GRAPH_CSP);
    res.type("text/html; charset=utf-8").send(fs.readFileSync(html));
  });

  api.get("/projects/:slug/events", (req, res) => {
    const slug = String(req.params.slug);
    store.get(slug);
    runner.syncStages(slug);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let lastSent =
      Number(req.get("Last-Event-ID") ?? req.query.after ?? 0) || 0;
    const write = (item: { seq: number; event: unknown }) => {
      if (item.seq <= lastSent) return;
      lastSent = item.seq;
      res.write(`id: ${item.seq}\ndata: ${JSON.stringify(item.event)}\n\n`);
    };
    // Subscribe before replaying so nothing appended in between is lost; the seq check drops duplicates.
    const buffered: Parameters<typeof write>[0][] = [];
    let replaying = true;
    const unsubscribe = hub.subscribe(slug, (item) =>
      replaying ? buffered.push(item) : write(item),
    );
    hub.read(slug, lastSent).forEach(write);
    buffered.forEach(write);
    replaying = false;
    // The stream belongs to the session that opened it: it ends when that session does (logout, expiry, eviction, a refused renewal). The heartbeat checks
    // again as a safety net, so a stream never outlives its session by more than one beat.
    const ref = sessionRefOf(res);
    const stopWatching = ref ? auth.watch(ref, () => res.end()) : () => undefined;
    const heartbeat = setInterval(() => {
      if (ref && !auth.isLive(ref)) return void res.end();
      res.write(": keep-alive\n\n");
    }, HEARTBEAT_MS);
    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      stopWatching();
    });
  });

  app.use("/api", api);

  // ---------------------------------------------------------------- built web app
  if (fs.existsSync(path.join(cfg.webDist, "index.html"))) {
    app.use((_req, res, next) => {
      res.setHeader("Content-Security-Policy", APP_CSP);
      next();
    });
    app.use(express.static(cfg.webDist, { index: false }));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api")) return next();
      // The page names the current script files, so it is always asked for again (a cheap 304 when nothing changed); the hashed files can stay cached.
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(cfg.webDist, "index.html"));
    });
  }

  // ---------------------------------------------------------------- errors
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (error instanceof HttpError)
        return void res.status(error.status).json({ error: error.message });
      const bodyError = (error as { type?: unknown } | null)?.type;
      if (bodyError === "entity.too.large")
        return void res
          .status(413)
          .json({ error: "The request body is too large." });
      if (bodyError === "entity.parse.failed")
        return void res
          .status(400)
          .json({ error: "The request body is not valid JSON." });
      // A multipart body the parser cannot read (a broken part header, a bad file name, a cut-off body) is the sender's mistake, not a server fault.
      if (isUploadParseError(error))
        return void res
          .status(400)
          .json({ error: "The upload could not be read. Check the files and send them again." });
      if (error instanceof multer.MulterError) {
        const tooBig = error.code === "LIMIT_FILE_SIZE";
        return void res.status(tooBig ? 413 : 400).json({
          error: tooBig
            ? "A file is too large to upload."
            : "Too many files at once.",
        });
      }
      console.error(
        "Unexpected error:",
        error instanceof Error ? error.message : error,
      );
      res.status(500).json({
        error:
          "Something went wrong on this computer. Check the Studio window for details.",
      });
    },
  );

  return app;
}
