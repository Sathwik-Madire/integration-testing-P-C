import { createApp } from './app.js';
import type { StudioConfig } from './config.js';
import { EventHub } from './hub.js';
import { OrganizationStore } from './org-library.js';
import { describeMigration, migratePegaProjects, runLoggedAsActive } from './pega-migrate.js';
import { pageAddress, PersonProof } from './person.js';
import { DESKTOP_TOKEN_VARIABLE, handoffShow, loginHandoff } from './person-handoff.js';
import { ProjectStore } from './projects.js';
import { describeStateMigration, migrateStateProjects } from './state-migrate.js';
import { Runner } from './runner.js';
import { organizationFolder, studioFolder } from './settings.js';
import { ensureApprovalKey, signChat } from './approval-key.js';
import { ConnectorChoices } from './connector-choices.js';
import { connectorsFolder, TemplateLibrary } from './template-library.js';
import { openSecretStore, useSecretStore } from './openbao/store.js';
import { buildVaultSetup } from './openbao/vault-setup.js';
import { describeListenError } from './startup.js';
import { AgentTokens } from './agent-secret.js';
import { buildAuth, NotSetUpAuth } from './auth/service.js';
import { LOGIN_PATH } from '../../shared/types.js';
import { ignoreCredentials, ignoredCredentialsWarning } from './credential-warning.js';
import { installShutdown } from './shutdown.js';

/** Builds Studio from a checked configuration and starts listening. A listen failure is reported in plain words and ends the process. */
export function run(cfg: StudioConfig): void {
  // Sign-in settings come from configuration/auth.json. If they are missing or wrong, Studio still starts but serves nothing except /health and says why.
  // Only a desktop start (ORKEST_DESKTOP=1 with the hand-over pipe) gives the finished sign-in to the app's window instead of redirecting the browser.
  const desktopHandoff = loginHandoff();
  // The token only matters to the hand-over line; the programs Studio starts later never need it.
  delete process.env[DESKTOP_TOKEN_VARIABLE];
  const auth = buildAuth({ repoRoot: cfg.repoRoot, studio: { host: cfg.host, port: cfg.port }, pageUrl: pageAddress(cfg), loginUrl: LOGIN_PATH, ...(desktopHandoff ? { desktopHandoff } : {}) });
  // Where secrets live: configuration/openbao.json. With the shared vault each signed-in person has their own store and the vault of this computer is never opened
  // (its token is not even read); with the local mode, first, before any program is started, the token leaves this process's environment and the values are read.
  const vault = buildVaultSetup({ auth });
  if (vault.secrets === null) useSecretStore(openSecretStore(process.env)).startRefreshing();
  else if (vault.problem !== null) console.warn(`The shared vault is not set up, so Studio cannot read or save secrets. Reason: ${vault.problem}`);
  // Then every other credential-named variable (the repository .env, the terminal, Windows settings) is ignored and named, never used.
  for (const line of ignoredCredentialsWarning(ignoreCredentials(cfg.repoRoot, process.env))) console.warn(line);
  const store = new ProjectStore(cfg);
  const hub = new EventHub(store);
  const library = new OrganizationStore(organizationFolder(), { maxFiles: cfg.maxLibraryFiles, maxFileBytes: cfg.maxFileBytes });
  // One copy of the template library, shared by the screens that change it and the runs that read it.
  const templates = new TemplateLibrary(connectorsFolder());
  ensureApprovalKey(studioFolder());
  hub.signer = (slug, seq, text) => signChat(studioFolder(), slug, seq, text);
  const choices = new ConnectorChoices(studioFolder());
  // Made once here and shared: the Runner gives it to the coding agent processes it starts, and the server asks for it on the agent's own routes.
  const agentTokens = new AgentTokens();
  const runner = new Runner(cfg, store, hub, undefined, undefined, undefined, undefined, undefined, library, templates, choices, undefined, undefined, undefined, agentTokens);
  runner.recoverInterrupted();
  // First, the state files written before schema versions: the state engine refuses them until `engine.js migrate-state` converts them, and the Pega migration below calls engine.js. One line per project; a failure leaves that project as it was and shows in its rows.
  const busy = (slug: string) => runner.busy(slug) || runLoggedAsActive(hub, slug);
  try {
    for (const line of describeStateMigration(migrateStateProjects({ cfg, store, busy }))) console.log(line);
  } catch (error) {
    console.error(`State schema migration could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Pega projects handed over before the Pega engines existed move to engine `pega-camunda8`: logged per project, never silent, and a failure leaves that project as it was.
  try {
    for (const line of describeMigration(migratePegaProjects({ cfg, store, busy }))) console.log(line);
  } catch (error) {
    console.error(`Pega engine migration could not run: ${error instanceof Error ? error.message : String(error)}`);
  }

  // The link this prints is how the person's browser proves it is theirs (person.ts); nothing else holds its code.
  // Only when the desktop app asked for it (ORKEST_PROOF_HANDOFF) and Studio's output is a pipe to it, the code goes to that parent instead (person-handoff.ts).
  const person = new PersonProof(pageAddress(cfg), handoffShow());
  // The technical reason (file and key names) is shown here, in this window only; a browser is only ever told the plain message.
  if (auth instanceof NotSetUpAuth) console.warn(`Sign-in is not set up, so Studio will not serve any data. Reason: ${auth.problem}`);
  const server = createApp({ cfg, store, hub, runner, library, templates, choices, person, auth, agentTokens, ...(vault.secrets ? { secrets: vault.secrets } : {}) }).listen(cfg.port, cfg.host, () => {
    console.log(`Orkest AI Studio is running at http://${cfg.host}:${cfg.port}`);
    person.showLink();
  });
  installShutdown({ server, runner });
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(describeListenError(error, cfg.port, cfg.host));
    process.exit(1);
  });
}
