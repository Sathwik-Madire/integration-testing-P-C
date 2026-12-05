import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import type { CodeNode } from '../../shared/types.js';
import { listCodeTree } from './code.js';
import { HttpError } from './errors.js';
import { isBelow } from './safe-path.js';
import { ZipWriter } from './zip.js';

export interface ZipLimits {
  /** Total size of the files before compression. */
  bytes: number;
  entries: number;
}
export const DEFAULT_ZIP_LIMITS: ZipLimits = { bytes: 200 * 1024 * 1024, entries: 3000 };

const readable = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(0)} MB` : `${(bytes / 1024).toFixed(1)} KB`);

function filesOf(nodes: CodeNode[]): CodeNode[] {
  return nodes.flatMap((n) => (n.type === 'file' ? [n] : filesOf(n.children ?? [])));
}

/**
 * Streams the project's files as a ZIP: exactly the files the code tree lists, so the tree's rules for
 * dependencies, build output, secrets and links hold here too. A file that disappears or turns into a link
 * while the archive is being written is left out. `only` keeps just the files under those top-level folders
 * (a migration's download is its migrated code, not the Camunda 7 copy).
 */
export async function sendCodeZip(res: Response, projectDir: string, slug: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS, only?: string[]): Promise<void> {
  const tree = listCodeTree(projectDir, slug, limits.entries);
  if (tree.truncated) {
    throw new HttpError(`This project has more than ${limits.entries} files, so the build output is too large to download here. Copy it from the project folder instead.`, 413);
  }
  const own = `${slug}-code.zip`;
  const files = filesOf(tree.children ?? []).filter((f) => f.path !== own && (!only || only.some((dir) => f.path.startsWith(`${dir}/`))));
  const total = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
  if (total > limits.bytes) {
    throw new HttpError(`The build output is too large to download here (${readable(total)} against a limit of ${readable(limits.bytes)}). Copy it from the project folder instead.`, 413);
  }

  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-code.zip"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  const zip = new ZipWriter((chunk) => new Promise<void>((resolve) => {
    if (res.write(chunk)) resolve();
    else {
      const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
      res.once('drain', done);
      res.once('close', done);
    }
  }));
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(projectDir);
  } catch {
    realRoot = projectDir;
  }
  try {
    for (const file of files) {
      if (res.destroyed) return;
      const absolute = path.join(projectDir, ...file.path.split('/'));
      let data: Buffer;
      let mtime: Date;
      try {
        const info = fs.lstatSync(absolute);
        if (!info.isFile() || !isBelow(fs.realpathSync(absolute), realRoot)) continue;
        data = fs.readFileSync(absolute);
        mtime = info.mtime;
      } catch {
        continue;
      }
      if (zip.uncompressed + data.length > limits.bytes) return void res.destroy();
      await zip.add(`${slug}/${file.path}`, data, mtime);
    }
    await zip.finish();
    res.end();
  } catch {
    res.destroy();
  }
}
