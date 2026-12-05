import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { whichProgram } from '../agents/exec.js';
import { loadConfig } from '../config.js';
import { studioFolder } from '../studio-folder.js';
import { BaoClient, BaoError, loadBaoConfig, takeBaoToken, type BaoConfig, type SealStatus } from './client.js';
import { moveCredentials, windowsUserEnvironment } from './move.js';
import { STORE_TEXT } from './store.js';

/**
 * The commands a person runs in their own terminal, in apps/studio:
 *
 *   npm run secrets:setup        once: starts the store, initialises it (the unlock keys and the root token appear only in your terminal), unlocks it, makes
 *                                the key-value store, a policy limited to it and Studio's token. Safe to run again: it never overwrites what exists.
 *   npm run secrets:start        after each restart of the computer: starts the store and asks for your unlock keys.
 *   npm run secrets:status       says whether it runs, is unlocked and accepts the token in BAO_TOKEN.
 *   npm run secrets:move         lists, by name, the credentials still in files and in the Windows user environment, and where they would go. Changes nothing.
 *   npm run secrets:move:apply   copies them and reads each back. The file copies, and then the Windows user variables, are removed only when you type yes (two questions).
 *
 * No coding agent runs these (agents/policy.json refuses them). The unlock keys and the root token are never read, kept or written by this program, except
 * that setup asks you to paste the root token once, holds it in memory for its few calls and forgets it. How to keep the keys: the design document,
 * docs/superpowers/specs/2026-11-28-openbao-credentials-design.md.
 */
export interface Terminal {
  /** A person is typing: false for a program or a pipe, which may not set up or unlock. */
  interactive: boolean;
  say(line: string): void;
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
}

export interface CommandDeps {
  config: BaoConfig;
  /** The token in BAO_TOKEN, if any. */
  token: string | null;
  terminal: Terminal;
  /** Runs the bao program in the person's terminal: what it asks and prints goes only there. */
  bao(args: string[]): Promise<number>;
  /** Starts the server so that it keeps running after this command ends. */
  startServer(configFile: string, logFile: string): void;
}

const NEXT_START = 'To use it in Studio, in the PowerShell window you start Studio from:\n'
  + "    $env:BAO_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'Studio token' -AsSecureString)).Password\n"
  + '    npm start';

/** The server's own configuration: one local data folder (PebbleDB, the single-server storage of OpenBao 2.7) and one loopback listener without TLS. */
export function serverConfig(config: BaoConfig): string {
  const text = (value: string): string => JSON.stringify(value.replaceAll('\\', '/'));
  return [
    '# Written once by Orkest AI (npm run secrets:setup). Yours to change; it is never overwritten.',
    'storage "pebbledb" {',
    `  path = ${text(path.join(config.home, 'data'))}`,
    '}',
    'listener "tcp" {',
    `  address     = ${text(new URL(config.address).host)}`,
    '  tls_disable = "true"',
    '}',
    `api_addr           = ${text(config.address)}`,
    'disable_clustering = true',
    `audit "file" "file" {`,
    '  description = "Every request, with values only as hashes"',
    '  options {',
    `    file_path = ${text(path.join(config.home, config.auditFile))}`,
    '  }',
    '}',
    'ui                 = false',
    '',
  ].join('\n');
}

const policyText = (config: BaoConfig): string => `path "${config.mount}/data/*" {\n  capabilities = ["create", "read", "update"]\n}\n`;

async function statusOf(client: BaoClient): Promise<SealStatus | null> {
  try {
    return await client.sealStatus();
  } catch (error) {
    if (error instanceof BaoError) return null;
    throw error;
  }
}

/** Makes sure the server answers, starting it (and writing its configuration, the first time) when it does not. */
async function ensureServer(deps: CommandDeps, client: BaoClient): Promise<SealStatus | null> {
  const running = await statusOf(client);
  if (running) return running;
  const { config, terminal } = deps;
  const file = path.join(config.home, 'config.hcl');
  fs.mkdirSync(path.join(config.home, 'data'), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file)) fs.writeFileSync(file, serverConfig(config), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
  const log = path.join(config.home, 'server.log');
  terminal.say(`Starting the secret store (its files are in ${config.home}).`);
  deps.startServer(file, log);
  for (const until = Date.now() + config.startTimeoutMs; Date.now() < until; ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const status = await statusOf(client);
    if (status) return status;
  }
  terminal.say(`The secret store did not start. Read ${log} for the reason.`);
  return null;
}

