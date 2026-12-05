// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PREVIEW_TEXT_CAP } from '../lib/preview';
import { FilePreview } from './FilePreview';

let created: Blob[];
let revoked: string[];
beforeEach(() => {
  created = [];
  revoked = [];
  URL.createObjectURL = vi.fn((b: Blob) => {
    created.push(b);
    return `blob:test/${created.length}`;
  });
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
});

const png = new File([new Uint8Array([1, 2, 3])], 'diagram.PNG', { type: 'image/png' });

describe('FilePreview', () => {
  it('is a region named for the file, with its name, type and size, and a Close button', () => {
    render(<FilePreview file={png} onClose={() => undefined} />);
    const region = screen.getByRole('region', { name: 'Preview of diagram.PNG' });
    expect(region).toHaveTextContent('diagram.PNG');
    expect(region).toHaveTextContent('Image · 1 KB');
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeInTheDocument();
  });

  it('shows an image through an object URL with the file name as alt text, and revokes it on close', () => {
    const { unmount } = render(<FilePreview file={png} onClose={() => undefined} />);
    const img = screen.getByRole('img', { name: 'diagram.PNG' });
    expect(img).toHaveAttribute('src', 'blob:test/1');
    expect(created[0].type).toBe('image/png');
    unmount();
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('switches between fitting the panel and the actual size of an image', async () => {
    render(<FilePreview file={png} onClose={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Actual size' }));
    expect(screen.getByRole('button', { name: 'Fit to panel' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows a PDF in a frame from an object URL typed as a PDF, with its own title', () => {
    render(<FilePreview file={new File(['%PDF-1.4'], 'brd.pdf', { type: 'text/html' })} onClose={() => undefined} />);
    const frame = screen.getByTitle('brd.pdf');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame).toHaveAttribute('src', 'blob:test/1');
    expect(created[0].type).toBe('application/pdf');
  });

  it('shows text as plain text, never as markup', async () => {
    render(<FilePreview file={new File(['# Title\n<img src=x onerror=alert(1)>'], 'a.md')} onClose={() => undefined} />);
    const block = await screen.findByLabelText('Contents of a.md');
    await waitFor(() => expect(block.textContent).toBe('# Title\n<img src=x onerror=alert(1)>'));
    expect(block.tagName).toBe('PRE');
    expect(block.querySelector('img, h1')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('reads only the first 200 KB of a long text and says so', async () => {
    const long = 'a'.repeat(PREVIEW_TEXT_CAP + 500);
    render(<FilePreview file={new File([long], 'big.txt')} onClose={() => undefined} />);
    const block = await screen.findByLabelText('Contents of big.txt');
    await waitFor(() => expect(block.textContent).toHaveLength(PREVIEW_TEXT_CAP));
    expect(screen.getByText(/Showing the first 200 KB/)).toBeInTheDocument();
  });

  it('does not claim a cut for a short text', async () => {
    render(<FilePreview file={new File(['short'], 'a.txt')} onClose={() => undefined} />);
    const block = await screen.findByLabelText('Contents of a.txt');
    await waitFor(() => expect(block.textContent).toBe('short'));
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });

  it.each(['scan.tiff', 'brd.docx', 'old.doc'])('says plainly that %s cannot be shown', (name) => {
    render(<FilePreview file={new File(['x'], name)} onClose={() => undefined} />);
    expect(screen.getByText('Studio cannot show this kind of file here. It is still checked now and read when the plan starts.')).toBeInTheDocument();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('revokes the old URL and makes a new one when another file is shown', () => {
    const { rerender } = render(<FilePreview file={png} onClose={() => undefined} />);
    rerender(<FilePreview file={new File(['%PDF'], 'b.pdf')} onClose={() => undefined} />);
    expect(revoked).toEqual(['blob:test/1']);
    expect(screen.getByTitle('b.pdf')).toHaveAttribute('src', 'blob:test/2');
  });

  it('calls onClose from the Close button', async () => {
    const onClose = vi.fn();
    render(<FilePreview file={png} onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
