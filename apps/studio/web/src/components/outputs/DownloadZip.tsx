import { Download } from 'lucide-react';
import { useId } from 'react';
import { codeZipUrl } from '../../lib/codeTree';
import { downloadWithTicket } from '../../lib/download';

const LEFT_OUT = 'Build output, virtual environments and secrets are left out.';
const look = 'inline-flex h-7 items-center gap-1.5 rounded-full border border-plate-rule px-3 text-small text-plate-ink transition-colors';

/**
 * Downloads this project's code, and only this project's: the address names the project the page is open on.
 * A plain link with a download name, so the browser streams the archive to disk instead of holding it in the page.
 */
export function DownloadZip({ slug, fileCount, truncated }: { slug: string; fileCount: number; truncated: boolean }) {
  const helpId = useId();
  if (fileCount === 0 || truncated) {
    const why = truncated
      ? 'This project has more files than a download can hold. Copy it from the project folder instead.'
      : 'There is nothing to download yet. The files appear here as the build writes them.';
    return (
      <button type="button" disabled title={why} className={`${look} cursor-not-allowed opacity-60`}>
        <Download size={13} aria-hidden="true" />
        Download ZIP
      </button>
    );
  }
  return (
    <>
      <a href={codeZipUrl(slug)} download={`${slug}-code.zip`} onClick={(e) => { e.preventDefault(); void downloadWithTicket(codeZipUrl(slug), `${slug}-code.zip`); }} title={`Download this project's code as a ZIP. ${LEFT_OUT}`} aria-describedby={helpId} className={`${look} hover:border-plate-ink`}>
        <Download size={13} aria-hidden="true" />
        Download ZIP
      </a>
      <span id={helpId} className="sr-only">{LEFT_OUT}</span>
    </>
  );
}