/** Asks for unlock keys until the store is open. The keys are typed into the bao program, which hides them; this program never sees them. */
async function unlock(deps: CommandDeps, client: BaoClient): Promise<boolean> {
  let status = await client.sealStatus();
  if (!status.sealed) return true;
  if (!deps.terminal.interactive) {
    deps.terminal.say('The secret store is locked. Run this command yourself in your own terminal to type the unlock keys.');
    return false;
  }
  while (status.sealed) {
    deps.terminal.say(`Unlock keys given: ${status.progress} of ${status.t}. Type or paste the next one (it stays hidden).`);
    if ((await deps.bao(['operator', 'unseal', `-address=${deps.config.address}`])) !== 0) {
      deps.terminal.say('That key was not accepted. Run the command again.');
      return false;
    }
    status = await client.sealStatus();
  }
  return true;
}

export async function startStore(deps: CommandDeps): Promise<number> {
  const client = new BaoClient(deps.config, deps.token);
  const status = await ensureServer(deps, client);
  if (!status) return 1;
  if (!status.initialized) {
    deps.terminal.say(STORE_TEXT['not-set-up']);
    return 1;
  }
  if (!(await unlock(deps, client))) return 1;
  deps.terminal.say('The secret store is running and unlocked.');
  if (!deps.token) deps.terminal.say(NEXT_START);
  else if (await client.renew()) deps.terminal.say('The token in BAO_TOKEN works and was renewed.');
  else {
    deps.terminal.say(STORE_TEXT.refused);
    return 1;
  }
  return 0;
}

export async function storeStatus(deps: CommandDeps): Promise<number> {
  let state;
  try {
    state = await new BaoClient(deps.config, deps.token).check();
  } catch (error) {
    if (!(error instanceof BaoError)) throw error;
    state = error.state;
  }
  deps.terminal.say(state === 'no-token' ? 'The secret store is running and unlocked. BAO_TOKEN is not set in this terminal.' : STORE_TEXT[state]);
  return state === 'ready' || state === 'no-token' ? 0 : 1;
}

/** The key-value store, made only when nothing is mounted at its name. Anything else found there is left untouched. */
async function ensureMount(deps: CommandDeps, client: BaoClient, admin: string): Promise<boolean> {
  const { mount } = deps.config;
  const listed = await client.request('GET', 'sys/mounts', undefined, admin);
  const mounts = (listed.body.data ?? {}) as Record<string, { type?: string; options?: { version?: string } | null }>;
  if (listed.status !== 200) return false;
  const found = mounts[`${mount}/`];
  if (found) {
    if (found.type === 'kv' && found.options?.version === '2') return true;
    deps.terminal.say(`Something else is already mounted at "${mount}". It was left untouched. Choose another name with ORKEST_BAO_MOUNT.`);
    return false;
  }
  const made = await client.request('POST', `sys/mounts/${mount}`, { type: 'kv', options: { version: '2' }, description: deps.config.mountDescription }, admin);
  if (made.status >= 300) return false;
  // Only the latest values are kept, so a removed or replaced credential does not stay readable.
  // A store made a moment ago can take a moment to answer under load: ask again a few times before giving up.
  let kept = await client.request('POST', `${mount}/config`, { max_versions: 1 }, admin);
  for (let again = 0; again < deps.config.mountRetries && kept.status >= 300; again++) {
    await new Promise((resolve) => setTimeout(resolve, deps.config.mountRetryMs));
    kept = await client.request('POST', `${mount}/config`, { max_versions: 1 }, admin);
  }
  deps.terminal.say(`Made the key-value store "${mount}".`);
  return kept.status < 300;
}

