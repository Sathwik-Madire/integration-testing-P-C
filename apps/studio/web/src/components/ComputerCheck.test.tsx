// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DoctorReport } from '../../../shared/types';

const api = vi.hoisted(() => ({ doctor: vi.fn(), config: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { ComputerCheck, sortChecks } from './ComputerCheck';

const REPORT: DoctorReport = {
  verdict: 'blocked',
  headline: '1 thing needs fixing before Studio can build.',
  checks: [
    { id: 'node', label: 'Node.js', status: 'ok', detail: 'Version 24.13.0.', fix: null },
    { id: 'python', label: 'Python', status: 'fail', detail: 'No Python 3 was found.', fix: 'Install Python 3.13, then run "npm run setup" in apps/studio.' },
    { id: 'git', label: 'Git', status: 'warn', detail: 'Git was not found.', fix: 'Install Git from git-scm.com.' },
    { id: 'java', label: 'Java', status: 'info', detail: 'Only Camunda projects need it.', fix: null },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  api.doctor.mockResolvedValue(REPORT);
  api.config.mockResolvedValue({ engines: [{ id: 'camunda', label: 'Camunda' }, { id: 'zeebe-next', label: 'Zeebe Next' }], agents: [], selectedAgent: null });
});

describe('ComputerCheck', () => {
  it('checks as soon as it opens and says the verdict in a sentence', async () => {
    render(<ComputerCheck />);
    expect(await screen.findByText('1 thing needs fixing before Studio can build.')).toBeInTheDocument();
    expect(api.doctor).toHaveBeenCalledWith(undefined);
  });

  it('puts what needs fixing first, then what needs a look, then what works, then optional things', async () => {
    render(<ComputerCheck />);
    const list = await screen.findByRole('list', { name: 'What was checked' });
    const names = within(list).getAllByRole('listitem').map((li) => li.querySelector('p')?.textContent);
    expect(names).toEqual(['Python', 'Git', 'Node.js', 'Java']);
    expect(sortChecks(REPORT.checks).map((c) => c.id)).toEqual(['python', 'git', 'node', 'java']);
  });

  it('gives every row a word as well as a mark, so colour is never the only signal', async () => {
    render(<ComputerCheck />);
    const list = await screen.findByRole('list', { name: 'What was checked' });
    const words = within(list).getAllByRole('listitem').map((li) => li.firstElementChild?.textContent);
    expect(words).toEqual(['Needs fixing', 'Needs a look', 'Works', 'Optional']);
  });

  it('shows what to do, with a command in quotes as selectable code', async () => {
    render(<ComputerCheck />);
    const code = await screen.findByText('npm run setup');
    expect(code.tagName).toBe('CODE');
    expect(screen.getAllByText(/What to do:/)).toHaveLength(2);
    expect(screen.getByText(/Install Git from git-scm\.com\./)).toBeInTheDocument();
  });

  it('shows no internals: no error codes, paths or stack words', async () => {
    render(<ComputerCheck />);
    await screen.findByRole('list', { name: 'What was checked' });
    expect(document.body.textContent).not.toMatch(/ENOENT|EINVAL|stack|undefined|\[object/i);
  });

  it('offers the engines the registry lists, plus not sure yet, and nothing of its own', async () => {
    render(<ComputerCheck />);
    await screen.findByRole('list', { name: 'What was checked' });
    await screen.findByRole('option', { name: 'Zeebe Next' });
    const options = within(screen.getByLabelText('I am building with')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Not sure yet', 'Camunda', 'Zeebe Next']);
  });

  it('tells engines that share a name apart by what starts them', async () => {
    const engine = (id: string, label: string, extra: object) => ({ id, label, ownPage: false, startsFrom: null, ...extra });
    api.config.mockResolvedValue({
      engines: [engine('camunda', 'Camunda 8', {}), engine('camunda7', 'Camunda 7', {}), engine('migration', 'Migration', { ownPage: true }),
        engine('pega-camunda8', 'Camunda 8', { startsFrom: 'pega' }), engine('pega-camunda7', 'Camunda 7', { startsFrom: 'pega' })],
      agents: [], selectedAgent: null,
    });
    render(<ComputerCheck />);
    await screen.findByRole('option', { name: 'Pega → Camunda 8' });
    const select = screen.getByLabelText('I am building with');
    const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => [g.label, Array.from(g.querySelectorAll('option')).map((o) => o.textContent)]);
    expect(groups).toEqual([
      ['Build from requirements documents', ['Camunda 8', 'Camunda 7']],
      ['Start from a Pega export', ['Pega → Camunda 8', 'Pega → Camunda 7']],
      ['Move an existing project', ['Migration']],
    ]);
  });

  it('shows the line the server sends under the verdict', async () => {
    api.doctor.mockResolvedValue({ ...REPORT, note: 'Pick what you are building and Studio shows what that needs.' });
    render(<ComputerCheck />);
    expect(await screen.findByText('Pick what you are building and Studio shows what that needs.')).toBeInTheDocument();
  });

  it('checks again for the engine the person picks', async () => {
    const user = userEvent.setup();
    render(<ComputerCheck />);
    await screen.findByRole('list', { name: 'What was checked' });
    await screen.findByRole('option', { name: 'Zeebe Next' });
    await user.selectOptions(screen.getByLabelText('I am building with'), 'zeebe-next');
    await waitFor(() => expect(api.doctor).toHaveBeenLastCalledWith('zeebe-next'));
  });

  it('shows the answer for the engine picked last even when an earlier check answers later', async () => {
    const user = userEvent.setup();
    let release: (r: DoctorReport) => void = () => undefined;
    api.doctor.mockResolvedValueOnce(REPORT).mockReturnValueOnce(new Promise<DoctorReport>((resolve) => (release = resolve)));
    render(<ComputerCheck />);
    await screen.findByRole('list', { name: 'What was checked' });
    await screen.findByRole('option', { name: 'Zeebe Next' });
    await user.selectOptions(screen.getByLabelText('I am building with'), 'zeebe-next');
    api.doctor.mockResolvedValueOnce({ ...REPORT, headline: 'Newest answer.' });
    await user.selectOptions(screen.getByLabelText('I am building with'), 'camunda');
    expect(await screen.findByText('Newest answer.')).toBeInTheDocument();
    release({ ...REPORT, headline: 'Old answer.' });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Old answer.')).not.toBeInTheDocument();
  });

  it('checks again on request, and says Checking while it works', async () => {
    const user = userEvent.setup();
    render(<ComputerCheck />);
    await screen.findByRole('list', { name: 'What was checked' });
    api.doctor.mockReturnValueOnce(new Promise(() => undefined));
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled();
  });

  it('says plainly when the check itself could not run', async () => {
    api.doctor.mockRejectedValue(new Error('boom'));
    render(<ComputerCheck />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Studio could not check this computer. Check again in a moment.');
    expect(document.body.textContent).not.toContain('boom');
  });

  it('tells a ready computer in one calm sentence and lists what works', async () => {
    api.doctor.mockResolvedValue({ verdict: 'ready', headline: 'This computer is ready.', checks: [REPORT.checks[0]] });
    render(<ComputerCheck />);
    expect(await screen.findByText('This computer is ready.')).toBeInTheDocument();
    expect(screen.queryByText(/What to do:/)).not.toBeInTheDocument();
  });
});
