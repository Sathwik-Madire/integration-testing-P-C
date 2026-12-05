import { ExternalLink } from 'lucide-react';

/** A link that opens one output on a page of its own, in a new tab, so it can be read at full size. */
export function OpenInNewPage({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href} target="_blank" rel="noopener noreferrer" aria-label={`${label} (opens in a new tab)`}
      className="inline-flex min-h-[34px] items-center gap-1.5 whitespace-nowrap rounded-[10px] border border-plate-haze px-3 text-label text-plate-ink hover:bg-plate-rule"
    >
      <ExternalLink size={14} aria-hidden="true" /> {label}
    </a>
  );
}
