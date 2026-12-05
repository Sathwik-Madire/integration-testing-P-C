// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelVersion, ProjectDetail } from '../../../shared/types';

// What each viewer was asked to load, in order: a selected version must load only that version's own file.
const asked: string[] = [];
const files: Record<string, string> = {};

vi.mock('./outputs/DiagramView', () => ({
  DiagramView: ({ path }: { path: string }) => {
    asked.push(`diagram:${path}`);
    return <div data-testid="diagram" data-path={path}>{files[path]}</div>;
  },
}));
vi.mock('./outputs/DecisionView', () => ({
  DecisionView: ({ path }: { path: string }) => {
    asked.push(`decision:${path}`);
    return <div data-testid="decision" data-path={path}>{files[path]}</div>;
  },
}));
vi.mock('../hooks/useText', () => ({
  useText: (_slug: string, path: string) => {
    asked.push(`text:${path}`);
    return { state: 'ready', text: files[path] ?? '' };
  },
}));

import { ApprovalCard } from './ApprovalCard';
import { OutputsPlate } from './OutputsPlate';

const version = (n: number | null, over: Partial<ModelVersion> = {}): ModelVersion => {
  const base = n === null ? '' : `versions/bpmn/v${n}/`;
  return {
    stageId: 'bpmn', version: n, name: n === null ? null : `loan-bpmn-v${n}`, status: n === null ? null : 'superseded', createdAt: null,
    approvedAt: null, approvedBy: null, working: n === null, latest: false, partial: false, damaged: false, differsFromLatest: false,
    files: [
      { name: 'loan.bpmn', title: 'Process diagram: Loan', kind: 'diagram', sourcePath: 'resources/loan.bpmn', path: `${base}resources/loan.bpmn` },
      { name: 'rules.dmn', title: 'Decision table: Rules', kind: 'decision', sourcePath: 'resources/rules.dmn', path: `${base}resources/rules.dmn` },
      { name: 'apply.form', title: 'Task form: Apply', kind: 'form', sourcePath: 'resources/apply.form', path: `${base}resources/apply.form` },
    ],
    ...over,
  };
};

const detail = (versions: ModelVersion[]) =>
  ({
    summary: { engine: 'camunda' }, files: [], stages: [], approval: null, app: null, outputs: [],
    modelVersions: [{ stageId: 'bpmn', versions }],
  }) as unknown as ProjectDetail;

const saved = [
  version(3, { latest: true, status: 'approved', approvedAt: '2026-11-14T12:00:00.000Z' }),
  version(2),
  version(1, { partial: true, files: [{ name: 'loan-bpmn-v1.bpmn', title: 'Process diagram: Loan', kind: 'diagram', sourcePath: '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn', path: '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn' }] }),
  version(null, { differsFromLatest: true }),
];

beforeEach(() => {
  asked.length = 0;
  for (const v of saved) for (const f of v.files) files[f.path] = `${f.path} bytes`;
});

const show = (tab: 'diagram' | 'decisions', versions = saved) =>
  render(<OutputsPlate slug="loan" detail={detail(versions)} tab={tab} onTab={() => undefined} selected={null} tabs={['diagram', 'decisions']} />);

