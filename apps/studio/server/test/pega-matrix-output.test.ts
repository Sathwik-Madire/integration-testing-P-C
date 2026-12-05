import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listOutputs } from '../src/artifacts.js';
import { PEGA_MATRIX_DOC_SUFFIX, PEGA_MATRIX_TITLE } from '../../shared/pega-rows.js';
import type { ProjectStore } from '../src/projects.js';

// A project folder written by hand: no client data, only the files that decide what the outputs list shows.
const SLUG = 'synthetic-loan';
let root: string;
const store = { projectPath: () => path.join(root, SLUG) } as unknown as ProjectStore;

function write(rel: string, text = 'x') {
  const file = path.join(root, SLUG, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-matrix-'));
  write('resources/loan.bpmn', '<bpmn/>');
  write(`docs/${SLUG}${PEGA_MATRIX_DOC_SUFFIX}`, '# Matrix');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the mapping matrix as an output', () => {
  it('belongs to the process design stage of a Pega to Camunda 8 project, unversioned, and is listed once', () => {
    const matrix = listOutputs(store, SLUG, 'pega-camunda8').filter((o) => o.path.endsWith(PEGA_MATRIX_DOC_SUFFIX));
    expect(matrix).toHaveLength(1);
    expect(matrix[0]).toMatchObject({ kind: 'document', stageId: 'bpmn', version: null, title: PEGA_MATRIX_TITLE });
  });

  it('comes after the diagram, so the stage still opens on the diagram', () => {
    const outputs = listOutputs(store, SLUG, 'pega-camunda8').filter((o) => o.stageId === 'bpmn');
    expect(outputs.map((o) => o.kind)).toEqual(['diagram', 'document']);
  });

  it('is not a stage output of a plain Camunda 8 project', () => {
    const matrix = listOutputs(store, SLUG, 'camunda').filter((o) => o.path.endsWith(PEGA_MATRIX_DOC_SUFFIX));
    expect(matrix.every((o) => o.stageId !== 'bpmn' && o.title !== PEGA_MATRIX_TITLE)).toBe(true);
  });

  it('is not added for Pega to Camunda 7, whose mapping stage owns its matrix', () => {
    const matrix = listOutputs(store, SLUG, 'pega-camunda7').filter((o) => o.path.endsWith(PEGA_MATRIX_DOC_SUFFIX));
    expect(matrix.every((o) => o.stageId !== 'bpmn' && o.title !== PEGA_MATRIX_TITLE)).toBe(true);
  });
});
