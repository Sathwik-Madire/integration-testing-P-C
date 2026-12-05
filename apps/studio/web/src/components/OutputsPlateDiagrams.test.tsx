// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '../../../shared/types';

vi.mock('../hooks/useText', () => ({ useText: () => ({ state: 'ready', text: '' }) }));
vi.mock('./outputs/DiagramView', () => ({ DiagramView: ({ path }: { path: string }) => <div data-testid="diagram">{path}</div> }));

import { OutputsPlate } from './OutputsPlate';

const output = (name: string) => ({ id: `resources/${name}.bpmn`, kind: 'diagram', title: `Process diagram: ${name}`, stageId: 'bpmn', path: `resources/${name}.bpmn`, version: null });
const detail = (names: string[]) => ({ summary: { engine: 'camunda' }, files: [], stages: [], approval: null, app: null, outputs: names.map(output) }) as unknown as ProjectDetail;
const show = (names: string[]) => render(<OutputsPlate slug="loan" detail={detail(names)} tab="diagram" onTab={() => undefined} selected={null} tabs={['diagram']} />);

describe('the diagram tab of a project with several process files', () => {
  it('offers a picker and shows the process the person picks, not only the first', async () => {
    show(['dailyReminder', 'paymentApplicationCase']);
    expect(screen.getByTestId('diagram')).toHaveTextContent('resources/dailyReminder.bpmn');
    await userEvent.selectOptions(screen.getByLabelText('Process to show'), 'resources/paymentApplicationCase.bpmn');
    expect(screen.getByTestId('diagram')).toHaveTextContent('resources/paymentApplicationCase.bpmn');
  });

  it('shows no picker when there is one process', () => {
    show(['loan']);
    expect(screen.queryByLabelText('Process to show')).toBeNull();
    expect(screen.getByTestId('diagram')).toHaveTextContent('resources/loan.bpmn');
  });
});
