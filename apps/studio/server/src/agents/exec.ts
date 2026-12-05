import fs from 'node:fs';
import path from 'node:path';

/**
 * How Studio starts a coding agent's program on any system (see docs/portability.md for the sources).
 *
 * Since Node's fix for CVE-2024-27980, spawn() of a Windows `.cmd` or `.bat` file without a shell fails with EINVAL.
 * So on Windows a shim is first unwrapped to the real program it launches; when that is not possible the shim is run
 * through `cmd.exe /d /s /c` with every argument quoted for cmd.exe. Never `shell: true` with user text.
 */
export type Resolved =
  | { kind: 'direct'; file: string; args: string[] }
  | { kind: 'cmd'; shim: string; /** True for an npm shim, which hands its arguments on and so needs them escaped twice. */ nodeShim: boolean }
  | { kind: 'unusable'; why: 'script' };

export interface ResolveOptions {
  platform?: NodeJS.Platform;
  /** The node used to run a shim's JavaScript target; Studio's own node by default. */
  execPath?: string;
}

export type SpawnSpec = { file: string; args: string[]; verbatim: boolean } | { problem: string };

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * A path typed or pasted by a person: quotes and spaces trimmed. When several lines were pasted (`where.exe` prints
 * one per match) the first line that is a real file wins, else the first non-empty line, so the error names something.
 */
export function cleanPastedPath(value: string, exists: (file: string) => boolean = isFile): string | null {
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(["'])(.*)\1$/, '$2').trim())
    .filter((line) => line !== '');
  if (lines.length === 0) return null;
  return lines.find((line) => exists(line)) ?? lines[0];
}

/** `"%dp0%\relative\path"` followed by nothing but `%*`: how npm's cmd-shim ends when it only forwards the arguments. */
const FORWARDING_TAIL = /"%dp0%\\([^"\r\n]+)"\s*%\*\s*$/i;

function unwrapShim(shim: string, options: ResolveOptions): Resolved {
  let text = '';
  try {
    text = fs.readFileSync(shim, 'utf-8');
  } catch {
    // Unreadable: cmd.exe will say why when it runs.
  }
  const nodeShim = text.includes('%dp0%');
  const tail = FORWARDING_TAIL.exec(text.trimEnd());
  if (tail) {
    const target = path.join(path.dirname(shim), ...tail[1].split('\\'));
    if (isFile(target)) {
      const ext = path.extname(target).toLowerCase();
      if (ext === '.exe' || ext === '.com') return { kind: 'direct', file: target, args: [] };
      if (['.js', '.cjs', '.mjs'].includes(ext)) return { kind: 'direct', file: options.execPath ?? process.execPath, args: [target] };
    }
  }
  return { kind: 'cmd', shim, nodeShim };
}

/** What kind of start a file needs on this system. Pure apart from reading the file system. */
export function resolveProgram(file: string, { platform = process.platform, ...options }: ResolveOptions = {}): Resolved {
  if (platform !== 'win32') return { kind: 'direct', file, args: [] };
  const ext = path.extname(file).toLowerCase();
  if (ext === '.exe' || ext === '.com') return { kind: 'direct', file, args: [] };
  if (ext === '.cmd' || ext === '.bat') return unwrapShim(file, options);
  // npm also writes an extensionless shell script and a .ps1 next to its .cmd; neither can be started by Windows.
  const base = ext === '' || ext === '.ps1' ? file.slice(0, file.length - ext.length) : null;
  if (base !== null && isFile(`${base}.cmd`)) return unwrapShim(`${base}.cmd`, options);
  return { kind: 'unusable', why: 'script' };
}

const CMD_META = /([()%!^"<>&|;, ])/g;

/** One argument for a cmd.exe command line (the algorithm of qntm.org/cmd, as cross-spawn applies it). */
export function quoteForCmd(arg: string, twice: boolean): string {
  let out = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1');
  out = `"${out}"`.replace(CMD_META, '^$1');
  return twice ? out.replace(CMD_META, '^$1') : out;
}

const escapeCommand = (file: string): string => file.replace(CMD_META, '^$1');

const SCRIPT_TEXT = 'Windows cannot run this kind of file directly. Choose the program that ends in .exe, or the .cmd file next to it.';
const LINE_BREAK_TEXT = 'This program is a Windows .cmd launcher, which cannot be given a message with line breaks. Choose the program that ends in .exe instead (Detect lists it when it exists).';

/** The file and arguments to give spawn() for a resolved program, with the arguments it should receive. */
export function spawnSpec(resolved: Resolved, args: string[], env: NodeJS.ProcessEnv = process.env): SpawnSpec {
  if (resolved.kind === 'unusable') return { problem: SCRIPT_TEXT };
  if (resolved.kind === 'direct') return { file: resolved.file, args: [...resolved.args, ...args], verbatim: false };
  // cmd.exe ends its command line at the first line break, so such an argument would arrive cut short.
  if (args.some((arg) => /[\r\n\0]/.test(arg))) return { problem: LINE_BREAK_TEXT };
  const line = [escapeCommand(resolved.shim), ...args.map((arg) => quoteForCmd(arg, resolved.nodeShim))].join(' ');
  return { file: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** A plain sentence for a spawn error code. It never repeats the path or any output. */
export function startProblem(code: string | undefined, file: string, platform: NodeJS.Platform = process.platform): string {
  const ext = path.extname(file).toLowerCase();
  switch (code) {
    case 'EINVAL':
      return ext === '.cmd' || ext === '.bat' || platform === 'win32'
        ? 'Windows would not start that file directly: it is a script, not a program. Choose the program that ends in .exe, or the .cmd file next to it.'
        : 'That file could not be started: it is not a program this computer can run.';
    case 'ENOENT':
      return 'That program was not found. Check the path, or use Detect.';
    case 'EACCES':
    case 'EPERM':
      return platform === 'win32'
        ? 'Windows blocked this program from starting. Security software or a company policy may be blocking it; ask your IT team, or try the program from your own user folder.'
        : 'This computer does not allow that file to run. Make it runnable with chmod +x (in a terminal), or choose the right file.';
    case 'ETIMEDOUT':
      return 'The program did not answer in time. The first start can be slow; try again.';
    case 'ENAMETOOLONG':
    case 'E2BIG':
      return 'The command line was too long for the operating system to start the program.';
    default:
      return 'That program could not be started. Check that it is the right file, then try again.';
  }
}

export const SCRIPT_PROBLEM = SCRIPT_TEXT;

/**
 * The first file on the PATH that runs as `name` (a bare command such as git or mvn), honouring PATHEXT on Windows;
 * a name that already has a folder in it is returned as it is when it exists. Null when nothing matches.
 */
export function whichProgram(name: string, { env = process.env, platform = process.platform }: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): string | null {
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter((e) => ['.exe', '.com', '.cmd', '.bat'].includes(e))] : [''];
  const usable = (file: string): boolean => {
    try {
      if (!fs.statSync(file).isFile()) return false;
      if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
      return platform !== 'win32' || ['.exe', '.com', '.cmd', '.bat'].includes(path.extname(file).toLowerCase());
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name)) return exts.map((e) => name + e).find(usable) ?? null;
  for (const folder of (env.PATH ?? env.Path ?? '').split(path.delimiter).map((f) => f.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)) {
    for (const ext of exts) {
      const file = path.join(folder, name + ext);
      if (usable(file)) return file;
    }
  }
  return null;
}
