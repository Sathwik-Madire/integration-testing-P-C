// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ config: vi.fn(), checkDocuments: vi.fn() }));
vi.mock('../api/client', () => ({ api }));

import { Composer } from './Composer';
import { FilePreview } from './FilePreview';

let created: Blob[];
let revoked: string[];
beforeAll(() => {
  // jsdom has no modal dialog support, so the two methods are given the behaviour the tests rely on.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  // jsdom has no pointer events; a mouse event with a pointer id is what the drag needs.
  class FakePointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: FakePointerEvent });
});
beforeEach(() => {
  created = [];
  revoked = [];
  URL.createObjectURL = vi.fn((b: Blob) => {
    created.push(b);
    return `blob:test/${created.length}`;
  });
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  document.body.style.overflow = '';
});

const png = new File([new Uint8Array([1, 2, 3])], 'diagram.PNG', { type: 'image/png' });
const pdf = new File(['%PDF-1.4'], 'brd.pdf', { type: 'application/pdf' });
const larger = () => screen.getByRole('button', { name: 'Show larger' });
const dialog = () => screen.getByRole('dialog');

/** jsdom never loads an image, so the picture is given a size and told it loaded. */
function loaded(img: HTMLElement, width = 800, height = 600) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
  fireEvent.load(img);
}