describe('the version selector on the diagram tab', () => {
  it('starts on the newest saved version and names it', () => {
    show('diagram');
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', 'versions/bpmn/v3/resources/loan.bpmn');
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('3');
    expect(screen.getByText('loan-bpmn-v3')).toBeInTheDocument();
  });

  it('offers every saved version and the working copy in plain words', () => {
    show('diagram');
    const options = within(screen.getByRole('combobox', { name: 'Version' })).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Version 3 — approved 14 Nov', 'Version 2', 'Version 1', 'Working copy (not a saved version)']);
  });

  it('loads exactly the chosen version and never another version\'s file', async () => {
    show('diagram');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '2');
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', 'versions/bpmn/v2/resources/loan.bpmn');
    expect(screen.getByTestId('diagram')).toHaveTextContent('versions/bpmn/v2/resources/loan.bpmn bytes');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), 'working');
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', 'resources/loan.bpmn');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '3');
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', 'versions/bpmn/v3/resources/loan.bpmn');
    // each version was only ever asked for its own path
    for (const entry of asked.filter((a) => a.startsWith('diagram:'))) {
      expect(['diagram:versions/bpmn/v3/resources/loan.bpmn', 'diagram:versions/bpmn/v2/resources/loan.bpmn', 'diagram:resources/loan.bpmn']).toContain(entry);
    }
  });

  it('is a labelled native control that the Tab key reaches', async () => {
    show('diagram');
    const select = screen.getByRole('combobox', { name: 'Version' });
    expect(select.tagName).toBe('SELECT');
    expect(select).not.toHaveAttribute('tabindex', '-1');
    for (let i = 0; i < 6 && document.activeElement !== select; i += 1) await userEvent.tab();
    expect(select).toHaveFocus();
  });

  it('says a legacy version is partial and shows only the one file it kept', async () => {
    show('diagram');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '1');
    expect(screen.getByText('Version 1 — partial: only the main process was saved')).toBeInTheDocument();
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', '.agents/artifacts/bpmn/loan-bpmn-v1.bpmn');
    expect(screen.queryByText('Task form: Apply')).toBeNull();
  });

  it('says the working copy is not saved, and when the saved version differs from it', async () => {
    show('diagram');
    expect(screen.getByText('The working copy has changes that are not in this version.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), 'working');
    expect(screen.getByText('This working copy has changes that are not saved in version 3.')).toBeInTheDocument();
  });

  it('stays quiet about differences when the working copy is the same as the latest version', () => {
    show('diagram', [saved[0], saved[1], version(null)]);
    expect(screen.queryByText(/not in this version/)).toBeNull();
  });

  it('lists the forms of the chosen version, read from that version\'s folder', async () => {
    show('diagram');
    expect(screen.getByText('Task form: Apply')).toBeInTheDocument();
    expect(asked).toContain('text:versions/bpmn/v3/resources/apply.form');
    asked.length = 0;
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '2');
    expect(asked.filter((a) => a.startsWith('text:'))).toEqual(['text:versions/bpmn/v2/resources/apply.form']);
  });
});

describe('the version selector on the decision tables tab', () => {
  it('shares the pick with the diagram tab and loads that version\'s tables', async () => {
    const { rerender } = show('diagram');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '2');
    rerender(<OutputsPlate slug="loan" detail={detail(saved)} tab="decisions" onTab={() => undefined} selected={null} tabs={['diagram', 'decisions']} />);
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('2');
    expect(screen.getByTestId('decision')).toHaveAttribute('data-path', 'versions/bpmn/v2/resources/rules.dmn');
  });

  it('says so when a version has no decision tables, instead of showing another version\'s', async () => {
    show('decisions');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), '1');
    expect(screen.queryByTestId('decision')).toBeNull();
    expect(screen.getByText('This version has no decision tables.')).toBeInTheDocument();
  });
});

describe('the approval card', () => {
  const approval = {
    stageId: 'bpmn', stageLabel: 'Process design', version: 3, documentTitle: 'Process design', documentPath: null,
    versions: [
      { version: 3, path: 'versions/bpmn/v3', createdAt: '2026-11-14T12:00:00Z', status: 'pending_approval' },
      { version: 2, path: 'versions/bpmn/v2', createdAt: '2026-11-13T12:00:00Z', status: 'superseded' },
    ],
  };

  it('links the files of the version it is about to approve, and follows the chosen version', async () => {
    render(<ApprovalCard slug="loan" approval={approval} modelVersions={detail(saved).modelVersions} nextLabel="Backend plan" busy={false} onApprove={() => undefined} />);
    const links = () => screen.getAllByRole('link').map((a) => decodeURIComponent(a.getAttribute('href') ?? ''));
    expect(links()).toContain('#/view/loan/versions/bpmn/v3/resources/loan.bpmn');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version to approve' }), '2');
    expect(links()).toContain('#/view/loan/versions/bpmn/v2/resources/loan.bpmn');
    expect(links().some((l) => l.includes('/v3/'))).toBe(false);
  });

  it('has no file links without saved versions', () => {
    render(<ApprovalCard slug="loan" approval={approval} nextLabel={null} busy={false} onApprove={() => undefined} />);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });
});

