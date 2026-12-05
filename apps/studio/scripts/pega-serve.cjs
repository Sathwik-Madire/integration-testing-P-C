// Starts the Pega to Camunda service on the port named in the repository's .env (PEGA_SERVICE_PORT) or, when that is not set,
// in configuration/ports.json, so no port is written in a script. Run it with `npm run pega:serve`.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// The service starts from an allow-list, never from the whole environment: a credential in the repository .env, a terminal or the operating system's
// settings must not reach it. Names are compared in upper case, so it works the same on Windows (case-insensitive names), Linux and macOS.
const ALLOWED_NAMES = new Set([
  // Finding programs and the user's folders.
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMSPEC', 'OS', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  // Temporary files, locale, time zone, terminal.
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR',
  // Python and uv.
  'VIRTUAL_ENV', 'UV_PYTHON', 'UV_CACHE_DIR', 'UV_PROJECT_ENVIRONMENT', 'UV_LINK_MODE', 'UV_PYTHON_INSTALL_DIR', 'UV_NO_PROGRESS',
]);
const ALLOWED_PREFIXES = ['LC_', 'XDG_', 'PYTHON', 'PEGA_', 'ORKEST_'];
// The same idea as server/src/lean-env.ts: a name that looks like a credential, or a value that is an address with a login in it, is never passed on.
const CREDENTIAL_NAME = /(^|_)(KEY|KEYS|TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|AUTH|BAO|VAULT|PRIVKEY|APIKEY)(_|$)/i;
const URL_WITH_LOGIN = /:\/\/[^/\s:@]+:[^/\s@]+@/;

/** The environment the service starts with: allow-listed, credential-free names of `env`. Pure. */
function buildServiceEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    const allowed = ALLOWED_NAMES.has(upper) || ALLOWED_PREFIXES.some((p) => upper.startsWith(p));
    if (!allowed || CREDENTIAL_NAME.test(name) || URL_WITH_LOGIN.test(value)) continue;
    out[name] = value;
  }
  return out;
}

// The service takes no key. It listens on 127.0.0.1 only.
async function serve() {
  const root = path.resolve(__dirname, '..', '..', '..');
  let port = process.env.PEGA_SERVICE_PORT;
  if (!port) {
    try {
      port = String(JSON.parse(fs.readFileSync(path.join(root, 'configuration', 'ports.json'), 'utf-8')).pegaService);
    } catch {
      port = '';
    }
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    console.error('No valid port for the Pega service: set PEGA_SERVICE_PORT in the repository .env, or fix "pegaService" in configuration/ports.json.');
    process.exit(1);
  }
  const service = path.join(root, 'services', 'pega-to-camunda');
  // On Windows the command runs through a shell (uv may be a .cmd shim), which splits an unquoted path at a space: quote every argument there.
  const windows = process.platform === 'win32';
  const quote = (a) => (windows && /[\s&()^%!]/.test(a) ? `"${a}"` : a);
  const args = ['run', '--project', service, 'uvicorn', '--app-dir', service, 'api:app', '--host', '127.0.0.1', '--port', port].map(quote);

  const env = buildServiceEnv(process.env);
  const child = spawn('uv', args, { stdio: 'inherit', shell: windows, env });
  child.on('exit', (code) => process.exit(code ?? 1));
}

module.exports = { buildServiceEnv };
if (require.main === module) serve();
