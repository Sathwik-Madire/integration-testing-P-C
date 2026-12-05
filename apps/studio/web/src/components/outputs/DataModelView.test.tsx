// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeFile, DataModel } from '../../../../shared/types';
import { api } from '../../api/client';
import { DataModelView } from './DataModelView';

vi.mock('../../api/client', () => ({ api: { dataModel: vi.fn(), codeFile: vi.fn(), text: vi.fn() } }));

const col = (name: string, type: string, extra: object = {}) => ({ name, type, primaryKey: false, nullable: true, ...extra });
const MODEL: DataModel = {
  source: 'migrations',
  tables: [
    { name: 'tickets', indexes: ['idx_t (title)'], file: 'db/V1__a.sql', columns: [col('id', 'UUID', { primaryKey: true, nullable: false }), col('title', 'TEXT')] },
    { name: 'ticket_notes', indexes: [], file: 'db/V1__a.sql', columns: [col('id', 'INT', { primaryKey: true, nullable: false }), col('ticket_id', 'UUID', { references: { table: 'tickets', column: 'id' } })] },
    { name: 'agents', indexes: [], columns: [col('id', 'INT', { primaryKey: true, nullable: false })] },
  ],
  links: [
    { table: 'tickets', elementId: 'Task_Assign', elementName: 'Assign ticket', access: 'writes', inferred: false },
    { table: 'tickets', elementId: '', elementName: 'Log it', access: 'reads', inferred: true },
  ],
  migrations: [{ file: 'db/V1__a.sql', order: 1, tables: ['tickets', 'ticket_notes'] }, { file: 'db/V2__b.sql', order: 2, tables: [] }],
  classes: [{ table: 'tickets', name: 'TicketRepository', file: 'backend/src/TicketRepository.java' }],
  gaps: { designedNotBuilt: ['audit_events'], builtNotDesigned: ['agents'] },
  variables: [],
  truncated: false,
};
const NONE: DataModel = {
  source: 'none', tables: [], links: [], migrations: [], classes: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] }, truncated: false,
  variables: [{ name: 'ticket', writtenBy: [], readBy: ['Assign ticket', 'Log it'] }, { name: 'assignmentStatus', writtenBy: ['Assign ticket'], readBy: [] }, { name: 'slaBreached', writtenBy: [], readBy: [] }],
};