describe('a project with no saved versions', () => {
  it('keeps showing the live diagram as before', () => {
    const live = { ...detail([]), modelVersions: [], outputs: [{ id: 'resources/loan.bpmn', kind: 'diagram', title: 'Process diagram: Loan', stageId: 'bpmn', path: 'resources/loan.bpmn', version: null }] } as ProjectDetail;
    render(<OutputsPlate slug="loan" detail={live} tab="diagram" onTab={() => undefined} selected={null} tabs={['diagram']} />);
    expect(screen.getByTestId('diagram')).toHaveAttribute('data-path', 'resources/loan.bpmn');
    expect(screen.queryByRole('combobox', { name: 'Version' })).toBeNull();
  });
});

describe('a plan version whose docs copy holds other text', () => {
  const output = (version: number, extra: Record<string, unknown>) => ({ id: `p${version}`, kind: 'document', title: 'Backend plan', stageId: 'backend-plan', path: `.agents/artifacts/backend-plan/x-v${version}.md`, version, ...extra });
  const plans = (outs: unknown[]) => ({ summary: { engine: 'camunda' }, files: [], stages: [], approval: null, app: null, outputs: outs }) as unknown as ProjectDetail;

  it('says the saved version is shown, and says nothing extra when the docs copy is the version', () => {
    const d = plans([output(1, { snapshotOnly: true, docsDiffers: true }), output(2, { snapshotOnly: true }), output(3, {})]);
    const { rerender } = render(<OutputsPlate slug="loan" detail={d} tab="documents" onTab={() => undefined} selected=".agents/artifacts/backend-plan/x-v1.md" tabs={['documents']} />);
    expect(screen.getByText('The copy in docs/ holds different text (an older edit-in-place); showing the saved version.')).toBeInTheDocument();
    rerender(<OutputsPlate slug="loan" detail={d} tab="documents" onTab={() => undefined} selected=".agents/artifacts/backend-plan/x-v2.md" tabs={['documents']} />);
    expect(screen.getByText(/saved copy kept by the pipeline/)).toBeInTheDocument();
    rerender(<OutputsPlate slug="loan" detail={d} tab="documents" onTab={() => undefined} selected=".agents/artifacts/backend-plan/x-v3.md" tabs={['documents']} />);
    expect(screen.queryByText(/saved copy kept|different text/)).toBeNull();
  });
});

describe('a converted version', () => {
  const converted = [
    version(1, { latest: true, partial: true, note: 'Converted from a version saved before per-version snapshots existed: only the main process was saved.', hashUnrecorded: true, files: [version(1).files[0]] }),
    version(null, { moreFilesThanLatest: true }),
  ];

  it('shows the partial label, the manifest note and the unverified-hash sentence', () => {
    render(<OutputsPlate slug="loan" detail={detail(converted)} tab="diagram" onTab={() => undefined} selected={null} tabs={['diagram']} />);
    expect(screen.getByText('Version 1 — partial: only the main process was saved')).toBeInTheDocument();
    expect(screen.getByText(/Converted from a version saved before/)).toBeInTheDocument();
    expect(screen.getByText('The saved hash was not recorded, so this copy could not be verified against the original approval.')).toBeInTheDocument();
  });

  it('tells the working copy it has more files than the partial version, not that it differs', async () => {
    render(<OutputsPlate slug="loan" detail={detail(converted)} tab="diagram" onTab={() => undefined} selected={null} tabs={['diagram']} />);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Version' }), 'working');
    expect(screen.getByText(/Working copy has more files than this partial version 1/)).toBeInTheDocument();
    expect(screen.queryByText(/changes that are not saved in version/)).toBeNull();
  });
});
