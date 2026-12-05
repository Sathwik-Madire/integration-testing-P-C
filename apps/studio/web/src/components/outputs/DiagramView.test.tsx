// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./DiagramCanvas', () => ({ default: () => <div data-testid="diagram" /> }));

import { DiagramView } from './DiagramView';

describe('DiagramView', () => {
  it('shows the diagram and nothing else: no help text about connector icons or Camunda Modeler', async () => {
    render(<DiagramView slug="loan" path="resources/p.bpmn" />);
    expect(await screen.findByTestId('diagram')).toBeInTheDocument();
    expect(screen.queryByText(/connector icons/)).toBeNull();
    expect(screen.queryByText(/Camunda Modeler/)).toBeNull();
    expect(screen.queryByText(/bpmn\.io/)).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