/** The text a reader sees, with a space between neighbouring elements so words never run together. */
const plainText = (root: HTMLElement) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent ?? '');
  return parts.join(' ');
};
/** No dotted class or file name, no camelCase token, no snake_case token, no SQL words. */
const expectPlain = (container: HTMLElement) => {
  const text = plainText(container);
  expect(text).not.toMatch(/\b[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+|\b\w+\.(?:java|tsx?|sql|json|md|xml)\b/);
  expect(text).not.toMatch(/\b[a-z]+[A-Z]\w*/);
  expect(text).not.toMatch(/\b[a-z0-9]+_[a-z0-9_]+\b/);
  expect(text).not.toMatch(/\b(?:CREATE TABLE|PRIMARY KEY|FOREIGN KEY|UUID|VARCHAR)\b/);
};
const openDetails = async () => userEvent.click(await screen.findByRole('button', { name: 'Technical details' }));

beforeEach(() => {
  vi.mocked(api.dataModel).mockResolvedValue(MODEL);
  vi.mocked(api.text).mockResolvedValue('# Database design\n\nThe design in words.');
  vi.mocked(api.codeFile).mockResolvedValue({ path: 'backend/src/TicketRepository.java', language: 'java', size: 20, kind: 'text', content: 'interface TicketRepository {}' } satisfies CodeFile);
});

describe('Data design', () => {
  it('says what is stored in cards, with the diagram closed until asked for', async () => {
    const { container } = render(<DataModelView slug="loan" stage="design" status="done" note={null} documentPath="docs/loan-db-design-v1.md" />);
    expect(await screen.findByRole('heading', { name: 'What is stored' })).toBeInTheDocument();
    expect(api.dataModel).toHaveBeenCalledWith('loan', 'design');
    expect(screen.getByText('The design stores information in 3 tables.')).toBeInTheDocument();
    const cards = screen.getAllByRole('listitem').filter((li) => li.closest('ul')?.getAttribute('aria-label') === 'What is stored');
    expect(cards.map((c) => within(c).getByRole('heading').textContent)).toEqual(['Tickets', 'Ticket notes', 'Agents']);
    expect(screen.getByText('Holds: ID and title.')).toBeInTheDocument();
    expect(screen.getByText('Each ticket note belongs to one ticket.')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /entity relationship diagram/i })).not.toBeInTheDocument();
    expect(screen.queryByText('The design in words.')).not.toBeInTheDocument();
    expectPlain(container);
  });

  it('shows the diagram behind a Show diagram button and hides it again', async () => {
    render(<DataModelView slug="loan" stage="design" status="done" note={null} documentPath={null} />);
    const toggle = await screen.findByRole('button', { name: 'Show diagram' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(screen.getByRole('img', { name: /entity relationship diagram, 3 tables/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide diagram' }));
    expect(screen.queryByRole('img', { name: /entity relationship diagram/i })).not.toBeInTheDocument();
  });

  it('keeps the design document, with the SQL in it, under Technical details', async () => {
    render(<DataModelView slug="loan" stage="design" status="done" note={null} documentPath="docs/loan-db-design-v1.md" />);
    await openDetails();
    expect(await screen.findByText('The design in words.')).toBeInTheDocument();
    expect(api.text).toHaveBeenCalledWith('loan', 'docs/loan-db-design-v1.md');
  });

  it('says so when the design holds no tables yet', async () => {
    vi.mocked(api.dataModel).mockResolvedValue({ ...NONE, variables: [] });
    render(<DataModelView slug="loan" stage="design" status="active" note={null} documentPath={null} />);
    expect(await screen.findByText(/appears here once the database design has been written/i)).toBeInTheDocument();
  });
});

describe('Data build', () => {
  it('lists the database changes in order, one sentence each, without file names', async () => {
    const { container } = render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    expect(await screen.findByRole('heading', { name: 'Database changes, in order' })).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Database changes in the order they run' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Creates tickets and ticket notes.', 'Changes what is already stored.']);
    expect(screen.getByText('The build creates 3 tables in 2 database changes.')).toBeInTheDocument();
    expect(api.dataModel).toHaveBeenCalledWith('loan', undefined);
    expectPlain(container);
  });

  it('says the gaps between design and build as plain sentences', async () => {
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    expect(await screen.findByText('The design includes audit events, but the build does not create it yet.')).toBeInTheDocument();
    expect(screen.getByText('The build creates agents, which the design does not mention.')).toBeInTheDocument();
  });

  it('says which steps use a table, and offers to show the step in the process', async () => {
    const onShow = vi.fn();
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} onShowInProcess={onShow} />);
    expect(await screen.findByText('Written by Assign ticket.')).toBeInTheDocument();
    expect(screen.getByText('Probably also used by Log it.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show in the process' }));
    expect(onShow).toHaveBeenCalledWith('Task_Assign');
  });

  it('has no Show in the process link when there is no diagram to show it in', async () => {
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    expect(await screen.findByText('Written by Assign ticket.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /show in the process/i })).toBeNull();
  });

  it('highlights a table card when its box is picked in the diagram', async () => {
    const { container } = render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Show diagram' }));
    await userEvent.click(container.querySelector('[data-table="tickets"]')!);
    expect(container.querySelector('[data-table="tickets"]')!.getAttribute('data-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Tickets' }).closest('li')).toHaveAttribute('data-selected', 'true');
  });

  it('keeps columns, file names, indexes and classes under Technical details', async () => {
    const { container } = render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    await screen.findByRole('heading', { name: 'What is stored' });
    expect(container.textContent).not.toContain('V1__a.sql');
    expect(container.textContent).not.toContain('TicketRepository');
    await openDetails();
    const table = screen.getByRole('table', { name: 'Columns of tickets' });
    expect(within(table).getByText('title')).toBeInTheDocument();
    expect(screen.getAllByText('Defined in V1__a.sql')).toHaveLength(2);
    expect(screen.getByText(/idx_t \(title\)/)).toBeInTheDocument();
    const files = within(screen.getByRole('list', { name: 'Database change files' })).getAllByRole('listitem');
    expect(files[0]).toHaveTextContent('V1__a.sql');
    expect(files[0]).toHaveTextContent('tickets, ticket_notes');
    expect(files[1]).toHaveTextContent('V2__b.sql');
  });

  it('opens a repository or entity class in a drawer with the code viewer, from Technical details', async () => {
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    await openDetails();
    await userEvent.click(await screen.findByRole('button', { name: /TicketRepository/ }));
    const drawer = await screen.findByRole('complementary', { name: /code for tickets/i });
    expect(api.codeFile).toHaveBeenCalledWith('loan', 'backend/src/TicketRepository.java');
    expect(await within(drawer).findByLabelText(/contents of TicketRepository.java/i)).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: /close/i }));
    expect(screen.queryByRole('complementary', { name: /code for tickets/i })).toBeNull();
  });

  it('says in words when a table definition could not be read in full', async () => {
    vi.mocked(api.dataModel).mockResolvedValue({ ...MODEL, tables: [{ ...MODEL.tables[0], partial: true }], migrations: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] } });
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    expect(await screen.findByText('Some of what it holds could not be read.')).toBeInTheDocument();
  });

  it('says a table points at itself in words', async () => {
    vi.mocked(api.dataModel).mockResolvedValue({
      ...MODEL, links: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] }, migrations: [],
      tables: [{ name: 'people', indexes: [], columns: [col('id', 'INT'), col('manager_id', 'INT', { references: { table: 'people', column: 'id' } })] }],
    });
    render(<DataModelView slug="loan" stage="build" status="done" note={null} documentPath={null} />);
    expect(await screen.findByText('Each person can point to another person.')).toBeInTheDocument();
    expect(screen.getByText('The build creates 1 table.')).toBeInTheDocument();
  });
});