export async function setupStore(deps: CommandDeps): Promise<number> {
  const { config, terminal } = deps;
  if (!terminal.interactive) {
    terminal.say('Setup shows your unlock keys: run it yourself, in your own terminal.');
    return 1;
  }
  const client = new BaoClient(config, deps.token);
  let status = await ensureServer(deps, client);
  if (!status) return 1;
  if (!status.initialized) {
    terminal.say(`This initialises the store once. It shows ${config.keyShares} unlock keys (any ${config.keyThreshold} unlock it) and a root token, only here and only now.`);
    terminal.say('Have your password manager ready. Without the unlock keys the saved values can never be read again.');
    if ((await terminal.ask('Type yes to continue: ')).trim().toLowerCase() !== 'yes') return 1;
    if ((await deps.bao(['operator', 'init', `-key-shares=${config.keyShares}`, `-key-threshold=${config.keyThreshold}`, `-address=${config.address}`])) !== 0) return 1;
    await terminal.ask('Store the keys and the root token somewhere safe outside this computer folder, then press Enter. ');
    status = await client.sealStatus();
  }
  if (!(await unlock(deps, client))) return 1;
  if (deps.token && (await client.check()) === 'ready') {
    try {
      await client.read(config.sharedName);
      terminal.say('Setup is complete already: the store is unlocked and the token in BAO_TOKEN works. Nothing was changed.');
      return 0;
    } catch (error) {
      if (!(error instanceof BaoError)) throw error;
    }
  }
  const admin = (await terminal.askHidden('Paste the root token (used for this setup only, never saved): ')).trim();
  if (admin === '' || (await client.request('GET', 'auth/token/lookup-self', undefined, admin)).status !== 200) {
    terminal.say('That token was not accepted. Nothing was changed.');
    return 1;
  }
  const failed = (): number => {
    terminal.say('The store refused a setup step. Check that you pasted the root token, then run setup again.');
    return 1;
  };
  if (!(await ensureMount(deps, client, admin))) return failed();
  if ((await client.request('PUT', `sys/policies/acl/${config.policyName}`, { policy: policyText(config) }, admin)).status >= 300) return failed();
  if (deps.token && (await client.check()) === 'ready') {
    terminal.say('Setup is complete: the token in BAO_TOKEN keeps working.');
    return 0;
  }
  const created = await client.request('POST', 'auth/token/create-orphan', { policies: [config.policyName], period: config.tokenPeriod, display_name: config.policyName }, admin);
  const token = (created.body.auth as { client_token?: string } | undefined)?.client_token;
  if (!token) return failed();
  terminal.say(`\nStudio's token, shown once. It reads and writes only "${config.mount}" and stays valid while it is used at least every ${config.tokenPeriod}:\n\n    ${token}\n`);
  terminal.say(`Save it in your password manager. Do not put it in a file of this project.\n${NEXT_START}`);
  return 0;
}

// ---- The real terminal and programs. ----

function realTerminal(): Terminal {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const question = (text: string, hidden: boolean): Promise<string> => new Promise((resolve) => {
    if (!interactive) return resolve('');
    const reader = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    reader.question(text, (answer) => {
      reader.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
    // Nothing typed after the question is shown.
    if (hidden) (reader as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => undefined;
  });
  return { interactive, say: (line) => console.log(line), ask: (text) => question(text, false), askHidden: (text) => question(text, true) };
}

/** What the server and the bao program need to run; nothing else of this terminal's environment, which may hold credentials, goes to them. */
const PROGRAM_ENV = /^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|USERNAME|APPDATA|LOCALAPPDATA|ProgramData|LANG|TERM)$/i;
export const programEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => PROGRAM_ENV.test(name)));

function baoProgram(env: NodeJS.ProcessEnv): string {
  const found = env.ORKEST_BAO_CLI?.trim() || whichProgram('bao', { env });
  if (!found) throw new Error('OpenBao was not found. Install it, or set ORKEST_BAO_CLI to the full path of the bao program.');
  return found;
}

export function realPrograms(env: NodeJS.ProcessEnv): Pick<CommandDeps, 'bao' | 'startServer'> {
  return {
    bao: (args) => new Promise((resolve, reject) => {
      const child = spawn(baoProgram(env), args, { stdio: 'inherit', env: programEnv(env) });
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    }),
    startServer: (configFile, logFile) => {
      const log = fs.openSync(logFile, 'a');
      try {
        spawn(baoProgram(env), ['server', `-config=${configFile}`], { detached: true, stdio: ['ignore', log, log], windowsHide: true, cwd: path.dirname(configFile), env: programEnv(env) }).unref();
      } finally {
        fs.closeSync(log);
      }
    },
  };
}

const COMMANDS = ['setup', 'start', 'status', 'move', 'move-apply'] as const;

export async function main(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const command = COMMANDS.find((c) => c === args[0]);
  if (!command || args.length > 1) {
    console.log(`Use one of: ${COMMANDS.map((c) => `npm run secrets:${c.replace('-', ':')}`).join(', ')}.`);
    return 2;
  }
  try {
    const token = takeBaoToken(env);
    const config = loadBaoConfig(env);
    const deps: CommandDeps = { config, token, terminal: realTerminal(), ...realPrograms(env) };
    if (command === 'setup') return await setupStore(deps);
    if (command === 'start') return await startStore(deps);
    if (command === 'status') return await storeStatus(deps);
    const studio = loadConfig(env);
    return await moveCredentials({
      client: new BaoClient(config, token), terminal: deps.terminal, repoRoot: studio.repoRoot, backupsDir: studio.backupsDir, studioDir: studioFolder(env),
      windows: windowsUserEnvironment(config, env),
    }, command === 'move-apply');
  } catch (error) {
    console.log(error instanceof BaoError ? STORE_TEXT[error.state] : error instanceof Error ? error.message : 'The command failed.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
