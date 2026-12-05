// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ModelInfo } from '../../../shared/types';
import { ModelCombobox } from './ModelCombobox';

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, inputPerMillion: null, outputPerMillion: null, priceSource: null, ...extra });
const MODELS = [model('gemini-flash-lite', { inputTokenLimit: 1048576, outputTokenLimit: 65536 }), model('gemini-pro'), model('gpt-mini')];

function Harness({ start = '', models = MODELS, loading = false, error = null, hint, onChange }: { start?: string; models?: ModelInfo[]; loading?: boolean; error?: string | null; hint?: string; onChange?: (v: string) => void }) {
  const [value, setValue] = useState(start);
  return (
    <div>
      <label htmlFor="m">Model</label>
      <ModelCombobox id="m" value={value} onChange={(v) => { setValue(v); onChange?.(v); }} models={models} loading={loading} error={error} hint={hint} />
    </div>
  );
}

const box = () => screen.getByRole('combobox', { name: 'Model' });
const options = () => within(screen.getByRole('listbox', { name: 'Models' })).getAllByRole('option');

describe('ModelCombobox', () => {
  it('is a combobox whose list opens on focus and shows every model with its token limits', async () => {
    render(<Harness />);
    expect(box()).toHaveAttribute('aria-autocomplete', 'list');
    expect(box()).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(box());
    expect(box()).toHaveAttribute('aria-expanded', 'true');
    expect(options().map((o) => o.querySelector('span')?.textContent)).toEqual(['gemini-flash-lite', 'gemini-pro', 'gpt-mini']);
    expect(screen.getByText('Input tokens: 1,048,576')).toBeInTheDocument();
    expect(screen.getByText('Output tokens: 65,536')).toBeInTheDocument();
  });

  it('narrows to the models containing what is typed, in any case', async () => {
    render(<Harness />);
    await userEvent.type(box(), 'PRO');
    expect(options()).toHaveLength(1);
    expect(options()[0]).toHaveTextContent('gemini-pro');
    await userEvent.clear(box());
    await userEvent.type(box(), 'gemini');
    expect(options()).toHaveLength(2);
  });

  it('shows the whole list when it opens over a model that is already chosen or not listed', async () => {
    render(<Harness start="an-old-model" />);
    await userEvent.click(box());
    expect(options()).toHaveLength(3);
  });

  it('chooses with a click, and the field keeps the choice', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(box());
    await userEvent.click(screen.getByRole('option', { name: /gpt-mini/ }));
    expect(box()).toHaveValue('gpt-mini');
    expect(onChange).toHaveBeenLastCalledWith('gpt-mini');
    expect(box()).toHaveAttribute('aria-expanded', 'false');
  });

  it('moves with the arrow keys, chooses with Enter and wraps around', async () => {
    render(<Harness />);
    await userEvent.click(box());
    await userEvent.keyboard('{ArrowDown}');
    expect(box()).toHaveAttribute('aria-activedescendant', options()[0].id);
    await userEvent.keyboard('{ArrowUp}');
    expect(box()).toHaveAttribute('aria-activedescendant', options()[2].id);
    await userEvent.keyboard('{Enter}');
    expect(box()).toHaveValue('gpt-mini');
  });

  it('opens with the arrow key when it was closed, and Escape closes it', async () => {
    render(<Harness />);
    box().focus();
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{ArrowDown}');
    expect(box()).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{Escape}');
    expect(box()).toHaveAttribute('aria-expanded', 'false');
  });

  it('takes any text typed, listed or not, and has no list when there are no models', async () => {
    render(<Harness models={[]} />);
    await userEvent.type(box(), 'my-own-model');
    expect(box()).toHaveValue('my-own-model');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('says what it is doing: loading, the count with the order, the error, or the hint', () => {
    const { rerender } = render(<Harness loading models={[]} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading models…');
    rerender(<Harness />);
    expect(screen.getByRole('status')).toHaveTextContent('3 models available. Listed from the lowest to the highest cost.');
    rerender(<Harness models={[]} error="Gemini did not accept that key." />);
    expect(screen.getByRole('alert')).toHaveTextContent('Gemini did not accept that key.');
    rerender(<Harness models={[]} hint="Restart Studio to list the models. You can still type one." />);
    expect(screen.getByRole('status')).toHaveTextContent('Restart Studio to list the models.');
  });
});
