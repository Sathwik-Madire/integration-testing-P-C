import { Maximize, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatSize } from '../lib/format';
import { NO_PREVIEW, PREVIEW_TEXT_CAP, imageMime, previewKind, typeWord } from '../lib/preview';
import { secondary } from '../lib/ui';
import { PreviewDialog } from './PreviewDialog';

/**
 * An object URL for the file, made when it is shown and revoked when it is replaced or the panel goes. The blob is typed by
 * Studio, not by the file, so a file that claims to be a page is still only ever a picture or a PDF.
 */
function useObjectUrl(file: File, mime: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!mime) return;
    const made = URL.createObjectURL(new Blob([file], { type: mime }));
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [file, mime]);
  return url;
}

/** The first part of a text file, read when it is shown. */
function useText(file: File, on: boolean): { text: string; cut: boolean } | null {
  const [read, setRead] = useState<{ text: string; cut: boolean } | null>(null);
  useEffect(() => {
    if (!on) return;
    let current = true;
    const reader = new FileReader();
    reader.onload = () => current && setRead({ text: String(reader.result ?? ''), cut: file.size > PREVIEW_TEXT_CAP });
    reader.onerror = () => current && setRead({ text: '', cut: false });
    reader.readAsText(file.slice(0, PREVIEW_TEXT_CAP));
    return () => {
      current = false;
      setRead(null);
    };
  }, [file, on]);
  return read;
}

interface Props {
  file: File;
  onClose: () => void;
}

/** The chosen file, shown from this computer only: nothing is uploaded, and nothing from the file is ever put on the page as markup. */
export function FilePreview({ file, onClose }: Props) {
  const kind = previewKind(file.name, file.type);
  const url = useObjectUrl(file, kind === 'image' ? imageMime(file.name) : kind === 'pdf' ? 'application/pdf' : null);
  const text = useText(file, kind === 'text');
  const [actual, setActual] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const showLarger = useRef<HTMLButtonElement>(null);
  const [larger, setLarger] = useState(false);
  const wasLarger = useRef(false);

  // A newly opened preview takes focus, so a keyboard user lands on Close; closing puts focus back on the Preview button.
  useEffect(() => {
    setActual(false);
    setLarger(false);
    close.current?.focus();
  }, [file]);

  // When the large window closes, focus goes back to the button that opened it (after the window is gone, so the button can take it).
  useEffect(() => {
    if (wasLarger.current && !larger) showLarger.current?.focus();
    wasLarger.current = larger;
  }, [larger]);

  return (
    <section aria-label={`Preview of ${file.name}`} className="flex min-w-0 flex-col rounded-[10px] bg-surface lg:max-h-[calc(100dvh-3rem)]">
      <header className="flex flex-wrap items-start gap-x-3 gap-y-2 p-3 sm:p-4">
        <div className="min-w-0 flex-1 basis-40">
          <h2 className="m-0 break-all text-section font-semibold">{file.name}</h2>
          <p className="m-0 mt-0.5 text-label text-haze">{typeWord(file.name)} · {formatSize(file.size)}</p>
        </div>
        {kind === 'image' && (
          <button type="button" aria-pressed={actual} className={secondary} onClick={() => setActual((a) => !a)}>
            {actual ? 'Fit to panel' : 'Actual size'}
          </button>
        )}
        <button ref={showLarger} type="button" className={`${secondary} inline-flex items-center gap-1.5`} onClick={() => setLarger(true)}>
          <Maximize size={14} aria-hidden="true" /> Show larger
        </button>
        <button ref={close} type="button" className={`${secondary} inline-flex items-center gap-1.5`} onClick={onClose}>
          <X size={14} aria-hidden="true" /> Close preview
        </button>
      </header>
      {larger && <PreviewDialog file={file} kind={kind} url={url} text={text} onClose={() => setLarger(false)} />}
      {/* The same content is shown once: in the large window while it is open. */}
      {!larger && (
      <div className="min-h-0 flex-1 overflow-hidden px-3 pb-3 sm:px-4 sm:pb-4">
        {kind === 'image' && url && (
          <div className="max-h-[70dvh] overflow-auto rounded-[6px] bg-ground lg:max-h-[calc(100dvh-10rem)]">
            <img src={url} alt={file.name} className={actual ? 'max-w-none' : 'mx-auto block h-auto max-h-[70dvh] max-w-full object-contain'} />
          </div>
        )}
        {kind === 'pdf' && url && <iframe src={url} title={file.name} className="block h-[70dvh] w-full rounded-[6px] border-0 bg-ground lg:h-[calc(100dvh-10rem)]" />}
        {kind === 'text' && (
          <>
            <pre
              tabIndex={0} aria-label={`Contents of ${file.name}`}
              className="m-0 max-h-[70dvh] overflow-auto whitespace-pre-wrap break-words rounded-[6px] bg-ground p-3 font-mono text-small text-ink lg:max-h-[calc(100dvh-12rem)]"
            >{text?.text ?? ''}</pre>
            {text?.cut && <p className="m-0 mt-2 text-label text-haze">Showing the first {PREVIEW_TEXT_CAP / 1024} KB. The whole file is still checked and used.</p>}
          </>
        )}
        {kind === 'unsupported' && <p className="m-0 max-w-prose text-haze">{NO_PREVIEW}</p>}
      </div>
      )}
    </section>
  );
}
