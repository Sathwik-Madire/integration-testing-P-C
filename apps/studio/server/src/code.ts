import fs from 'node:fs';
import path from 'node:path';
import type { CodeFile, CodeNode, CodeTree } from '../../shared/types.js';
import { HttpError } from './errors.js';
import { createIgnore } from './ignore.js';
import { realPathBelow } from './safe-path.js';
import { isRealSkillsPath, isSkillsPath } from './skills-hidden.js';

const MAX_ENTRIES = 3000;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const SNIFF_BYTES = 8 * 1024;

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const BINARY_EXTENSIONS = new Set([
  '.jar', '.war', '.class', '.zip', '.gz', '.tgz', '.tar', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.pdf', '.ico', '.bmp', '.tif', '.tiff',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.bin', '.db', '.sqlite', '.mp3', '.mp4', '.mov', '.avi', '.wav', '.lock',
]);
const LANGUAGES: Record<string, string> = {
  '.java': 'java', '.kt': 'kt', '.xml': 'xml', '.bpmn': 'xml', '.dmn': 'xml', '.svg': 'xml', '.form': 'json', '.json': 'json',
  '.yaml': 'yaml', '.yml': 'yaml', '.properties': 'properties', '.md': 'md', '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.jsx': 'jsx',
  '.css': 'css', '.html': 'html', '.py': 'py', '.sql': 'sql', '.sh': 'sh', '.bat': 'bat', '.gradle': 'gradle', '.toml': 'toml',
};

const languageOf = (file: string) => LANGUAGES[path.extname(file).toLowerCase()] ?? 'text';

/** The generated project folder as a tree: folders first, then names. Links are never followed and counted entries stop at `limit`. */
export function listCodeTree(projectDir: string, name: string, limit = MAX_ENTRIES): CodeTree {
  let count = 0;
  let truncated = false;
  // What is left out (dependencies, build output, secrets, the project's own .gitignore) is decided in ignore.ts.
  const ignore = createIgnore(projectDir);
  const walk = (dir: string, rel: string): CodeNode[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const visible = entries
      .filter((e) => !e.isSymbolicLink() && (e.isDirectory() || e.isFile()) && !ignore.ignores(rel === '' ? e.name : `${rel}/${e.name}`, e.isDirectory()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name));
    const nodes: CodeNode[] = [];
    for (const e of visible) {
      if (count >= limit) {
        truncated = true;
        break;
      }
      count += 1;
      const entryRel = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        nodes.push({ name: e.name, path: entryRel, type: 'dir', children: walk(path.join(dir, e.name), entryRel) });
      } else {
        let size = 0;
        try {
          size = fs.statSync(path.join(dir, e.name)).size;
        } catch {
          // A file that vanished mid-walk is listed with no size.
        }
        nodes.push({ name: e.name, path: entryRel, type: 'file', size });
      }
    }
    return nodes;
  };
  const children = walk(projectDir, '');
  return { name, path: '', type: 'dir', children, truncated };
}

const notAvailable = () => new HttpError('That file is not available.', 404);

/** Resolves a requested relative path to a real file inside the project folder, or throws a plain 404. */
function resolveCodeFile(projectDir: string, requested: string): { rel: string; real: string } {
  const rel = path.posix.normalize(requested.replace(/\\/g, '/'));
  const segments = rel.split('/');
  const ignore = createIgnore(projectDir);
  if (
    requested === '' || requested.includes('\0') || isSkillsPath(requested) || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) ||
    segments.includes('..') || segments.some((_, i) => ignore.ignores(segments.slice(0, i + 1).join('/'), i < segments.length - 1))
  ) {
    throw notAvailable();
  }
  try {
    const real = realPathBelow(projectDir, path.resolve(projectDir, rel));
    if (!fs.statSync(real).isFile() || isRealSkillsPath(path.relative(fs.realpathSync(projectDir), real))) throw new Error('not a file');
    return { rel, real };
  } catch {
    throw notAvailable();
  }
}

/** One file for the build view's editor: text, a small picture, or only a size when it cannot be shown. */
export function readCodeFile(projectDir: string, requested: string): CodeFile {
  const { rel, real } = resolveCodeFile(projectDir, requested);
  const ext = path.extname(rel).toLowerCase();
  const size = fs.statSync(real).size;
  const base = { path: rel, language: languageOf(rel), size };
  const imageType = IMAGE_TYPES[ext];
  if (imageType) {
    return size > MAX_IMAGE_BYTES
      ? { ...base, kind: 'toolarge' }
      : { ...base, kind: 'image', dataUrl: `data:${imageType};base64,${fs.readFileSync(real).toString('base64')}` };
  }
  if (BINARY_EXTENSIONS.has(ext)) return { ...base, kind: 'binary' };
  if (size > MAX_TEXT_BYTES) return { ...base, kind: 'toolarge' };
  const bytes = fs.readFileSync(real);
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return { ...base, kind: 'binary' };
  return { ...base, kind: 'text', content: bytes.toString('utf-8') };
}
