// @vitest-environment jsdom
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataModel, ProjectDetail } from '../../../shared/types';
import { api } from '../api/client';
import { OutputsPlate } from './OutputsPlate';

vi.mock('../api/client', () => ({ api: { dataModel: vi.fn(), text: vi.fn(), codeFile: vi.fn() } }));

const NONE: DataModel = { source: 'none', tables: [], links: [], migrations: [], classes: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] }, variables: [], truncated: false };
const detail = (outputs: ProjectDetail['outputs'] = [], approval: ProjectDetail['approval'] = null) =>
  ({ summary: { engine: 'camunda' }, files: [], stages: [], approval, app: null, outputs }) as unknown as ProjectDetail;

beforeEach(() => {
  vi.mocked(api.dataModel).mockResolvedValue(NONE);
  vi.mocked(api.text).mockResolvedValue('# Design');
});

describe('the data model tab', () => {
  it('is labelled Data model and explains a skipped stage with no database', async () => {
    render(
      <OutputsPlate slug="x" detail={detail()} tab="data" onTab={() => undefined} selected={null} tabs={['data']} data={{ stage: 'build', status: 'skipped', note: 'No database needed' }} />,
    );
    expect(screen.getByRole('tab', { name: 'Data model', selected: true })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /no database needed/i })).toBeInTheDocument();
  });

  it('reads the database design document of the stage, whether finished or a draft', async () => {
    vi.mocked(api.dataModel).mockResolvedValue({ ...NONE, source: 'design', tables: [{ name: 'tickets', indexes: [], columns: [{ name: 'id', type: 'INT', primaryKey: true, nullable: false }] }] });
    const outputs = [
      { id: 'a', kind: 'document', title: 'Plan', stageId: 'implementation-plan', path: 'docs/x-plan-v1.md', version: 1 },
      { id: 'b', kind: 'document', title: 'Data design', stageId: 'db-design', path: 'docs/x-db-design-v1.md', version: 1 },
    ] as ProjectDetail['outputs'];
    render(<OutputsPlate slug="x" detail={detail(outputs)} tab="data" onTab={() => undefined} selected={null} tabs={['data', 'documents']} data={{ stage: 'design', status: 'done', note: null }} />);
    expect(await screen.findByRole('heading', { name: 'What is stored' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(await screen.findByRole('heading', { name: 'Design' })).toBeInTheDocument();
    expect(api.text).toHaveBeenCalledWith('x', 'docs/x-db-design-v1.md');
  });
});
