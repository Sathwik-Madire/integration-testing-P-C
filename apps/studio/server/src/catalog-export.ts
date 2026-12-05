import fs from 'node:fs';
import path from 'node:path';
import { readmeFor } from './camunda-hub.js';
import { HttpError } from './errors.js';
import { ZipWriter } from './zip.js';

/**
 * The ZIP a person takes to GitHub: the templates in the layout Camunda's catalog sync reads (templates/<id>/<id>.json + README.md), the two
 * workflow files that check and publish them, and GUIDE.md that explains the setup. It holds no credential and Studio sends it nowhere:
 * the person downloads it and sets GitHub up by hand.
 */
const ASSETS = path.resolve(import.meta.dirname, '..', 'assets', 'catalog-export');

const asset = (name: string): string => {
  try {
    // Plain line endings whatever the system that checked the file out wrote: a script with a carriage return does not run on GitHub's Linux machines.
    return fs.readFileSync(path.join(ASSETS, name), 'utf-8').replace(/\r\n/g, '\n');
  } catch {
    throw new HttpError('Studio is missing a file it needs for the export. Reinstall or update Studio.', 500);
  }
};

export interface CatalogExport {
  filename: string;
  zip: Buffer;
}

/** One template as it is to be exported: stored in Studio, or as it stands in the editor. The id has been checked (letters, digits, dot, dash, underscore). */
export interface ExportItem {
  id: string;
  template: Record<string, unknown>;
  readme: string;
  category: string | null;
  tags: string[];
}

/** The ZIP for one template. */
export async function buildCatalogExport(item: ExportItem): Promise<CatalogExport> {
  const { id } = item;
  const entries: { name: string; data: string }[] = [
    { name: 'GUIDE.md', data: asset('GUIDE.md') },
    { name: `templates/${id}/${id}.json`, data: JSON.stringify(item.template, null, 2) + '\n' },
    { name: `templates/${id}/README.md`, data: readmeFor({ id, template: item.template, readme: item.readme, category: item.category, tags: item.tags }) },
  ];
  entries.push(
    { name: '.github/workflows/sync-catalog.yml', data: asset('sync-catalog.yml') },
    { name: '.github/workflows/check-versions.yml', data: asset('check-versions.yml') },
  );
  // Every name is built here from a template id (checked by the library) or is fixed text, so none can leave the folder it is unpacked into.
  const chunks: Buffer[] = [];
  const zip = new ZipWriter((chunk) => void chunks.push(chunk));
  const now = new Date();
  for (const entry of entries) await zip.add(entry.name, Buffer.from(entry.data, 'utf-8'), now);
  await zip.finish();
  return { filename: `${id}-catalog.zip`, zip: Buffer.concat(chunks) };
}
