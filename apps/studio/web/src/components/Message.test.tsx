// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Message, plainReply } from './Message';
import { StepGroup } from './StepGroup';

describe('Message', () => {
  it('shows what the person said, as written', () => {
    render(<Message role="user" text={'Line one\nLine two'} />);
    expect(screen.getByText(/Line one/)).toHaveClass('whitespace-pre-wrap');
    expect(screen.getByText('You said:')).toHaveClass('sr-only');
  });

  it('renders Claude\'s Markdown', () => {
    render(<Message role="assistant" agentName="Claude Code" text={'The plan has **two** parts:\n\n- Intake\n- Review'} />);
    expect(screen.getByText('two').tagName).toBe('STRONG');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Intake', 'Review']);
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
  });

  it('names the sender as the chosen agent, or generically when none is chosen', () => {
    const { rerender } = render(<Message role="assistant" agentName="Codex" text="Hello" />);
    expect(screen.getByText('Codex')).toBeInTheDocument();
    rerender(<Message role="assistant" text="Hello" />);
    expect(screen.getByText('Your coding agent')).toBeInTheDocument();
    expect(screen.queryByText('Claude')).not.toBeInTheDocument();
  });

  it('names the agent and keeps the model as a tooltip, and nothing when none is known', () => {
    const { rerender } = render(<Message role="assistant" agentName="Claude Code" model="Opus 4.7" text="Hi" />);
    expect(screen.getByText('Claude Code')).toHaveAttribute('title', 'Opus 4.7');
    rerender(<Message role="assistant" agentName="Claude Code" text="Hi" />);
    expect(screen.getByText('Claude Code')).not.toHaveAttribute('title');
  });

  it('names the agent above its first reply in a row only', () => {
    render(<Message role="assistant" agentName="Claude Code" text="Second" first={false} />);
    expect(screen.queryByText('Claude Code')).not.toBeInTheDocument();
  });

  it('never runs HTML that appears in a reply', () => {
    const { container } = render(<Message role="assistant" text={'<script>window.hacked = true</script><img src=x onerror="window.hacked=true"> hello'} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect((window as unknown as { hacked?: boolean }).hacked).toBeUndefined();
  });

  it('opens links in a new tab without handing over the opener', () => {
    render(<Message role="assistant" text="See [the docs](https://docs.test/guide)" />);
    expect(screen.getByRole('link', { name: 'the docs' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: 'the docs' })).toHaveAttribute('target', '_blank');
  });

  it('shows a status note plainly', () => {
    render(<Message role="status" text="Cancelled. Nothing further will run." />);
    expect(screen.getByText('Cancelled. Nothing further will run.')).toBeInTheDocument();
  });
});

describe('StepGroup', () => {
  const steps = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, label: `Step ${i + 1}` }));

  it('shows a short run in full', () => {
    render(<StepGroup steps={steps(2)} live={false} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByText(/earlier/)).not.toBeInTheDocument();
  });

  it('folds earlier steps away and lets the reader open them', async () => {
    render(<StepGroup steps={steps(7)} live={false} />);
    expect(screen.getByText('4 earlier steps')).toBeInTheDocument();
    await userEvent.click(screen.getByText('4 earlier steps'));
    expect(screen.getAllByRole('listitem')).toHaveLength(7);
  });

  it('says how many times a repeated step happened', () => {
    render(<StepGroup steps={[{ id: 'r', label: 'Running the tests', times: 4 }]} live={false} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Running the tests, 4 times');
  });

  it('marks only the newest step as working while live', () => {
    const { container } = render(<StepGroup steps={steps(3)} live />);
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);
    expect(screen.getAllByRole('listitem')[2].querySelector('.animate-spin')).not.toBeNull();
  });
});

describe('Markdown structure', () => {
  it('keeps the page to one h1 by lowering document headings a level', () => {
    const { container } = render(<Message role="assistant" text={'# Title\n\n## Part'} />);
    expect(container.querySelector('h1')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Title' }).tagName).toBe('H2');
    expect(screen.getByRole('heading', { name: 'Part' }).tagName).toBe('H3');
  });

  it('right-aligns numbers in tables and leaves words alone', () => {
    render(<Message role="assistant" text={'| Layer | Count |\n|---|---|\n| Actors | 6 |\n| Share | 12.5% |'} />);
    expect(screen.getByRole('cell', { name: '6' })).toHaveStyle({ textAlign: 'right' });
    expect(screen.getByRole('cell', { name: '12.5%' })).toHaveStyle({ textAlign: 'right' });
    expect(screen.getByRole('cell', { name: 'Actors' })).not.toHaveStyle({ textAlign: 'right' });
  });
});

describe('plainReply', () => {
  it('removes code blocks and path-like code from a reply', () => {
    const out = plainReply('Done.\n\n```bash\nnode tools/x.js\n```\n\nSaved to `projects/loan/docs/plan.md` for you.');
    expect(out).not.toMatch(/node tools|projects\/|```/);
    expect(out).toContain('Saved to the file for you.');
  });

  it('leaves ordinary words and short inline terms alone', () => {
    expect(plainReply('The `Plan` stage is **approved**.')).toBe('The `Plan` stage is **approved**.');
  });

  it('keeps the web address of the running application, even when it is written as code', () => {
    const out = plainReply('Open `http://localhost:5173/tickets/new` or `http://127.0.0.1:8080/` or `http://[::1]:3000/x`.');
    expect(out).toBe('Open http://localhost:5173/tickets/new or http://127.0.0.1:8080/ or http://[::1]:3000/x.');
  });

  it('still removes a code span that only looks like an address on another site', () => {
    expect(plainReply('See `https://example.com/a.js` now.')).toBe('See the file now.');
  });
});