describe('no database', () => {
  it('says plainly that none is needed, then what information the process handles', async () => {
    vi.mocked(api.dataModel).mockResolvedValue(NONE);
    const { container } = render(<DataModelView slug="it" stage="build" status="skipped" note="No database needed" documentPath={null} />);
    expect(await screen.findByRole('heading', { name: 'No database needed' })).toBeInTheDocument();
    expect(screen.getByText('This project does not need a database. Information is kept only while the process is running.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What information the process handles' })).toBeInTheDocument();
    const cards = within(screen.getByRole('list', { name: 'Information the process handles' })).getAllByRole('listitem');
    expect(cards.map((c) => c.textContent)).toEqual([
      'TicketUsed by Assign ticket and Log it.',
      'Assignment statusSet by Assign ticket.',
      'SLA breached',
    ]);
    expect(screen.queryByRole('table')).toBeNull();
    expectPlain(container);
  });

  it('uses the stage note as the reason when it says more than the default', async () => {
    vi.mocked(api.dataModel).mockResolvedValue(NONE);
    render(<DataModelView slug="it" stage="design" status="skipped" note="Everything lives in the process." documentPath={null} />);
    expect(await screen.findByText('This project does not need a database. Everything lives in the process.')).toBeInTheDocument();
  });

  it('says plainly when the information cannot be read, without an empty table', async () => {
    vi.mocked(api.dataModel).mockResolvedValue({ ...NONE, variables: [] });
    const { container } = render(<DataModelView slug="it" stage="design" status="skipped" note={null} documentPath={null} />);
    expect(await screen.findByText(/could not be read from the build plan/i)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Information the process handles' })).toBeNull();
    expectPlain(container);
  });
});

describe('loading and failing', () => {
  it('shows a plain error', async () => {
    vi.mocked(api.dataModel).mockRejectedValue(new Error('That project is gone.'));
    render(<DataModelView slug="x" stage="build" status="done" note={null} documentPath={null} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('That project is gone.'));
  });
});
