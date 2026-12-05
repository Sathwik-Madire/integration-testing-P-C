// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CodeExplorerState } from '../hooks/useCodeExplorer';
import type { ChecksReport, ProjectDetail } from '../../../shared/types';
import { tabsFor } from '../lib/phase';
import { choicesFor, OutputsPlate } from './OutputsPlate';

const BASE = 'resources';
const detail = {
  summary: { engine: 'camunda' }, files: [], stages: [], approval: null, app: null,
  outputs: [
    { id: `${BASE}/loanApproval.bpmn`, kind: 'diagram', title: 'Process diagram: LoanApproval', stageId: 'bpmn', path: `${BASE}/loanApproval.bpmn`, version: null },
    { id: `${BASE}/credit-rules.dmn`, kind: 'file', title: 'Decision table: Credit rules', stageId: null, path: `${BASE}/credit-rules.dmn`, version: null },
  ],
} as unknown as ProjectDetail;

describe('a diagram in the outputs', () => {
  it('is offered on the diagram tab by its kind', () => {
    expect(choicesFor(detail, 'diagram').map((c) => c.path)).toEqual([`${BASE}/loanApproval.bpmn`]);
    expect(tabsFor(detail, null, 'bpmn')).toEqual(['diagram']);
  });

  it('is the draft a waiting approval points at, found by its extension', () => {
    const waiting = { stageId: 'bpmn', stageLabel: 'Process design', version: 2, documentTitle: 'Process diagram', documentPath: '.agents/artifacts/x/x-bpmn-v2.bpmn', versions: [] };
    expect(tabsFor({ ...detail, outputs: [] }, waiting, 'bpmn')).toEqual(['diagram']);
    expect(choicesFor({ ...detail, approval: waiting }, 'diagram')[0].path).toBe(waiting.documentPath);
  });
});

describe('the code tab', () => {
  it('is labelled Code and shows the explorer when chosen', () => {
    const code = { tree: { name: 'x', path: '', type: 'dir', children: [], truncated: false }, error: null, expanded: new Set<string>(), open: [], active: null, fresh: new Set<string>(), toggle() {}, setExpanded() {}, openFile() {}, closeFile() {} } as CodeExplorerState;
    render(<OutputsPlate slug="x" detail={detail} tab="code" onTab={() => undefined} selected={null} tabs={['code']} code={code} />);
    expect(screen.getByRole('tab', { name: 'Code', selected: true })).toBeInTheDocument();
    expect(screen.getByText('The files the build creates appear here.')).toBeInTheDocument();
  });

  it('lists the tabs in the order given, and has no Checks tab', () => {
    render(<OutputsPlate slug="x" detail={detail} tab="screens" onTab={() => undefined} selected={null} tabs={['build', 'screens', 'code']} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['What was built', 'Screens', 'Code']);
  });

  it('shows the automatic checks below the explorer only when they are given', () => {
    const code = { tree: { name: 'x', path: '', type: 'dir', children: [], truncated: false }, error: null, expanded: new Set<string>(), open: [], active: null, fresh: new Set<string>(), toggle() {}, setExpanded() {}, openFile() {}, closeFile() {} } as CodeExplorerState;
    const { rerender } = render(<OutputsPlate slug="x" detail={detail} tab="code" onTab={() => undefined} selected={null} tabs={['code']} code={code} />);
    expect(screen.queryByRole('region', { name: 'Automatic checks' })).not.toBeInTheDocument();
    const report = { state: 'passed', checkedAt: null, phases: ['code'], checks: [{ id: '1', name: 'The requirement files have not changed since they were read', phase: 'code', outcome: 'passed', problems: 0, serious: 0, notes: 0 }], groups: [], problemCount: 0, seriousCount: 0, notChecked: [], truncated: false } as ChecksReport;
    rerender(<OutputsPlate slug="x" detail={detail} tab="code" onTab={() => undefined} selected={null} tabs={['code']} code={code} checks={{ data: report, error: null }} agentName="Claude Code" />);
    const panel = screen.getByRole('region', { name: 'Automatic checks' });
    expect(within(panel).getByText('The check passed.')).toBeInTheDocument();
    // below the explorer, not beside it
    expect(screen.getByText('The files the build creates appear here.').compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('the download button', () => {
  const codeState = (children: unknown[], truncated = false) =>
    ({ tree: { name: 'x', path: '', type: 'dir', children, truncated }, error: null, expanded: new Set<string>(), open: [], active: null, fresh: new Set<string>(), toggle() {}, setExpanded() {}, openFile() {}, closeFile() {} }) as unknown as CodeExplorerState;
  const file = { name: 'pom.xml', path: 'backend/pom.xml', type: 'file', size: 10 };
  const show = (tab: 'code' | 'build', code: CodeExplorerState, slug = 'loan') =>
    render(<OutputsPlate slug={slug} detail={detail} tab={tab} onTab={() => undefined} selected={null} tabs={['build', 'code']} code={code} />);

  it('sits on the tab row beside Code and downloads only this project', () => {
    show('code', codeState([file]), 'loan');
    const link = screen.getByRole('link', { name: 'Download ZIP' });
    expect(link).toHaveAttribute('href', '/api/projects/loan/code.zip');
    expect(link).toHaveAttribute('download', 'loan-code.zip');
    expect(link.getAttribute('title')).toMatch(/this project's code/i);
    expect(link.getAttribute('title')).toMatch(/virtual environments and secrets are left out/i);
    expect(link).toHaveAccessibleDescription(/left out/i);
    // same row as the tabs, not inside the explorer
    expect(link.closest('[role=tablist]')).toBeNull();
    expect(link.parentElement?.parentElement).toBe(screen.getByRole('tablist', { name: 'Outputs' }).parentElement);
    expect(document.querySelector('.code-theme')?.contains(link)).toBe(false);
  });

  it('follows the project the page is open on', () => {
    show('code', codeState([file]), 'other-project');
    expect(screen.getByRole('link', { name: 'Download ZIP' })).toHaveAttribute('href', '/api/projects/other-project/code.zip');
  });

  it('is only on the Code tab', () => {
    show('build', codeState([file]));
    expect(screen.queryByRole('link', { name: 'Download ZIP' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download ZIP' })).toBeNull();
  });

  it('is disabled with a plain reason while there are no files', () => {
    show('code', codeState([]));
    const button = screen.getByRole('button', { name: 'Download ZIP' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'There is nothing to download yet. The files appear here as the build writes them.');
  });

  it('is disabled when the folder holds more files than a download can', () => {
    show('code', codeState([file], true));
    const button = screen.getByRole('button', { name: 'Download ZIP' });
    expect(button).toBeDisabled();
    expect(button.getAttribute('title')).toMatch(/more files than a download can hold/);
  });
});
