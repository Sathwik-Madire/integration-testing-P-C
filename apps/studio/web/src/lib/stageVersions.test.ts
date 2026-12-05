import { describe, expect, it } from 'vitest';
import type { OutputItem } from '../../../shared/types';
import { stageVersionOptions } from './stageVersions';

const doc = (stageId: string, version: number | null, path: string, extra: Partial<OutputItem> = {}): OutputItem => ({
  id: path, kind: 'document', title: 'Mapping', stageId, path, version, ...extra,
});

describe('stageVersionOptions', () => {
  it('gives one option when two files carry the same version, the recorded one', () => {
    const outputs = [
      doc('mapping', 1, 'docs/p-pega-mapping-v1.md'),
      doc('mapping', 1, 'docs/p-mapping-v1.md', { recorded: true }),
    ];
    expect(stageVersionOptions(outputs, 'mapping')).toEqual([{ version: 1, path: 'docs/p-mapping-v1.md' }]);
  });

  it('prefers the first file when none is recorded', () => {
    const outputs = [doc('mapping', 1, 'docs/a-mapping-v1.md'), doc('mapping', 1, 'docs/b-mapping-v1.md')];
    expect(stageVersionOptions(outputs, 'mapping')).toEqual([{ version: 1, path: 'docs/a-mapping-v1.md' }]);
  });

  it('keeps two different versions, newest first, and never drops a single-file version', () => {
    const outputs = [doc('mapping', 1, 'docs/p-mapping-v1.md'), doc('mapping', 2, 'docs/p-mapping-v2.md'), doc('other', 3, 'docs/p-other-v3.md')];
    expect(stageVersionOptions(outputs, 'mapping').map((v) => v.version)).toEqual([2, 1]);
  });

  it('does not repeat a version the pending approval also names', () => {
    const outputs = [doc('mapping', 1, 'docs/p-mapping-v1.md', { recorded: true })];
    expect(stageVersionOptions(outputs, 'mapping', { version: 1, path: 'docs/other-v1.md' })).toEqual([{ version: 1, path: 'docs/p-mapping-v1.md' }]);
  });

  it('adds a draft version the state does not know yet', () => {
    const outputs = [doc('mapping', 1, 'docs/p-mapping-v1.md', { recorded: true })];
    expect(stageVersionOptions(outputs, 'mapping', { version: 2, path: 'docs/p-mapping-v2.md' }).map((v) => v.version)).toEqual([2, 1]);
  });

  it('ignores documents without a version', () => {
    expect(stageVersionOptions([doc('mapping', null, 'docs/p-report.md')], 'mapping')).toEqual([]);
  });
});
