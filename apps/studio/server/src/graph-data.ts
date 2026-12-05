import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from './config.js';
import { HttpError } from './errors.js';
import { migrationDir } from './migration-report.js';
import type { MigrationGraph, MigrationGraphNode } from '../../shared/types.js';

/** The most a graph file may weigh before Studio refuses to send it to the page. */
export const GRAPH_MAX_BYTES = 8 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The most a Pega graph file may weigh to be read at all: a real export's graph holds one row per record and is several megabytes, but only a slim copy is sent on. */
export const PEGA_GRAPH_READ_MAX_BYTES = 64 * 1024 * 1024;

/** The lists with one row per export record: the graph page never shows them, so they stay on the server. */
const PER_RECORD_LISTS = ['record_catalog', 'instance_inventory'] as const;

function readJson(file: string, notFound: string, unreadable: string, maxBytes: number = GRAPH_MAX_BYTES): unknown {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    throw new HttpError(notFound, 404);
  }
  if (size > maxBytes) throw new HttpError('This graph is too large to show here.', 413);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    throw new HttpError(unreadable, 422);
  }
}

/** The file name only: the page never learns where on the computer a source document was. */
const baseName = (value: unknown): string => String(value ?? '').split(/[/\\]/).pop() ?? '';

/**
 * The requirements graph of a project, for the graph page: the nodes and the connections between them, and the names of the source documents.
 * Read from the project's own graph file (never a path from the client); anything that is not an object with an id and a type is left out.
 */
export function readRequirementsGraph(projectDir: string, slug: string): { meta: { projectName: string; sources: { id: string; name: string }[] }; nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] } {
  const raw = readJson(path.join(projectDir, LAYOUT.requirements, `${slug}-req-graph.json`), 'The requirements graph is not ready yet.', 'The requirements graph could not be read.');
  if (!isObject(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) throw new HttpError('The requirements graph could not be read.', 422);
  const nodes = raw.nodes.filter((n): n is Record<string, unknown> => isObject(n) && typeof n.id === 'string' && typeof n.type === 'string');
  const edges = raw.edges.filter((e): e is Record<string, unknown> => isObject(e) && typeof e.from === 'string' && typeof e.to === 'string');
  const meta = isObject(raw.meta) ? raw.meta : {};
  const sources = (Array.isArray(meta.sources) ? meta.sources : []).filter(isObject).map((s) => ({ id: String(s.id ?? ''), name: baseName(s.file) })).filter((s) => s.id !== '');
  return { meta: { projectName: String(meta.projectName ?? ''), sources }, nodes, edges };
}

/** The Pega application graph handed over with a project (BRD/<slug>/pega-graph.json), or a 404 for a project that has none. */
export function readHandedOverPegaGraph(brdDir: string): { workflows: unknown[] } & Record<string, unknown> {
  const raw = readJson(path.join(brdDir, 'pega-graph.json'), 'This project has no Pega graph.', 'The Pega graph could not be read.', PEGA_GRAPH_READ_MAX_BYTES);
  if (!isObject(raw) || !Array.isArray(raw.workflows)) throw new HttpError('The Pega graph could not be read.', 422);
  const slim: Record<string, unknown> = { ...raw };
  for (const key of PER_RECORD_LISTS) delete slim[key];
  return slim as { workflows: unknown[] } & Record<string, unknown>;
}

const GATEWAY = /gateway$/i;
const lastPart = (fqcn: string): string => fqcn.split('.').pop() ?? fqcn;

/**
 * The graph of a Camunda 7 project being migrated, for the Graph tab of the Assessment: each process with its steps in flow order, the code and
 * topics that run them, the forms and the errors, read from the inventory the migration wrote (`migration/<slug>-c7-inventory.json`).
 * Only what a person needs to see the shape of the project is kept: expressions, build files and configuration stay out, and no file path is sent.
 */
export function readMigrationGraph(projectDir: string, slug: string): MigrationGraph {
  const raw = readJson(path.join(migrationDir(projectDir), `${slug}-c7-inventory.json`), 'The Camunda 7 project has not been read yet.', 'The Camunda 7 inventory could not be read.');
  if (!isObject(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) throw new HttpError('The Camunda 7 inventory could not be read.', 422);
  const nodes: MigrationGraphNode[] = [];
  for (const n of raw.nodes) {
    if (!isObject(n) || typeof n.id !== 'string') continue;
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    switch (n.type) {
      case 'process': nodes.push({ id: n.id, kind: 'process', label: str(n.name) || str(n.processId) || n.id, process: str(n.processId) || null }); break;
      case 'element': {
        const t = str(n.bpmnType);
        const kind = /^startEvent$/i.test(t) ? 'start' : /^endEvent$/i.test(t) ? 'end' : GATEWAY.test(t) ? 'decision' : /^user/i.test(t) || /^manual/i.test(t) ? 'person' : 'task';
        nodes.push({ id: n.id, kind, label: str(n.name) || str(n.elementId) || n.id, process: str(n.processId) || null });
        break;
      }
      case 'externalTopic': nodes.push({ id: n.id, kind: 'code', label: `Topic ${str(n.topic)}`, process: null }); break;
      case 'javaClass': if (Array.isArray(n.roles) && n.roles.length > 0) nodes.push({ id: n.id, kind: 'code', label: lastPart(str(n.fqcn) || n.id), process: null }); break;
      case 'form': nodes.push({ id: n.id, kind: 'form', label: `Form ${str(n.formRef) || str(n.formKey) || '(built into the process)'}`, process: null }); break;
      case 'error': nodes.push({ id: n.id, kind: 'error', label: `Error ${str(n.errorCode) || str(n.name) || n.id}`, process: null }); break;
      default: break;
    }
  }
  const known = new Set(nodes.map((n) => n.id));
  const wanted = new Set(['next', 'implemented-by', 'uses-form', 'throws', 'catches']);
  const edges = raw.edges
    .filter((e): e is Record<string, unknown> => isObject(e) && typeof e.from === 'string' && typeof e.to === 'string' && typeof e.rel === 'string' && wanted.has(e.rel))
    .filter((e) => known.has(e.from as string) && known.has(e.to as string))
    .map((e) => ({ from: e.from as string, to: e.to as string, rel: e.rel as string }));
  return { nodes, edges };
}
