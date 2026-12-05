'use strict';
/**
 * Shared safety helpers for the local viewer generators and servers
 * (.claude/skills/view-process/scripts/viewer, .claude/skills/kogito-e2e-pipeline/scripts/viewer, .claude/skills/temporal-e2e-pipeline/scripts/req-graph-viewer, .claude/skills/migrate-pipeline/scripts/viewer).
 * No shell is ever used: the browser is started with an argument array.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** True for a canonical kebab-case project slug. */
function isSafeSlug(slug) {
  return typeof slug === 'string' && slug.length > 0 && slug.length <= 120 && SLUG_RE.test(slug);
}

/** Escape a value for HTML text and quoted attribute contexts. */
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** JSON text that is safe inside a <script> element (also valid JS). */
function toScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Restrictive Content-Security-Policy meta tag for a self-contained page (inline script and style only, no network). */
const SELF_CONTAINED_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
function cspMeta(policy) {
  return `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy || SELF_CONTAINED_CSP)}">`;
}

/**
 * Reject a path-like value that could escape a folder or hit a Windows special name.
 * Throws on NUL/control characters, drive letters, absolute paths, `..` segments, trailing dot/space segments.
 */
function assertSafeRelative(rel) {
  if (typeof rel !== 'string' || rel === '') throw new Error('Empty path');
  if (/[\u0000-\u001f]/.test(rel)) throw new Error('Control character in path');
  if (/^[a-zA-Z]:/.test(rel) || /^[\\/]/.test(rel) || path.isAbsolute(rel)) throw new Error('Absolute path or drive letter not allowed');
  for (const seg of rel.split(/[\\/]+/)) {
    if (seg === '..') throw new Error('Parent segment not allowed');
    if (seg !== '.' && /[. ]$/.test(seg)) throw new Error('Trailing dot or space in path segment');
    if (/[<>:"|?*]/.test(seg)) throw new Error('Illegal character in path segment');
  }
}

function realpathOfDeepestExisting(p) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) throw e;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `target` is `base` or below it, comparing real paths (symlinks and junctions resolved). */
function isInside(base, target) {
  const b = realpathOfDeepestExisting(base);
  const t = realpathOfDeepestExisting(target);
  const rel = path.relative(b, t);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve `candidate` (absolute or relative to cwd) and require it to stay inside `base`. Returns the resolved path. */
function resolveInside(base, candidate) {
  if (typeof candidate !== 'string' || candidate === '' || /[\u0000-\u001f]/.test(candidate)) throw new Error('Invalid output path');
  const resolved = path.resolve(candidate);
  // Windows trailing dot/space is stripped by the OS and would alias another name.
  for (const seg of resolved.split(/[\\/]+/).slice(1)) {
    if (seg !== '' && /[. ]$/.test(seg)) throw new Error('Trailing dot or space in path segment');
  }
  if (!isInside(base, resolved)) throw new Error('Output path is outside ' + base);
  return resolved;
}

/** Folder generated projects live in (PROJECTS_DIR overrides, as for the other tools). */
function projectsDir(repoRoot) {
  const named = JSON.parse(fs.readFileSync(path.join(repoRoot, 'configuration', 'paths.json'), 'utf8')).projectsDir; 
  return path.resolve(process.env.PROJECTS_DIR || path.join(repoRoot, named));
}

/** Only http(s) URLs on 127.0.0.1 / localhost / [::1] without credentials may be opened. */
function isLoopbackUrl(url) {
  if (typeof url !== 'string' || /[\u0000-\u0020"'<>\\`^{}|&;$]/.test(url)) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
}

/** Local file the viewer generated: an existing, absolute .html file with no control characters. */
function isOpenableHtmlFile(p) {
  if (typeof p !== 'string' || /[\u0000-\u001f]/.test(p) || !path.isAbsolute(p)) return false;
  if (path.extname(p).toLowerCase() !== '.html') return false;
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** The command and argument array used to open `target`; no shell is involved. */
function openerCommand(target, platform) {
  platform = platform || process.platform;
  if (platform === 'win32') return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] };
  if (platform === 'darwin') return { file: 'open', args: [target] };
  return { file: 'xdg-open', args: [target] };
}

/**
 * Open a loopback URL, or a generated .html file, in the default browser.
 * Returns true when a child was started; false when the target is refused. Never throws.
 */
function openInBrowser(target, spawnImpl) {
  if (!isLoopbackUrl(target) && !isOpenableHtmlFile(target)) return false;
  const { file, args } = openerCommand(target);
  try {
    const child = (spawnImpl || spawn)(file, args, { shell: false, stdio: 'ignore', windowsHide: true, detached: true });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch { return false; }
}

/** DNS-rebinding defence: the Host header must be loopback with the server's own port. */
function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string') return false;
  const h = hostHeader.toLowerCase();
  return ['127.0.0.1', 'localhost', '[::1]'].some((n) => h === `${n}:${port}`);
}

module.exports = {
  SLUG_RE, SELF_CONTAINED_CSP, isSafeSlug, escapeHtml, toScriptJson, cspMeta,
  assertSafeRelative, isInside, resolveInside, projectsDir,
  isLoopbackUrl, isOpenableHtmlFile, openerCommand, openInBrowser, isAllowedHost,
};
