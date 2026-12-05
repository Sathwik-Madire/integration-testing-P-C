// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { DataTable } from '../../../../shared/types';
import { ErDiagram } from './ErDiagram';

const tables: DataTable[] = [
  { name: 'customers', indexes: [], columns: [{ name: 'id', type: 'UUID', primaryKey: true, nullable: false }, { name: 'email', type: 'TEXT', primaryKey: false, nullable: false }] },
  {
    name: 'orders', indexes: [], partial: true,
    columns: [
      { name: 'id', type: 'BIGINT', primaryKey: true, nullable: false },
      { name: 'customer_id', type: 'UUID', primaryKey: false, nullable: false, references: { table: 'customers', column: 'id' } },
    ],
  },
];

describe('ErDiagram', () => {
  it('draws each table with its columns, types and the key marks as text', () => {
    const { container } = render(<ErDiagram tables={tables} selected={null} onSelect={() => undefined} />);
    expect(screen.getByRole('img', { name: /entity relationship diagram, 2 tables/i })).toBeInTheDocument();
    const orders = container.querySelector('[data-table="orders"]')!;
    expect(orders.textContent).toContain('customer_id');
    expect(orders.textContent).toContain('BIGINT');
    expect(orders.textContent).toContain('PK');
    expect(orders.textContent).toContain('FK');
    expect(orders.textContent).toContain('Columns not fully read');
    expect(container.querySelector('[data-table="customers"]')!.textContent).toContain('email');
  });

  it('draws one arrow for each foreign key, with an arrowhead', () => {
    const { container } = render(<ErDiagram tables={tables} selected={null} onSelect={() => undefined} />);
    const arrows = container.querySelectorAll('[data-fk]');
    expect(arrows).toHaveLength(1);
    expect(arrows[0].getAttribute('data-fk')).toBe('orders.customer_id->customers.id');
    expect(arrows[0].getAttribute('marker-end')).toMatch(/^url\(#/);
  });

  it('marks the selected table and reports a click on a table', async () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(<ErDiagram tables={tables} selected="orders" onSelect={onSelect} />);
    expect(container.querySelector('[data-table="orders"]')!.getAttribute('data-selected')).toBe('true');
    expect(container.querySelector('[data-table="customers"]')!.getAttribute('data-selected')).toBe('false');
    await userEvent.click(container.querySelector('[data-table="customers"]')!);
    expect(onSelect).toHaveBeenCalledWith('customers');
    rerender(<ErDiagram tables={tables} selected={null} onSelect={onSelect} />);
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
  });

  it('lets the keyboard scroll the picture', () => {
    render(<ErDiagram tables={tables} selected={null} onSelect={() => undefined} />);
    expect(screen.getByRole('region', { name: /diagram, scrollable/i })).toHaveAttribute('tabindex', '0');
  });
});
