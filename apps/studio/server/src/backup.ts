import fs from 'node:fs';
import path from 'node:path';
import type { StudioConfig } from './config.js';
import type { ProjectStore } from './projects.js';

/** What a deleted project keeps: its approvals and version history, requirements graph and bindings, and documents. Generated code is not kept. */
const KEPT_FROM_PROJECT = ['.agents', 'requirements', 'docs'];

const NOTE_FILE = 'README.txt';

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** Links are never followed or copied, so a backup cannot pull in files from outside the project. */
const skipLinks = (source: string): boolean => !fs.lstatSync(source).isSymbolicLink();

/** Deletes a project's generated folder and its Studio record for good, with no backup. */
export function deleteProjectPermanently(store: ProjectStore, slug: string): void {
  const record = store.brdPath(slug);
  const generated = store.projectPath(slug);
  fs.rmSync(generated, { recursive: true, force: true });
  fs.rmSync(record, { recursive: true, force: true });
}

/**
 * Deletes a project's generated folder and its Studio record, after keeping its metadata in
 * `<backupsDir>/<slug>-<time>/`. Nothing is removed until the whole backup has been written; a failure
 * leaves the project exactly as it was. Returns the backup folder.
 */
export function archiveProject(cfg: StudioConfig, store: ProjectStore, slug: string, now = new Date(), agentName = 'your coding agent'): string {
  const record = store.brdPath(slug);
  const generated = store.projectPath(slug);
  const target = path.join(cfg.backupsDir, `${slug}-${stamp(now)}`);

  try {
    fs.mkdirSync(path.join(target, 'project'), { recursive: true });
    fs.cpSync(record, path.join(target, 'studio'), { recursive: true, filter: skipLinks });
    for (const name of KEPT_FROM_PROJECT) {
      const from = path.join(generated, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(target, 'project', name), { recursive: true, filter: skipLinks });
    }
    fs.writeFileSync(
      path.join(target, NOTE_FILE),
      [
        `Backup of the project "${store.get(slug).name}" (${slug}), made when it was deleted from Studio.`,
        '',
        `studio/   the uploaded requirements, the project record and the chat history  (was ${path.relative(cfg.repoRoot, record)})`,
        `project/  approvals, requirements graph and bindings, and documents  (was ${path.relative(cfg.repoRoot, generated)})`,
        '',
        `To bring the project back, ask ${agentName} to restore this backup: it copies the two folders back to where they were.`,
        '',
      ].join('\n'),
    );
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }

  fs.rmSync(generated, { recursive: true, force: true });
  fs.rmSync(record, { recursive: true, force: true });
  return target;
}
