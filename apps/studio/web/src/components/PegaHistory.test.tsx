// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ pegaPlan: vi.fn() }));
vi.mock('../api/client', () => ({ api }));
const graphPanel = vi.hoisted(() => vi.fn(() => null));
vi.mock('./PegaPage', () => ({ PegaGraphPanel: graphPanel }));

import { PegaHistory } from './PegaHistory';

describe('PegaHistory: the Pega graph and plan stay readable after the hand-over to Camunda', () => {
  it('shows the approved plan text', async () => {
    api.pegaPlan.mockResolvedValue({ state: 'approved', text: '# Cable plan\n\nThe manager decides the discount.', interview: null, interviewRequired: false });
    render(<PegaHistory slug="cable-1" kind="plan" />);
    expect(await screen.findByText('The manager decides the discount.')).toBeInTheDocument();
  });

  it('shows the graph read only: no build or rebuild control', () => {
    render(<PegaHistory slug="cable-1" kind="graph" />);
    expect(graphPanel).toHaveBeenCalledWith(expect.objectContaining({ slug: 'cable-1', readOnly: true }), undefined);
  });
});
