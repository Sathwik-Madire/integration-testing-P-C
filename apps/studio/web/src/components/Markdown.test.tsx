// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from './Markdown';

const table = '| Workflow | Steps | Note |\n|---|---|---|\n| A | 8 | x |\n| B | 12 | y |\n';

describe('Markdown tables', () => {
  it('right-aligns a number column together with its heading, and leaves text columns alone', () => {
    render(<Markdown variant="plate">{table}</Markdown>);
    expect(screen.getByRole('columnheader', { name: 'Steps' })).toHaveStyle({ textAlign: 'right' });
    expect(screen.getByRole('cell', { name: '12' })).toHaveStyle({ textAlign: 'right' });
    expect(screen.getByRole('columnheader', { name: 'Workflow' })).not.toHaveStyle({ textAlign: 'right' });
    expect(screen.getByRole('cell', { name: 'x' })).not.toHaveStyle({ textAlign: 'right' });
  });
});

describe('Markdown wide content', () => {
  const tree = '```\nprojects/demo/\n  backend/\n    pom.xml\n```\n';
  it('puts a code block in its own focusable scroll region and keeps the text unwrapped', () => {
    const { container } = render(<Markdown variant="plate">{tree}</Markdown>);
    const wrap = container.querySelector('.md-code-wrap');
    expect(wrap).toHaveAttribute('tabindex', '0');
    expect(wrap?.querySelector('pre')?.textContent).toContain('projects/demo/\n  backend/\n    pom.xml');
  });
  it('puts a table in a scroll region inside the column', () => {
    const { container } = render(<Markdown variant="plate">{table}</Markdown>);
    expect(container.querySelector('.md-table-wrap table')).not.toBeNull();
  });
});