describe('Show larger', () => {
  it('sits next to Close preview, for every kind of file', () => {
    render(<FilePreview file={new File(['x'], 'brd.docx')} onClose={() => undefined} />);
    const buttons = screen.getAllByRole('button').map((b) => b.textContent?.trim());
    expect(buttons.indexOf('Show larger')).toBe(buttons.indexOf('Close preview') - 1);
  });

  it('opens a large dialog named for the file, with its name, type and size, and a Close button', async () => {
    render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    const box = dialog();
    expect(box).toHaveAccessibleName('Preview of diagram.PNG');
    expect(within(box).getByRole('heading', { name: 'diagram.PNG' })).toBeInTheDocument();
    expect(box).toHaveTextContent('Image · 1 KB');
    expect(within(box).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(box.className).toMatch(/92vw/);
    expect(box.className).toMatch(/90dvh/);
  });

  it('shows the picture once, in the dialog, while it is open', async () => {
    render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    expect(screen.getAllByRole('img', { name: 'diagram.PNG' })).toHaveLength(1);
    expect(within(dialog()).getByRole('img', { name: 'diagram.PNG' })).toHaveAttribute('src', 'blob:test/1');
    expect(created).toHaveLength(1);
  });

  it('closes with the Close button and puts focus back on Show larger', async () => {
    const onClose = vi.fn();
    render(<FilePreview file={png} onClose={onClose} />);
    await userEvent.click(larger());
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(larger()).toHaveFocus();
    // Only the larger window closed; the small preview is still there.
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('region', { name: 'Preview of diagram.PNG' })).toBeInTheDocument();
  });

  it('closes with Esc, returns focus, and does not close the small preview behind it', async () => {
    const onClose = vi.fn();
    render(<FilePreview file={png} onClose={onClose} />);
    await userEvent.click(larger());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(larger()).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('locks the page behind from scrolling while it is open, and frees it again', async () => {
    render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    expect(document.body.style.overflow).toBe('hidden');
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(document.body.style.overflow).toBe('');
  });

  it('takes the lock off when the preview goes away while the dialog is open', async () => {
    const { unmount } = render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  describe('an image', () => {
    const open = async () => {
      render(<FilePreview file={png} onClose={() => undefined} />);
      await userEvent.click(larger());
      loaded(within(dialog()).getByRole('img', { name: 'diagram.PNG' }));
      return within(dialog());
    };

    it('starts fitted and zooms in, out, to the actual size and back to fit', async () => {
      const box = await open();
      const readout = box.getByTestId('zoom-readout');
      const img = box.getByRole('img', { name: 'diagram.PNG' });
      expect(readout).toHaveTextContent('Fit');
      await userEvent.click(box.getByRole('button', { name: 'Actual size' }));
      expect(readout).toHaveTextContent('100%');
      expect(img).toHaveStyle({ width: '800px' });
      await userEvent.click(box.getByRole('button', { name: 'Zoom in' }));
      expect(readout).toHaveTextContent('125%');
      expect(img).toHaveStyle({ width: '1000px' });
      await userEvent.click(box.getByRole('button', { name: 'Zoom out' }));
      await userEvent.click(box.getByRole('button', { name: 'Zoom out' }));
      expect(readout).toHaveTextContent('80%');
      await userEvent.click(box.getByRole('button', { name: 'Fit to window' }));
      expect(readout).toHaveTextContent('Fit');
    });

    it('keeps the zoom between 10% and 800%', async () => {
      const box = await open();
      const readout = box.getByTestId('zoom-readout');
      await userEvent.click(box.getByRole('button', { name: 'Actual size' }));
      for (let i = 0; i < 20; i += 1) if (!(box.getByRole('button', { name: 'Zoom out' }) as HTMLButtonElement).disabled) await userEvent.click(box.getByRole('button', { name: 'Zoom out' }));
      expect(box.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
      expect(readout).toHaveTextContent('10%');
      for (let i = 0; i < 40; i += 1) if (!(box.getByRole('button', { name: 'Zoom in' }) as HTMLButtonElement).disabled) await userEvent.click(box.getByRole('button', { name: 'Zoom in' }));
      expect(box.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
      expect(readout).toHaveTextContent('800%');
    });

    it('can be dragged to move around when it is bigger than the window', async () => {
      const box = await open();
      await userEvent.click(box.getByRole('button', { name: 'Actual size' }));
      const pane = box.getByRole('region', { name: 'Image, scroll to move around' });
      Object.defineProperty(pane, 'setPointerCapture', { configurable: true, value: () => undefined });
      pane.scrollLeft = 100;
      pane.scrollTop = 100;
      fireEvent.pointerDown(pane, { clientX: 200, clientY: 200, pointerId: 1, button: 0 });
      fireEvent.pointerMove(pane, { clientX: 150, clientY: 170, pointerId: 1 });
      expect(pane.scrollLeft).toBe(150);
      expect(pane.scrollTop).toBe(130);
      fireEvent.pointerUp(pane, { pointerId: 1 });
      fireEvent.pointerMove(pane, { clientX: 0, clientY: 0, pointerId: 1 });
      expect(pane.scrollLeft).toBe(150);
    });

    it('offers to open the picture in a new window, without giving that window a way back to Studio', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      render(<FilePreview file={png} onClose={() => undefined} />);
      await userEvent.click(larger());
      await userEvent.click(within(dialog()).getByRole('button', { name: 'Open in a new window' }));
      expect(open).toHaveBeenCalledWith('blob:test/1', '_blank', 'noopener');
      open.mockRestore();
    });
  });

  it('shows a PDF in the browser viewer, once, with a way to open it in a new window', async () => {
    render(<FilePreview file={pdf} onClose={() => undefined} />);
    await userEvent.click(larger());
    const frames = document.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(within(dialog()).getByTitle('brd.pdf')).toHaveAttribute('src', 'blob:test/1');
    expect(created[0].type).toBe('application/pdf');
    expect(within(dialog()).queryByRole('button', { name: 'Zoom in' })).not.toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Open in a new window' })).toBeInTheDocument();
  });

  it('shows text as plain text, never as markup, and has no new-window button for it', async () => {
    render(<FilePreview file={new File(['# Title\n<img src=x onerror=alert(1)>'], 'a.md')} onClose={() => undefined} />);
    await userEvent.click(larger());
    const block = await within(dialog()).findByLabelText('Contents of a.md');
    await waitFor(() => expect(block.textContent).toBe('# Title\n<img src=x onerror=alert(1)>'));
    expect(block.tagName).toBe('PRE');
    expect(block.querySelector('img, h1')).toBeNull();
    expect(within(dialog()).queryByRole('button', { name: 'Open in a new window' })).not.toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('says plainly that an unsupported file cannot be shown, and offers nothing else', async () => {
    render(<FilePreview file={new File(['x'], 'brd.docx')} onClose={() => undefined} />);
    await userEvent.click(larger());
    expect(within(dialog()).getByText(/Studio cannot show this kind of file here/)).toBeInTheDocument();
    expect(within(dialog()).queryByRole('button', { name: 'Open in a new window' })).not.toBeInTheDocument();
    expect(within(dialog()).queryByRole('button', { name: 'Zoom in' })).not.toBeInTheDocument();
  });

  it('revokes the picture URL when the preview goes away, not before', async () => {
    const { unmount } = render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(revoked).toEqual([]);
    unmount();
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('closes the larger window when another file is shown', async () => {
    const { rerender } = render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(larger());
    rerender(<FilePreview file={pdf} onClose={() => undefined} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(revoked).toEqual(['blob:test/1']);
  });
});

describe('Show larger from the message box', () => {
  it('works for a file waiting to be added', async () => {
    api.config.mockResolvedValue({ engines: [{ id: 'camunda', label: 'Camunda', versions: [], defaultVersion: null }], agents: [], selectedAgent: 'claude' });
    api.checkDocuments.mockImplementation(async (files: File[]) => ({ requirements: files.map((f) => ({ name: f.name, verdict: 'ok', findings: [], looksLikeBrd: null })), organization: [] }));
    render(<Composer engine="camunda" busy={false} onSend={vi.fn()} onStop={vi.fn()} onClear={vi.fn()} onAddFiles={vi.fn()} />);
    await userEvent.upload(screen.getByLabelText('Add requirement files'), png);
    await userEvent.click(await screen.findByRole('button', { name: 'Preview diagram.PNG' }));
    await userEvent.click(larger());
    expect(dialog()).toHaveAccessibleName('Preview of diagram.PNG');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(larger()).toHaveFocus();
  });
});
