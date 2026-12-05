// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.fn();
vi.mock('../api/client', () => ({ api: { project: (...a: unknown[]) => project(...a) } }));
vi.mock('../hooks/useTests', () => ({ useTests: () => ({ report: null, error: null, refresh: async () => {} }) }));
vi.mock('./outputs/BuildView', () => ({ BuildView: () => <p>The process with its steps</p> }));
vi.mock('./outputs/DiagramView', () => ({ DiagramView: ({ path }: { path: string }) => <p>Diagram of {path}</p> }));
vi.mock('./outputs/DecisionView', () => ({ DecisionView: () => <p>The decision tables</p> }));
vi.mock('./outputs/TestsView', () => ({ TestsView: () => <p>The tests that ran</p> }));

import { ViewerPage } from './ViewerPage';

describe('ViewerPage', () => {
  beforeEach(() => {
    project.mockReset();
    project.mockResolvedValue({ app: null, summary: { engine: 'camunda' } });
  });

  it('shows What was built on its own page, with the tests that ran below the process', async () => {
    render(<ViewerPage slug="loan" path="build" />);
    expect(screen.getByRole('heading', { name: 'What was built' })).toBeInTheDocument();
    expect(await screen.findByText('The process with its steps')).toBeInTheDocument();
    const process = screen.getByText('The process with its steps');
    const tests = await screen.findByText('The tests that ran');
    expect(process.compareDocumentPosition(tests) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Tests' })).toBeInTheDocument();
  });

  it('shows the tests below a process diagram too', async () => {
    render(<ViewerPage slug="loan" path="resources/loan.bpmn" />);
    expect(screen.getByText('Diagram of resources/loan.bpmn')).toBeInTheDocument();
    expect(await screen.findByText('The tests that ran')).toBeInTheDocument();
  });

  it('shows decision tables with no tests and asks nothing of the project', () => {
    render(<ViewerPage slug="loan" path="resources/rules.dmn" />);
    expect(screen.getByText('The decision tables')).toBeInTheDocument();
    expect(screen.queryByText('The tests that ran')).not.toBeInTheDocument();
    expect(project).not.toHaveBeenCalled();
  });

  it('says so when the project cannot be read', async () => {
    project.mockRejectedValue(new Error('Project not found.'));
    render(<ViewerPage slug="gone" path="build" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Project not found.');
  });
});
